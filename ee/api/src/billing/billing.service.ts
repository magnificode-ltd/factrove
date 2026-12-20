// The only writer of the subscription row from provider events. One transaction
// per webhook: record billing_event, apply or skip the snapshot, mark processed.
// Alerts carry ids and counts only, never payload contents.

import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingAlerts, type AlertDetails } from "./alerts.js";
import { attributeSnapshot, bindSnapshotIntent, completeSnapshotIntent, type SnapshotAttribution, type SnapshotIntentBinding } from "./checkout-intents.js";
import { CLOCK, type Clock } from "./clock.js";
import { lockOrganization } from "./purge-port.js";
import { isPlanKey, seatCount } from "./plans.js";
import { BILLING_PROVIDER, type BillingProvider, type PaidHistoryScanCursor, type PaidHistoryScanStepResult, type SubscriptionSnapshot, type WebhookResult } from "./provider/billing-provider.js";

export type ApplyOutcome =
  | "applied"
  | "duplicate"
  | "stale"
  | "ignored_no_organization"
  | "ignored_unknown_items"
  | "ignored_invalid"
  | "ignored_other_subscription"
  | "second_subscription"
  | "unknown_organization";

type AlertSpec = { condition: string; subjectId: string; details: AlertDetails };
type TransactionResult = { outcome: ApplyOutcome; alert?: AlertSpec };
type SettledResult = TransactionResult & { processed: boolean };
type PaidThroughVerification =
  | { status: "verified"; end: Date }
  | { status: "empty" }
  | { status: "failed" };

class AttributionRetryError extends Error {
  constructor() {
    super("Checkout transaction is paid but its subscription is not linked yet.");
    this.name = "AttributionRetryError";
  }
}

class ClaimLostError extends Error {
  constructor() {
    super("Billing event claim is no longer held.");
    this.name = "ClaimLostError";
  }
}

const UNMAPPED_REASONS = ["no_organization", "unknown_items", "invalid"] as const;
const PENDING_EVENT_BATCH_SIZE = 50;
const EVENT_CLAIM_LEASE_MS = 60_000;
const EVENT_ATTEMPT_BUDGET_MS = 45_000;
const EVENT_SETTLE_RESERVE_MS = 15_000;
const EVENT_SETTLE_SAFETY_MARGIN_MS = 1_000;
const EVENT_RETRY_BASE_MS = 30_000;
const EVENT_RETRY_MAX_MS = 60 * 60 * 1000;
const EVENT_MAX_ATTEMPTS = 12;
const INITIAL_PAID_HISTORY_SCAN_CURSOR: PaidHistoryScanCursor = {
  nextAfter: null,
  listComplete: false,
  pendingTransactionIds: [],
  latestEndIso: null,
  pagesFetched: 0,
};
const ACTIVE_STATUSES: readonly string[] = ["active", "trialing", "past_due"];
const LIVE_STATUSES: readonly string[] = [...ACTIVE_STATUSES, "paused"];

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "P2002";
}

function parsePaidHistoryScanCursor(value: unknown): PaidHistoryScanCursor | null {
  let parsed: unknown = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const { nextAfter, listComplete, pendingTransactionIds, latestEndIso, pagesFetched } = record;
  if (nextAfter !== null && typeof nextAfter !== "string") return null;
  if (typeof listComplete !== "boolean") return null;
  if (
    !Array.isArray(pendingTransactionIds) ||
    pendingTransactionIds.some((id) => typeof id !== "string")
  ) {
    return null;
  }
  if (latestEndIso !== null && typeof latestEndIso !== "string") return null;
  if (latestEndIso !== null && !Number.isFinite(new Date(latestEndIso).getTime())) return null;
  if (typeof pagesFetched !== "number" || !Number.isInteger(pagesFetched) || pagesFetched < 0) {
    return null;
  }
  return {
    nextAfter,
    listComplete,
    pendingTransactionIds: pendingTransactionIds as string[],
    latestEndIso,
    pagesFetched,
  };
}

type EventClaim = {
  lockedUntil: Date;
  attempts: number;
  leaseDeadlineMs: number;
  verificationState: unknown;
};

@Injectable()
export class BillingService {
  private readonly logger = new Logger("BillingService");
  private processingPendingEvents = false;
  private rerunRequested = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(BillingAlerts) private readonly alerts: BillingAlerts,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null = null,
  ) {}

  async enqueueEvent(
    provider: string,
    event: { eventId: string; type: string; payload: unknown },
  ): Promise<"queued" | "duplicate"> {
    const existingEvent = await this.prisma.billingEvent.findUnique({
      where: { provider_providerEventId: { provider, providerEventId: event.eventId } },
    });
    if (existingEvent !== null) {
      return "duplicate";
    }
    try {
      await this.prisma.billingEvent.create({
        data: {
          provider,
          providerEventId: event.eventId,
          type: event.type,
          payload: event.payload as Prisma.InputJsonValue,
          processedAt: null,
        },
      });
      return "queued";
    } catch (error) {
      if (isUniqueViolation(error)) return "duplicate";
      throw error;
    }
  }

  // Records the event and applies its snapshot in one transaction. A duplicate
  // (provider, providerEventId) changes nothing. Alerts fire only after commit.
  async recordAndApply(
    provider: string,
    event: { eventId: string; type: string; payload: unknown },
    result: WebhookResult,
  ): Promise<ApplyOutcome> {
    const existingEvent = await this.prisma.billingEvent.findUnique({
      where: { provider_providerEventId: { provider, providerEventId: event.eventId } },
    });
    if (existingEvent !== null) {
      return "duplicate";
    }
    const verifiedPaidEnd =
      result.kind === "ignored"
        ? null
        : await this.verifyCanceledPaidThrough(result.snapshot, Date.now() + 3000);
    const settled = await this.prisma.$transaction(async (tx): Promise<TransactionResult> => {
      try {
        await tx.billingEvent.create({
          data: {
            provider,
            providerEventId: event.eventId,
            type: event.type,
            payload: event.payload as Prisma.InputJsonValue,
            processedAt: null,
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) return { outcome: "duplicate" satisfies ApplyOutcome };
        throw error;
      }
      return this.settleResultIn(tx, provider, event.eventId, result, verifiedPaidEnd);
    });
    return await this.settleAndAlert(settled);
  }

  async processStoredEvent(
    provider: string,
    eventId: string,
    deadlineMs?: number,
  ): Promise<ApplyOutcome> {
    const event = await this.prisma.billingEvent.findUnique({
      where: { provider_providerEventId: { provider, providerEventId: eventId } },
    });
    if (event === null || event.processedAt !== null || event.failedAt !== null) {
      return "duplicate";
    }
    if (this.provider === null) {
      throw new Error("Billing provider is not configured.");
    }
    const claim = await this.claimEvent(event, this.clock.now());
    if (claim === null) {
      return "duplicate";
    }
    return await this.processClaimedEvent(event, claim, deadlineMs);
  }

  async processPendingEvents(deadlineMs?: number): Promise<void> {
    if (this.provider === null) {
      return;
    }
    if (this.processingPendingEvents) {
      this.rerunRequested = true;
      return;
    }
    this.processingPendingEvents = true;
    try {
      while (true) {
        if (this.deadlinePassed(deadlineMs)) {
          break;
        }
        this.rerunRequested = false;
        const claimed = await this.drainPendingBatch(deadlineMs);
        if (this.rerunRequested || claimed >= PENDING_EVENT_BATCH_SIZE) {
          continue;
        }
        break;
      }
    } finally {
      this.processingPendingEvents = false;
      this.rerunRequested = false;
    }
  }

  async requeueFailedEvent(provider: string, providerEventId: string): Promise<boolean> {
    const r = await this.prisma.billingEvent.updateMany({
      where: {
        provider,
        providerEventId,
        processedAt: null,
        failedAt: { not: null },
      },
      data: {
        failedAt: null,
        attempts: 0,
        nextAttemptAt: null,
        lockedUntil: null,
      },
    });
    return r.count === 1;
  }

  private deadlinePassed(deadlineMs?: number): boolean {
    return deadlineMs !== undefined && Date.now() >= deadlineMs;
  }

  private async drainPendingBatch(deadlineMs?: number): Promise<number> {
    const now = this.clock.now();
    const dueWhere = {
      processedAt: null,
      failedAt: null,
      AND: [
        { OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
        { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
      ],
    } satisfies Prisma.BillingEventWhereInput;
    const events = await this.prisma.billingEvent.findMany({
      where: dueWhere,
      orderBy: { receivedAt: "asc" },
      take: PENDING_EVENT_BATCH_SIZE,
    });
    for (const event of events) {
      if (this.deadlinePassed(deadlineMs)) {
        break;
      }
      const claim = await this.claimEvent(event, this.clock.now());
      if (claim === null) {
        continue;
      }
      try {
        await this.processClaimedEvent(event, claim, deadlineMs);
      } catch {
        this.logger.warn(
          "Pending billing event failed for " + event.provider + "/" + event.providerEventId,
        );
      }
    }
    return events.length;
  }

  private async claimEvent(
    event: { id: string; attempts: number },
    now: Date,
  ): Promise<EventClaim | null> {
    const leaseDeadlineMs = Date.now() + EVENT_CLAIM_LEASE_MS;
    const lockedUntil = new Date(now.getTime() + EVENT_CLAIM_LEASE_MS);
    const claimed = await this.prisma.billingEvent.updateMany({
      where: {
        id: event.id,
        processedAt: null,
        failedAt: null,
        AND: [
          { OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
        ],
      },
      data: {
        lockedUntil,
        attempts: { increment: 1 },
      },
    });
    if (claimed.count !== 1) {
      return null;
    }
    const current = await this.prisma.billingEvent.findUnique({
      where: { id: event.id },
      select: { attempts: true, verificationState: true },
    });
    return {
      lockedUntil,
      attempts: current?.attempts ?? event.attempts + 1,
      leaseDeadlineMs,
      verificationState: current?.verificationState ?? null,
    };
  }

  private async processClaimedEvent(
    event: {
      id: string;
      provider: string;
      providerEventId: string;
      payload: unknown;
      verificationState?: unknown;
    },
    claim: EventClaim,
    deadlineMs?: number,
  ): Promise<ApplyOutcome> {
    try {
      const attemptDeadline = Math.min(
        deadlineMs ?? Number.POSITIVE_INFINITY,
        Date.now() + EVENT_ATTEMPT_BUDGET_MS,
      );
      const result = await this.provider!.parseStoredEvent(event.payload);
      if (
        Date.now() >=
        attemptDeadline + EVENT_SETTLE_RESERVE_MS - EVENT_SETTLE_SAFETY_MARGIN_MS
      ) {
        throw new Error("Billing event claim lease is at risk.");
      }
      let preAttribution: SnapshotAttribution | undefined;
      if (result.kind === "subscription" && result.snapshot.organizationId === null) {
        preAttribution = await attributeSnapshot(
          this.prisma,
          event.provider,
          result.snapshot,
          this.provider,
          attemptDeadline,
          { allowStoredMappingShortcut: result.snapshot.status === "canceled" },
        );
        if (
          Date.now() >=
          Math.min(claim.leaseDeadlineMs, attemptDeadline + EVENT_SETTLE_RESERVE_MS) -
            EVENT_SETTLE_SAFETY_MARGIN_MS
        ) {
          throw new Error("Billing event claim lease is at risk.");
        }
        if (preAttribution.organizationId === null && preAttribution.retry) {
          throw new AttributionRetryError();
        }
      }
      const settled = await this.prisma.$transaction((tx) =>
        this.settleResultIn(
          tx,
          event.provider,
          event.providerEventId,
          result,
          null,
          attemptDeadline,
          event.id,
          claim,
          preAttribution,
        ),
      );
      const outcome = await this.settleAndAlert(settled);
      let processed = settled.processed;
      if (
        result.kind === "subscription" &&
        result.snapshot.status === "canceled" &&
        (settled.outcome === "applied" || settled.outcome === "stale") &&
        (typeof this.provider?.scanLastPaidPeriodEnd === "function" ||
          typeof this.provider?.getLastPaidPeriodEnd === "function")
      ) {
        const verifyDeadline = Math.min(
          deadlineMs ?? Number.POSITIVE_INFINITY,
          claim.leaseDeadlineMs - 2_000,
          Date.now() +
            Math.max(
              0,
              claim.lockedUntil.getTime() - this.clock.now().getTime() - 2_000,
            ),
        );
        const previousCursor = parsePaidHistoryScanCursor(claim.verificationState);
        const normalizedPreviousCursor =
          previousCursor ?? INITIAL_PAID_HISTORY_SCAN_CURSOR;
        let verification: PaidThroughVerification;
        const provider = this.provider;
        const scanLastPaidPeriodEnd = provider?.scanLastPaidPeriodEnd;
        if (provider !== null && typeof scanLastPaidPeriodEnd === "function") {
          let scanResult: PaidHistoryScanStepResult | null = null;
          try {
            scanResult = await scanLastPaidPeriodEnd.call(
              provider,
              result.snapshot.providerSubscriptionId,
              previousCursor,
              { deadline: verifyDeadline },
            );
          } catch {
            scanResult = null;
          }
          if (scanResult === null) {
            verification = { status: "failed" };
          } else if (scanResult.status === "partial") {
            const hasProgress =
              JSON.stringify(scanResult.cursor) !==
              JSON.stringify(normalizedPreviousCursor);
            if (scanResult.retryableError === true) {
              if (hasProgress) {
                await this.persistScanProgressAndBackoff(
                  event.id,
                  event.provider,
                  event.providerEventId,
                  claim,
                  scanResult.cursor,
                  this.clock.now(),
                );
              } else {
                await this.releaseClaim(
                  event.id,
                  event.provider,
                  event.providerEventId,
                  claim.lockedUntil,
                  claim.attempts,
                  this.clock.now(),
                );
              }
            } else if (hasProgress) {
              await this.persistScanProgressAndReleaseClaim(
                event.id,
                event.provider,
                event.providerEventId,
                claim,
                scanResult.cursor,
              );
            } else {
              await this.releaseClaim(
                event.id,
                event.provider,
                event.providerEventId,
                claim.lockedUntil,
                claim.attempts,
                this.clock.now(),
              );
            }
            return outcome;
          } else if (scanResult.end === null) {
            verification = { status: "empty" };
          } else if (
            scanResult.end instanceof Date &&
            Number.isFinite(scanResult.end.getTime())
          ) {
            verification = { status: "verified", end: scanResult.end };
          } else {
            verification = { status: "failed" };
          }
        } else {
          verification = await this.verifyCanceledPaidThroughStatus(
            result.snapshot,
            verifyDeadline,
          );
        }

        if (verification.status === "failed") {
          await this.releaseClaim(
            event.id,
            event.provider,
            event.providerEventId,
            claim.lockedUntil,
            claim.attempts,
            this.clock.now(),
          );
          return outcome;
        }
        if (verification.status === "verified") {
          const verifiedEnd = verification.end;
          if (result.snapshot.organizationId === null) {
            let fullAttribution: SnapshotAttribution;
            try {
              fullAttribution = await attributeSnapshot(
                this.prisma,
                event.provider,
                result.snapshot,
                this.provider,
                verifyDeadline,
              );
            } catch {
              await this.releaseClaim(
                event.id,
                event.provider,
                event.providerEventId,
                claim.lockedUntil,
                claim.attempts,
                this.clock.now(),
              );
              return outcome;
            }
            if (fullAttribution.organizationId === null) {
              if (fullAttribution.retry) {
                await this.releaseClaim(
                  event.id,
                  event.provider,
                  event.providerEventId,
                  claim.lockedUntil,
                  claim.attempts,
                  this.clock.now(),
                );
                return outcome;
              }
              if (fullAttribution.alert) {
                await this.alerts.send(
                  fullAttribution.alert.condition,
                  fullAttribution.alert.subjectId,
                  fullAttribution.alert.details,
                );
              }
              await this.prisma.$transaction((tx) =>
                this.markProcessed(tx, event.provider, event.providerEventId, claim),
              );
              processed = true;
              return outcome;
            }
            await this.prisma.$transaction(async (tx) => {
              await this.assertClaimHeld(tx, event.id, claim);
              const row = await tx.subscription.findUnique({
                where: {
                  provider_providerSubscriptionId: {
                    provider: event.provider,
                    providerSubscriptionId: result.snapshot.providerSubscriptionId,
                  },
                },
                select: {
                  organizationId: true,
                  status: true,
                  verifiedPaidThrough: true,
                  providerUpdatedAt: true,
                },
              });
              if (row) {
                await lockOrganization(tx, row.organizationId);
                await tx.$queryRaw`SELECT id FROM organization WHERE id = ${row.organizationId} FOR UPDATE`;
                const fresh = await tx.subscription.findUnique({
                  where: {
                    provider_providerSubscriptionId: {
                      provider: event.provider,
                      providerSubscriptionId: result.snapshot.providerSubscriptionId,
                    },
                  },
                  select: {
                    organizationId: true,
                    status: true,
                    verifiedPaidThrough: true,
                    providerUpdatedAt: true,
                  },
                });
                if (
                  fresh &&
                  fresh.organizationId === fullAttribution.organizationId &&
                  fresh.status === "canceled"
                ) {
                  let canWriteVerifiedPaidThrough = true;
                  if (fullAttribution.binding !== undefined) {
                    canWriteVerifiedPaidThrough = await bindSnapshotIntent(
                      tx,
                      fullAttribution.binding,
                    );
                    if (canWriteVerifiedPaidThrough) {
                      await completeSnapshotIntent(
                        tx,
                        event.provider,
                        fresh.organizationId,
                        result.snapshot.providerSubscriptionId,
                      );
                    }
                  }
                  if (
                    canWriteVerifiedPaidThrough &&
                    (fresh.verifiedPaidThrough === null ||
                      verifiedEnd.getTime() > fresh.verifiedPaidThrough.getTime())
                  ) {
                    await tx.subscription.updateMany({
                      where: {
                        organizationId: fresh.organizationId,
                        provider: event.provider,
                        providerSubscriptionId: result.snapshot.providerSubscriptionId,
                        status: "canceled",
                        providerUpdatedAt: fresh.providerUpdatedAt,
                      },
                      data: { verifiedPaidThrough: verifiedEnd },
                    });
                  }
                }
              }
              await this.markProcessed(tx, event.provider, event.providerEventId, claim);
            });
          } else {
            await this.prisma.$transaction(async (tx) => {
              await this.assertClaimHeld(tx, event.id, claim);
              const row = await tx.subscription.findUnique({
                where: {
                  provider_providerSubscriptionId: {
                    provider: event.provider,
                    providerSubscriptionId: result.snapshot.providerSubscriptionId,
                  },
                },
                select: {
                  organizationId: true,
                  status: true,
                  verifiedPaidThrough: true,
                  providerUpdatedAt: true,
                },
              });
              if (row) {
                await lockOrganization(tx, row.organizationId);
                await tx.$queryRaw`SELECT id FROM organization WHERE id = ${row.organizationId} FOR UPDATE`;
                const fresh = await tx.subscription.findUnique({
                  where: {
                    provider_providerSubscriptionId: {
                      provider: event.provider,
                      providerSubscriptionId: result.snapshot.providerSubscriptionId,
                    },
                  },
                  select: {
                    organizationId: true,
                    status: true,
                    verifiedPaidThrough: true,
                    providerUpdatedAt: true,
                  },
                });
                if (
                  fresh &&
                  fresh.organizationId === result.snapshot.organizationId &&
                  fresh.status === "canceled" &&
                  (fresh.verifiedPaidThrough === null ||
                    verifiedEnd.getTime() > fresh.verifiedPaidThrough.getTime())
                ) {
                  await tx.subscription.updateMany({
                    where: {
                      organizationId: fresh.organizationId,
                      provider: event.provider,
                      providerSubscriptionId: result.snapshot.providerSubscriptionId,
                      status: "canceled",
                      providerUpdatedAt: fresh.providerUpdatedAt,
                    },
                    data: { verifiedPaidThrough: verifiedEnd },
                  });
                }
              }
              await this.markProcessed(tx, event.provider, event.providerEventId, claim);
            });
          }
          processed = true;
        } else {
          await this.prisma.$transaction((tx) =>
            this.markProcessed(tx, event.provider, event.providerEventId, claim),
          );
        }
        processed = true;
      }
      if (!processed) {
        await this.releaseClaim(event.id, event.provider, event.providerEventId, claim.lockedUntil, claim.attempts, this.clock.now());
      }
      return outcome;
    } catch (error) {
      if (error instanceof ClaimLostError) {
        this.logger.warn(
          "Pending billing event claim lost for " + event.provider + "/" + event.providerEventId,
        );
        throw error;
      }
      try {
        await this.releaseClaim(event.id, event.provider, event.providerEventId, claim.lockedUntil, claim.attempts, this.clock.now());
      } catch {
        this.logger.warn(
          "Pending billing event lease release failed for " + event.provider + "/" + event.providerEventId,
        );
      }
      throw error;
    }
  }

  private async releaseClaim(
    eventId: string,
    provider: string,
    providerEventId: string,
    lockedUntil: Date,
    attempts: number,
    now: Date,
  ): Promise<void> {
    if (attempts >= EVENT_MAX_ATTEMPTS) {
      await this.prisma.billingEvent.updateMany({
        where: {
          id: eventId,
          processedAt: null,
          failedAt: null,
          lockedUntil: { equals: lockedUntil },
        },
        data: { lockedUntil: null, failedAt: now, nextAttemptAt: null },
      });
      this.logger.warn(
        "Pending billing event " + provider + "/" + providerEventId + " dead-lettered after " + attempts + " attempts",
      );
      return;
    }
    const backoffMs = Math.min(EVENT_RETRY_BASE_MS * 2 ** (attempts - 1), EVENT_RETRY_MAX_MS);
    await this.prisma.billingEvent.updateMany({
      where: {
        id: eventId,
        processedAt: null,
        failedAt: null,
        lockedUntil: { equals: lockedUntil },
      },
      data: {
        lockedUntil: null,
        nextAttemptAt: new Date(now.getTime() + backoffMs),
      },
    });
  }

  private async persistScanProgressAndReleaseClaim(
    eventId: string,
    provider: string,
    providerEventId: string,
    claim: EventClaim,
    cursor: PaidHistoryScanCursor,
  ): Promise<void> {
    const updated = await this.prisma.billingEvent.updateMany({
      where: {
        id: eventId,
        processedAt: null,
        failedAt: null,
        lockedUntil: claim.lockedUntil,
        attempts: claim.attempts,
      },
      data: {
        verificationState: cursor as unknown as Prisma.InputJsonValue,
        lockedUntil: null,
        nextAttemptAt: this.clock.now(),
        attempts: Math.max(0, claim.attempts - 1),
      },
    });
    if (updated.count !== 1) throw new ClaimLostError();
    this.logger.debug(
      "Pending billing event scan progressed for " + provider + "/" + providerEventId,
    );
  }

  private async persistScanProgressAndBackoff(
    eventId: string,
    provider: string,
    providerEventId: string,
    claim: EventClaim,
    cursor: PaidHistoryScanCursor,
    now: Date,
  ): Promise<void> {
    const claimWhere = {
      id: eventId,
      processedAt: null,
      failedAt: null,
      lockedUntil: claim.lockedUntil,
      attempts: claim.attempts,
    };
    if (claim.attempts >= EVENT_MAX_ATTEMPTS) {
      const updated = await this.prisma.billingEvent.updateMany({
        where: claimWhere,
        data: {
          verificationState: cursor as unknown as Prisma.InputJsonValue,
          lockedUntil: null,
          failedAt: now,
          nextAttemptAt: null,
        },
      });
      if (updated.count !== 1) throw new ClaimLostError();
      this.logger.warn(
        "Pending billing event scan progressed and dead-lettered for " +
          provider +
          "/" +
          providerEventId +
          " after " +
          claim.attempts +
          " attempts",
      );
      return;
    }
    const backoffMs = Math.min(
      EVENT_RETRY_BASE_MS * 2 ** (claim.attempts - 1),
      EVENT_RETRY_MAX_MS,
    );
    const updated = await this.prisma.billingEvent.updateMany({
      where: claimWhere,
      data: {
        verificationState: cursor as unknown as Prisma.InputJsonValue,
        lockedUntil: null,
        nextAttemptAt: new Date(now.getTime() + backoffMs),
      },
    });
    if (updated.count !== 1) throw new ClaimLostError();
    this.logger.debug(
      "Pending billing event scan progressed for " + provider + "/" + providerEventId,
    );
  }

  private async settleResultIn(
    tx: Prisma.TransactionClient,
    provider: string,
    eventId: string,
    result: WebhookResult,
    verifiedPaidEnd: Date | null,
    deadlineMs?: number,
    eventDbId?: string,
    claim?: EventClaim,
    preAttribution?: SnapshotAttribution,
  ): Promise<SettledResult> {
    if (claim !== undefined) {
      if (eventDbId === undefined) throw new ClaimLostError();
      await this.assertClaimHeld(tx, eventDbId, claim);
    }
    if (result.kind === "ignored") {
      await this.markProcessed(tx, provider, eventId, claim);
      const reason = result.reason ?? "invalid";
      const alert =
        result.type.startsWith("subscription.") &&
        (UNMAPPED_REASONS as readonly string[]).includes(reason)
          ? { condition: "webhook.unmapped", subjectId: eventId, details: {} }
          : undefined;
      return { outcome: ("ignored_" + reason) as ApplyOutcome, alert, processed: true };
    }
    const settled = await this.applySnapshotIn(
      tx,
      provider,
      result.snapshot,
      false,
      false,
      verifiedPaidEnd,
      deadlineMs,
      preAttribution,
    );
    const retryVerification =
      (settled.outcome === "applied" || settled.outcome === "stale") &&
      result.snapshot.status === "canceled" &&
      verifiedPaidEnd === null &&
      (typeof this.provider?.getLastPaidPeriodEnd === "function" ||
        typeof this.provider?.scanLastPaidPeriodEnd === "function");
    const processed =
      !retryVerification &&
      (settled.outcome === "applied" ||
        settled.outcome === "stale" ||
        settled.outcome === "ignored_no_organization");
    if (processed) {
      await this.markProcessed(tx, provider, eventId, claim);
    }
    if (settled.outcome === "ignored_no_organization" && settled.alert === undefined) {
      settled.alert = { condition: "webhook.unmapped", subjectId: eventId, details: {} };
    }
    return { ...settled, processed };
  }

  private async settleAndAlert(settled: TransactionResult): Promise<ApplyOutcome> {
    if (settled.alert) {
      await this.alerts.send(settled.alert.condition, settled.alert.subjectId, settled.alert.details);
    }
    return settled.outcome;
  }

  // Same rules as recordAndApply without the billing_event insert; used by reconciliation.
  async applySnapshot(
    provider: string,
    snapshot: SubscriptionSnapshot,
    currentSnapshot = true,
    resolvePendingSeatLimit = false,
    deadlineMs?: number,
  ): Promise<ApplyOutcome> {
    const verifiedPaidEnd = await this.verifyCanceledPaidThrough(snapshot, deadlineMs);
    const settled = await this.prisma.$transaction((tx) =>
      this.applySnapshotIn(
        tx,
        provider,
        snapshot,
        currentSnapshot,
        resolvePendingSeatLimit,
        verifiedPaidEnd,
        deadlineMs,
      ),
    );
    if (settled.alert) {
      await this.alerts.send(settled.alert.condition, settled.alert.subjectId, settled.alert.details);
    }
    return settled.outcome;
  }

  private async assertClaimHeld(
    tx: Prisma.TransactionClient,
    eventDbId: string,
    claim: EventClaim,
  ): Promise<void> {
    const held = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM billing_event WHERE id = ${eventDbId} AND processed_at IS NULL AND failed_at IS NULL AND locked_until = ${claim.lockedUntil} AND attempts = ${claim.attempts} FOR UPDATE`;
    if (held.length !== 1) throw new ClaimLostError();
  }

  private async verifyCanceledPaidThroughStatus(
    snapshot: SubscriptionSnapshot,
    deadline?: number,
  ): Promise<PaidThroughVerification> {
    if (snapshot.status !== "canceled") {
      return { status: "empty" };
    }
    const provider = this.provider;
    const getLastPaidPeriodEnd = provider?.getLastPaidPeriodEnd;
    if (provider === null || typeof getLastPaidPeriodEnd !== "function") {
      return { status: "empty" };
    }
    try {
      const verifiedEnd =
        deadline === undefined
          ? await getLastPaidPeriodEnd.call(provider, snapshot.providerSubscriptionId)
          : await getLastPaidPeriodEnd.call(provider, snapshot.providerSubscriptionId, { deadline });
      if (verifiedEnd === null) {
        return { status: "empty" };
      }
      if (!(verifiedEnd instanceof Date) || !Number.isFinite(verifiedEnd.getTime())) {
        return { status: "failed" };
      }
      return { status: "verified", end: verifiedEnd };
    } catch {
      return { status: "failed" };
    }
  }

  private async verifyCanceledPaidThrough(
    snapshot: SubscriptionSnapshot,
    deadline?: number,
  ): Promise<Date | null> {
    if (snapshot.status !== "canceled") {
      return null;
    }
    const provider = this.provider;
    const getLastPaidPeriodEnd = provider?.getLastPaidPeriodEnd;
    if (provider === null || typeof getLastPaidPeriodEnd !== "function") {
      return null;
    }
    try {
      const verifiedEnd =
        deadline === undefined
          ? await getLastPaidPeriodEnd.call(provider, snapshot.providerSubscriptionId)
          : await getLastPaidPeriodEnd.call(provider, snapshot.providerSubscriptionId, { deadline });
      if (!(verifiedEnd instanceof Date) || !Number.isFinite(verifiedEnd.getTime())) {
        return null;
      }
      return verifiedEnd;
    } catch {
      return null;
    }
  }

  private async applySnapshotIn(
    tx: Prisma.TransactionClient,
    provider: string,
    s: SubscriptionSnapshot,
    currentSnapshot: boolean,
    resolvePendingSeatLimit = false,
    verifiedPaidEnd: Date | null = null,
    deadlineMs?: number,
    preAttribution?: SnapshotAttribution,
  ): Promise<TransactionResult> {
    let organizationId: string;
    let binding: SnapshotIntentBinding | undefined;
    if (s.organizationId === null) {
      const attribution =
        preAttribution ??
        (await attributeSnapshot(
          tx,
          provider,
          s,
          this.provider,
          deadlineMs,
          { allowStoredMappingShortcut: s.status === "canceled" && !currentSnapshot },
        ));
      if (attribution.organizationId === null) {
        if (attribution.retry) {
          if (currentSnapshot) {
            return { outcome: "ignored_no_organization" };
          }
          throw new AttributionRetryError();
        }
        return { outcome: "ignored_no_organization", alert: attribution.alert };
      }
      organizationId = attribution.organizationId;
      binding = attribution.binding;
    } else {
      organizationId = s.organizationId;
    }
    // Same lock the purge takes, so a subscription change and a purge never interleave.
    await lockOrganization(tx, organizationId);
    await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
    if (binding !== undefined && !(await bindSnapshotIntent(tx, binding))) {
      return { outcome: "ignored_no_organization" };
    }
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
    if (!organization) {
      return {
        outcome: "unknown_organization",
        alert: {
          condition: "webhook.unknown_organization",
          subjectId: organizationId,
          details: { organizationId },
        },
      };
    }
    const row = await tx.subscription.findUnique({ where: { organizationId } });
    if (
      row &&
      row.provider === provider &&
      (row.providerSubscriptionId === null || row.providerSubscriptionId === s.providerSubscriptionId) &&
      s.occurredAt <= row.providerUpdatedAt
    ) {
      if (resolvePendingSeatLimit && row.pendingSeatLimit !== null) {
        const pendingPlan = row.pendingPlan ?? null;
        const pendingInterval = row.pendingInterval ?? null;
        const pendingExtraSeats = row.pendingExtraSeats ?? null;
        const hasPendingTarget =
          pendingPlan !== null || pendingInterval !== null || pendingExtraSeats !== null;
        const storedMatchesPendingTarget =
          pendingPlan !== null &&
          pendingInterval !== null &&
          pendingExtraSeats !== null &&
          row.plan === pendingPlan &&
          row.interval === pendingInterval &&
          row.extraSeats === pendingExtraSeats;
        const storedSeats =
          isPlanKey(row.plan) ? seatCount(row.plan, row.extraSeats) : row.pendingSeatLimit;
        const storedGuardsLowerLimit = row.pendingSeatLimit < storedSeats;
        const storedSeatRule =
          storedGuardsLowerLimit
            ? storedSeats <= row.pendingSeatLimit
            : row.pendingSeatLimitAt !== null &&
              row.providerUpdatedAt > row.pendingSeatLimitAt &&
              storedSeats >= row.pendingSeatLimit;
        const storedSettled =
          row.status === "canceled" ||
          (hasPendingTarget ? storedMatchesPendingTarget && storedSeatRule : storedSeatRule);
        if (storedSettled) {
          await tx.subscription.upsert({
            where: { organizationId },
            create: {
              organizationId,
              plan: s.plan,
              interval: s.interval,
              status: s.status,
              extraSeats: s.extraSeats,
              currentPeriodEnd: s.currentPeriodEnd,
              cancelAtPeriodEnd: s.cancelAtPeriodEnd,
              provider,
              providerCustomerId: s.providerCustomerId,
              providerSubscriptionId: s.providerSubscriptionId,
              providerUpdatedAt: s.occurredAt,
              pausedAt: s.status !== "paused" ? null : s.occurredAt,
              deletesAt: null,
              pendingSeatLimit: null,
              pendingSeatLimitAt: null,
              pendingPlan: null,
              pendingInterval: null,
              pendingExtraSeats: null,
            },
            update: {
              pendingSeatLimit: null,
              pendingSeatLimitAt: null,
              pendingPlan: null,
              pendingInterval: null,
              pendingExtraSeats: null,
            },
          });
        }
      }
      if (
        s.status === "canceled" &&
        row.status === "canceled" &&
        row.providerSubscriptionId === s.providerSubscriptionId &&
        verifiedPaidEnd !== null &&
        (row.verifiedPaidThrough == null ||
          verifiedPaidEnd.getTime() > row.verifiedPaidThrough.getTime())
      ) {
        await tx.subscription.updateMany({
          where: {
            organizationId,
            provider,
            providerSubscriptionId: s.providerSubscriptionId,
            status: "canceled",
            providerUpdatedAt: row.providerUpdatedAt,
          },
          data: { verifiedPaidThrough: verifiedPaidEnd },
        });
      }
      if (row.providerSubscriptionId === s.providerSubscriptionId) {
        await completeSnapshotIntent(tx, provider, organizationId, s.providerSubscriptionId);
      }
      return { outcome: "stale" };
    }
    if (
      row &&
      row.provider === provider &&
      row.providerSubscriptionId !== null &&
      row.providerSubscriptionId !== s.providerSubscriptionId
    ) {
      if (ACTIVE_STATUSES.includes(row.status)) {
        return {
          outcome: "second_subscription",
          alert: {
            condition: "subscription.second_active",
            subjectId: organizationId,
            details: { organizationId },
          },
        };
      }
      if (!(row.status === "canceled" && LIVE_STATUSES.includes(s.status))) {
        return { outcome: "ignored_other_subscription" };
      }
      if (!currentSnapshot) {
        if (this.provider === null) {
          return { outcome: "ignored_other_subscription" };
        }
        let confirmed: SubscriptionSnapshot | null;
        try {
          confirmed = await this.provider.getSubscription(
            s.providerSubscriptionId,
            deadlineMs === undefined ? undefined : { deadline: deadlineMs },
          );
        } catch {
          return { outcome: "ignored_other_subscription" };
        }
        if (
          confirmed === null ||
          confirmed.providerSubscriptionId !== s.providerSubscriptionId ||
          !LIVE_STATUSES.includes(confirmed.status)
        ) {
          return { outcome: "ignored_other_subscription" };
        }
        let confirmedOrganizationId = confirmed.organizationId;
        let confirmedBinding: SnapshotIntentBinding | undefined;
        if (confirmedOrganizationId === null) {
          let attribution;
          try {
            attribution = await attributeSnapshot(tx, provider, confirmed, this.provider, deadlineMs);
          } catch {
            return { outcome: "ignored_other_subscription" };
          }
          if (attribution.retry) {
            throw new AttributionRetryError();
          }
          confirmedOrganizationId = attribution.organizationId;
          confirmedBinding =
            attribution.organizationId === null ? undefined : attribution.binding;
        }
        if (confirmedOrganizationId !== organizationId) {
          return { outcome: "ignored_other_subscription" };
        }
        if (
          confirmedBinding !== undefined &&
          !(await bindSnapshotIntent(tx, confirmedBinding))
        ) {
          return { outcome: "ignored_other_subscription" };
        }
        s = confirmed;
      }
    }
    const currentPeriodEnd =
      row &&
      row.provider === provider &&
      row.providerSubscriptionId === s.providerSubscriptionId &&
      s.currentPeriodEnd === null
        ? row.currentPeriodEnd
        : s.currentPeriodEnd;
    const storedVerifiedPaidThrough =
      row !== null &&
      row.provider === provider &&
      row.providerSubscriptionId === s.providerSubscriptionId
        ? row.verifiedPaidThrough ?? null
        : null;
    const verifiedPaidThrough =
      s.status === "canceled"
        ? verifiedPaidEnd !== null &&
          (storedVerifiedPaidThrough === null ||
            verifiedPaidEnd.getTime() > storedVerifiedPaidThrough.getTime())
          ? verifiedPaidEnd
          : storedVerifiedPaidThrough
        : null;
    const pausedAt =
      s.status !== "paused"
        ? null
        : s.pausedAt !== undefined && s.pausedAt !== null && !Number.isNaN(s.pausedAt.getTime())
          ? s.pausedAt
          : row !== null &&
            row.provider === provider &&
            row.providerSubscriptionId === s.providerSubscriptionId &&
            row.status === "paused" &&
            row.pausedAt !== null
            ? row.pausedAt
            : s.occurredAt;
    const pendingSeatLimit = row?.pendingSeatLimit ?? null;
    const pendingSeatLimitAt = row?.pendingSeatLimitAt ?? null;
    const pendingPlan = row?.pendingPlan ?? null;
    const pendingInterval = row?.pendingInterval ?? null;
    const pendingExtraSeats = row?.pendingExtraSeats ?? null;
    const hasPendingTarget =
      pendingPlan !== null || pendingInterval !== null || pendingExtraSeats !== null;
    const matchesPendingTarget =
      pendingPlan !== null &&
      pendingInterval !== null &&
      pendingExtraSeats !== null &&
      s.plan === pendingPlan &&
      s.interval === pendingInterval &&
      s.extraSeats === pendingExtraSeats;
    const seats = seatCount(s.plan, s.extraSeats);
    const rowSeats =
      row !== null && isPlanKey(row.plan)
        ? seatCount(row.plan, row.extraSeats)
        : pendingSeatLimit ?? seats;
    const guardsLowerLimit = pendingSeatLimit !== null && pendingSeatLimit < rowSeats;
    const reflectsChange =
      row !== null &&
      (
        seats !== rowSeats ||
        s.plan !== row.plan ||
        s.interval !== row.interval ||
        s.extraSeats !== row.extraSeats
      );
    const pendingSeatRule =
      pendingSeatLimit !== null &&
      (
        pendingSeatLimitAt === null
          ? seats <= pendingSeatLimit
          : (resolvePendingSeatLimit ? this.clock.now() : s.occurredAt) > pendingSeatLimitAt &&
            (guardsLowerLimit
              ? seats <= pendingSeatLimit
              : seats >= pendingSeatLimit && reflectsChange)
      );
    const pendingSettled =
      pendingSeatLimit !== null &&
      (hasPendingTarget ? matchesPendingTarget : true) &&
      pendingSeatRule;
    const clearPending =
      pendingSeatLimit !== null && (s.status === "canceled" || pendingSettled);
    const data = {
      plan: s.plan,
      interval: s.interval,
      status: s.status,
      extraSeats: s.extraSeats,
      currentPeriodEnd,
      verifiedPaidThrough,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
      provider,
      providerCustomerId: s.providerCustomerId,
      providerSubscriptionId: s.providerSubscriptionId,
      providerUpdatedAt: s.occurredAt,
      pausedAt,
      deletesAt: null,
      pendingSeatLimit: clearPending ? null : pendingSeatLimit,
      pendingSeatLimitAt: clearPending ? null : pendingSeatLimitAt,
      pendingPlan: pendingSeatLimit !== null && !clearPending ? pendingPlan : null,
      pendingInterval: pendingSeatLimit !== null && !clearPending ? pendingInterval : null,
      pendingExtraSeats: pendingSeatLimit !== null && !clearPending ? pendingExtraSeats : null,
    };
    await tx.subscription.upsert({
      where: { organizationId },
      create: { organizationId, ...data },
      update: data,
    });
    await completeSnapshotIntent(tx, provider, organizationId, s.providerSubscriptionId);
    return { outcome: "applied" };
  }

  private async markProcessed(
    tx: Prisma.TransactionClient,
    provider: string,
    providerEventId: string,
    claim?: EventClaim,
  ): Promise<void> {
    if (claim !== undefined) {
      const updated = await tx.billingEvent.updateMany({
        where: {
          provider,
          providerEventId,
          processedAt: null,
          lockedUntil: claim.lockedUntil,
          attempts: claim.attempts,
        },
        data: { processedAt: this.clock.now(), lockedUntil: null, verificationState: Prisma.DbNull },
      });
      if (updated.count !== 1) throw new ClaimLostError();
      return;
    }
    await tx.billingEvent.update({
      where: { provider_providerEventId: { provider, providerEventId } },
      data: { processedAt: this.clock.now(), lockedUntil: null, verificationState: Prisma.DbNull },
    });
  }
}
