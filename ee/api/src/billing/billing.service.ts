// The only writer of the subscription row from provider events. One transaction
// per webhook: record billing_event, apply or skip the snapshot, mark processed.
// Alerts carry ids and counts only, never payload contents.

import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingAlerts, type AlertDetails } from "./alerts.js";
import { attributeSnapshot, bindSnapshotIntent, CHECKOUT_INTENT_OPERATOR_STATE, completeSnapshotIntent, isHeldCheckoutIntent, type SnapshotAttribution, type SnapshotIntentBinding } from "./checkout-intents.js";
import { CLOCK, type Clock } from "./clock.js";
import { lockOrganization } from "./purge-port.js";
import { addDays, canceledAccessEnd, countSeatsInUse } from "./plan-entitlements.js";
import { DELETE_AFTER_DAYS, isPlanKey, seatCount } from "./plans.js";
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

type PreReplacementRow = {
  provider: string;
  providerSubscriptionId: string;
  status: string;
};

type PreReplacementConfirmation =
  | {
      confirmed: SubscriptionSnapshot;
      attribution?: SnapshotAttribution;
      expectedRow: PreReplacementRow;
    }
  | { rejected: true; expectedRow: PreReplacementRow };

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
const SETTLED_RECOVERY_STATUSES: readonly string[] = ["active", "trialing"];

// How long after a pending marker is written a change may still be dispatched. The provider adapter
// refuses to send the PATCH once this deadline passes. Settled markers also wait this long before a
// fresh read that does not show the requested terms can release them.
export const PENDING_CHANGE_SETTLE_MS = 15 * 60 * 1000;

// Allowed past a dispatch deadline before a matching read may release an unacknowledged marker: for
// clock differences between instances, and a process that froze just before its send.
const PENDING_RELEASE_MARGIN_MS = 30 * 1000;

const NO_PENDING_CHANGE = {
  pendingOperationId: null,
  pendingDispatchDeadlineAt: null,
  pendingDispatchMayHaveSent: false,
  pendingSettledAt: null,
  pendingSeatLimit: null,
  pendingSeatLimitAt: null,
  pendingPlan: null,
  pendingInterval: null,
  pendingExtraSeats: null,
};

type PendingChange = {
  pendingOperationId?: string | null;
  pendingDispatchDeadlineAt?: Date | null;
  pendingDispatchMayHaveSent?: boolean;
  pendingSettledAt?: Date | null;
  pendingSeatLimitAt?: Date | null;
  pendingPlan?: string | null;
  pendingInterval?: string | null;
  pendingExtraSeats?: number | null;
};

// A stored row as a request saw it. Passing it lets that request's provider read correct the row
// although the revision time did not move.
export type UnrevisedRepair = {
  providerSubscriptionId: string;
  providerUpdatedAt: Date;
  plan: string;
  interval: string;
  extraSeats: number;
  status: string;
};

export type PendingChangeBinding = {
  pendingOperationId: string | null;
  pendingSeatLimitAt: Date;
  pendingDispatchDeadlineAt?: Date | null;
  pendingDispatchMayHaveSent?: boolean;
};

// True when nothing was sent for this marker. A dispatch is recorded together with its deadline
// before the PATCH leaves, so no deadline means no PATCH. Rows without an operation id can come from
// a release that recorded nothing before sending, and are not known to be unsent.
export function isKnownUnsentMarker(marker: {
  pendingOperationId: string | null;
  pendingDispatchDeadlineAt: Date | null;
  pendingSettledAt: Date | null;
}): boolean {
  return (
    marker.pendingOperationId !== null &&
    marker.pendingDispatchDeadlineAt === null &&
    marker.pendingSettledAt === null
  );
}

type Terms = { plan: string; interval: string; status: string; extraSeats: number };

// Whether the provider's terms decide a pending change. freshReadAt is when we asked the provider
// for them, or null for a webhook, which can be late and so can only confirm the change. Both times
// compared here come from our own clock, so skew against the provider's clock does not matter.
function resolvesPendingChange(
  pending: PendingChange,
  terms: Terms,
  freshReadAt: Date | null,
): boolean {
  const matches =
    terms.status === "canceled" ||
    (terms.plan === pending.pendingPlan &&
      terms.interval === pending.pendingInterval &&
      terms.extraSeats === pending.pendingExtraSeats);
  if (pending.pendingSeatLimitAt == null) {
    return false;
  }
  // A marker is settled only once the provider acknowledged the change. While it is unsettled the
  // dispatch request or the provider write may still be outstanding: a timeout, network error, or
  // 5xx followed by an unchanged read does not prove the write will never land. Neither a webhook
  // nor a deadline window can release it. Only a fresh read that observes conclusive provider
  // terms (the requested terms or a cancellation) releases it. A definitive rejection clears the
  // marker in the controller, and an old marker that recorded no dispatch is retired.
  if (pending.pendingSettledAt == null) {
    if (freshReadAt === null) {
      return false;
    }
    if (freshReadAt.getTime() < pending.pendingSeatLimitAt.getTime()) {
      return false;
    }
    // Until the dispatch deadline the PATCH may not even have left, so requested terms seen now can
    // be someone else's and ours could still follow. A cancellation is final either way. A marker
    // without an operation id recorded no deadline, so its age stands in for one.
    const deadline =
      pending.pendingDispatchDeadlineAt?.getTime() ??
      (pending.pendingOperationId == null
        ? pending.pendingSeatLimitAt.getTime() + PENDING_CHANGE_SETTLE_MS
        : null);
    if (
      terms.status !== "canceled" &&
      deadline !== null &&
      freshReadAt.getTime() < deadline + PENDING_RELEASE_MARGIN_MS
    ) {
      return false;
    }
    return matches;
  }
  // Once the provider has acknowledged the change, keep the existing settlement rules.
  if (freshReadAt === null) {
    return matches;
  }
  if (freshReadAt.getTime() < pending.pendingSeatLimitAt.getTime()) {
    return false;
  }
  // A read that started before the acknowledgement may not show the change yet.
  if (terms.status !== "canceled" && freshReadAt.getTime() < pending.pendingSettledAt.getTime()) {
    return false;
  }
  return (
    matches ||
    freshReadAt.getTime() - pending.pendingSeatLimitAt.getTime() >= PENDING_CHANGE_SETTLE_MS
  );
}

function pendingMarkerWhere(
  row: PendingChange | null,
  pendingRead: PendingChangeBinding | null | undefined,
): {
  pendingOperationId: string | null;
  pendingSeatLimitAt: Date | null;
  pendingDispatchDeadlineAt?: Date | null;
  pendingDispatchMayHaveSent?: boolean;
} {
  if (pendingRead === undefined) {
    return {
      pendingOperationId: row?.pendingOperationId ?? null,
      pendingSeatLimitAt: row?.pendingSeatLimitAt ?? null,
      pendingDispatchDeadlineAt: row?.pendingDispatchDeadlineAt ?? null,
      pendingDispatchMayHaveSent: row?.pendingDispatchMayHaveSent ?? false,
    };
  }
  if (pendingRead === null) {
    return {
      pendingOperationId: null,
      pendingSeatLimitAt: null,
      pendingDispatchDeadlineAt: null,
      pendingDispatchMayHaveSent: false,
    };
  }
  const where = {
    pendingOperationId: pendingRead.pendingOperationId,
    pendingSeatLimitAt: pendingRead.pendingSeatLimitAt,
  } as {
    pendingOperationId: string | null;
    pendingSeatLimitAt: Date | null;
    pendingDispatchDeadlineAt?: Date | null;
    pendingDispatchMayHaveSent?: boolean;
  };
  if (pendingRead.pendingDispatchDeadlineAt !== undefined) {
    where.pendingDispatchDeadlineAt = pendingRead.pendingDispatchDeadlineAt;
  }
  if (pendingRead.pendingDispatchMayHaveSent !== undefined) {
    where.pendingDispatchMayHaveSent = pendingRead.pendingDispatchMayHaveSent;
  }
  return where;
}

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
  if (record.scanComplete === true) return null;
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

function parseCompletedScanResult(value: unknown): { end: Date | null } | null {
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
  if (record.scanComplete !== true) return null;
  if (record.endIso !== null && typeof record.endIso !== "string") return null;
  if (record.endIso === null) return { end: null };
  const end = new Date(record.endIso);
  if (!Number.isFinite(end.getTime())) return null;
  return { end };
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
    let preAttribution: SnapshotAttribution | undefined;
    let preReplacementConfirmation: PreReplacementConfirmation | undefined;
    if (result.kind === "subscription") {
      if (result.snapshot.organizationId === null) {
        preAttribution = await attributeSnapshot(
          this.prisma,
          provider,
          result.snapshot,
          this.provider,
          undefined,
          { allowStoredMappingShortcut: result.snapshot.status === "canceled" },
        );
        await this.alertHeldAttribution(preAttribution);
      }
      const replacementOrganizationId =
        result.snapshot.organizationId ?? preAttribution?.organizationId ?? null;
      preReplacementConfirmation = await this.precomputeReplacementConfirmation(
        provider,
        result.snapshot,
        replacementOrganizationId,
        undefined,
        false,
      );
    }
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
      return this.settleResultIn(
        tx,
        provider,
        event.eventId,
        result,
        verifiedPaidEnd,
        undefined,
        undefined,
        undefined,
        preAttribution,
        preReplacementConfirmation,
      );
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
      let preReplacementConfirmation: PreReplacementConfirmation | undefined;
      if (result.kind === "subscription") {
        if (result.snapshot.organizationId === null) {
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
          await this.alertHeldAttribution(preAttribution);
          if (preAttribution.organizationId === null && preAttribution.retry) {
            throw new AttributionRetryError();
          }
        }
        const replacementOrganizationId =
          result.snapshot.organizationId ?? preAttribution?.organizationId ?? null;
        preReplacementConfirmation = await this.precomputeReplacementConfirmation(
          event.provider,
          result.snapshot,
          replacementOrganizationId,
          attemptDeadline,
          false,
        );
        if (
          Date.now() >=
          Math.min(claim.leaseDeadlineMs, attemptDeadline + EVENT_SETTLE_RESERVE_MS) -
            EVENT_SETTLE_SAFETY_MARGIN_MS
        ) {
          throw new Error("Billing event claim lease is at risk.");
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
          preReplacementConfirmation,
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
        let verification: PaidThroughVerification;
        let completedScanThisAttempt = false;
        const completedScanResult = parseCompletedScanResult(claim.verificationState);
        if (completedScanResult !== null) {
          verification =
            completedScanResult.end === null
              ? { status: "empty" }
              : { status: "verified", end: completedScanResult.end };
        } else {
          const previousCursor = parsePaidHistoryScanCursor(claim.verificationState);
          const normalizedPreviousCursor =
            previousCursor ?? INITIAL_PAID_HISTORY_SCAN_CURSOR;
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
              completedScanThisAttempt = true;
            } else {
              verification = { status: "failed" };
            }
          } else {
            verification = await this.verifyCanceledPaidThroughStatus(
              result.snapshot,
              verifyDeadline,
            );
          }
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
            const deferCompletedScanAttribution = async (): Promise<void> => {
              if (
                completedScanThisAttempt &&
                Date.now() >= verifyDeadline - EVENT_SETTLE_SAFETY_MARGIN_MS
              ) {
                await this.persistCompletedScanResultAndDefer(
                  event.id,
                  claim,
                  verifiedEnd,
                  this.clock.now(),
                );
                return;
              }
              await this.releaseClaim(
                event.id,
                event.provider,
                event.providerEventId,
                claim.lockedUntil,
                claim.attempts,
                this.clock.now(),
              );
            };
            if (Date.now() >= verifyDeadline - EVENT_SETTLE_SAFETY_MARGIN_MS) {
              await deferCompletedScanAttribution();
              return outcome;
            }
            if (completedScanThisAttempt) {
              await this.persistCompletedScanResult(event.id, claim, verifiedEnd);
            }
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
              await deferCompletedScanAttribution();
              return outcome;
            }
            if (fullAttribution.organizationId === null) {
              if (fullAttribution.retry) {
                await deferCompletedScanAttribution();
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

  private async persistCompletedScanResult(
    eventId: string,
    claim: EventClaim,
    end: Date,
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
        verificationState: {
          scanComplete: true,
          endIso: end.toISOString(),
        } as Prisma.InputJsonValue,
      },
    });
    if (updated.count !== 1) throw new ClaimLostError();
  }

  private async persistCompletedScanResultAndDefer(
    eventId: string,
    claim: EventClaim,
    end: Date,
    now: Date,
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
        verificationState: {
          scanComplete: true,
          endIso: end.toISOString(),
        } as Prisma.InputJsonValue,
        lockedUntil: null,
        nextAttemptAt: now,
        attempts: Math.max(0, claim.attempts - 1),
      },
    });
    if (updated.count !== 1) throw new ClaimLostError();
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
    preReplacementConfirmation?: PreReplacementConfirmation,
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
      null,
      verifiedPaidEnd,
      deadlineMs,
      preAttribution,
      preReplacementConfirmation,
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

  // A held (retried) attribution never reaches the settled alert, so it is sent here.
  private async alertHeldAttribution(attribution: SnapshotAttribution): Promise<void> {
    if (attribution.organizationId === null && attribution.retry && attribution.alert) {
      await this.alerts.send(attribution.alert.condition, attribution.alert.subjectId, attribution.alert.details);
    }
  }

  // A binding refused because the intent was quarantined after it was resolved must keep the event.
  private async retryIfQuarantined(
    tx: Prisma.TransactionClient,
    binding: SnapshotIntentBinding,
    currentSnapshot: boolean,
  ): Promise<void> {
    if (currentSnapshot) {
      return;
    }
    const intent = await tx.billingCheckoutIntent.findUnique({
      where: { id: binding.intentId },
      select: { status: true },
    });
    if (intent?.status === CHECKOUT_INTENT_OPERATOR_STATE) {
      throw new AttributionRetryError();
    }
  }

  private async settleAndAlert(settled: TransactionResult): Promise<ApplyOutcome> {
    if (settled.alert) {
      await this.alerts.send(settled.alert.condition, settled.alert.subjectId, settled.alert.details);
    }
    return settled.outcome;
  }

  // Drops a marker that sent nothing. It applies only while the same operation still has no recorded
  // dispatch, so its worker, if it resumes, fails to record one and sends nothing.
  async retireUnsentPendingChange(
    organizationId: string,
    marker: { pendingOperationId: string | null; pendingSeatLimitAt: Date },
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockOrganization(tx, organizationId);
      const updated = await tx.subscription.updateMany({
        where: {
          organizationId,
          pendingOperationId: marker.pendingOperationId,
          pendingSeatLimitAt: marker.pendingSeatLimitAt,
          pendingDispatchDeadlineAt: null,
          pendingSettledAt: null,
        },
        data: NO_PENDING_CHANGE,
      });
      return updated.count === 1;
    });
  }

  // Same rules as recordAndApply without the billing_event insert; used by reconciliation and plan
  // changes. freshReadAt is when the snapshot was requested from the provider, when the caller did
  // so just now: only such a read can show that a pending change did not happen.
  async applySnapshot(
    provider: string,
    snapshot: SubscriptionSnapshot,
    currentSnapshot = true,
    freshReadAt: Date | null = null,
    deadlineMs?: number,
    pendingRead?: PendingChangeBinding | null,
    repair?: UnrevisedRepair,
    settledRecoveryTransactionId: string | null = null,
  ): Promise<ApplyOutcome> {
    const verifiedPaidEnd = await this.verifyCanceledPaidThrough(snapshot, deadlineMs);
    let preAttribution: SnapshotAttribution | undefined;
    if (snapshot.organizationId === null) {
      preAttribution = await attributeSnapshot(
        this.prisma,
        provider,
        snapshot,
        this.provider,
        deadlineMs,
        { allowStoredMappingShortcut: snapshot.status === "canceled" && !currentSnapshot },
      );
      await this.alertHeldAttribution(preAttribution);
    }
    const replacementOrganizationId =
      snapshot.organizationId ?? preAttribution?.organizationId ?? null;
    const preReplacementConfirmation = await this.precomputeReplacementConfirmation(
      provider,
      snapshot,
      replacementOrganizationId,
      deadlineMs,
      currentSnapshot,
    );
    const settled = await this.prisma.$transaction((tx) =>
      this.applySnapshotIn(
        tx,
        provider,
        snapshot,
        currentSnapshot,
        freshReadAt,
        verifiedPaidEnd,
        deadlineMs,
        preAttribution,
        preReplacementConfirmation,
        pendingRead,
        repair,
        settledRecoveryTransactionId,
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

  private async precomputeReplacementConfirmation(
    providerName: string,
    snapshot: SubscriptionSnapshot,
    organizationId: string | null,
    deadlineMs: number | undefined,
    currentSnapshot: boolean,
  ): Promise<PreReplacementConfirmation | undefined> {
    if (
      currentSnapshot ||
      organizationId === null ||
      !LIVE_STATUSES.includes(snapshot.status)
    ) {
      return undefined;
    }
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, providerSubscriptionId: true, status: true },
    });
    if (
      row === null ||
      row.provider !== providerName ||
      row.providerSubscriptionId === null ||
      row.providerSubscriptionId === snapshot.providerSubscriptionId ||
      row.status !== "canceled"
    ) {
      return undefined;
    }
    const expectedRow = {
      provider: row.provider,
      providerSubscriptionId: row.providerSubscriptionId,
      status: row.status,
    };
    if (this.provider === null) {
      return { rejected: true, expectedRow };
    }
    let confirmed: SubscriptionSnapshot | null;
    try {
      confirmed = await this.provider.getSubscription(
        snapshot.providerSubscriptionId,
        deadlineMs === undefined ? undefined : { deadline: deadlineMs },
      );
    } catch {
      return { rejected: true, expectedRow };
    }
    if (
      confirmed === null ||
      confirmed.providerSubscriptionId !== snapshot.providerSubscriptionId ||
      !LIVE_STATUSES.includes(confirmed.status)
    ) {
      return { rejected: true, expectedRow };
    }
    if (confirmed.organizationId !== null) {
      if (confirmed.organizationId !== organizationId) {
        return { rejected: true, expectedRow };
      }
      return { confirmed, expectedRow };
    }
    let attribution: SnapshotAttribution;
    try {
      attribution = await attributeSnapshot(
        this.prisma,
        providerName,
        confirmed,
        this.provider,
        deadlineMs,
      );
    } catch {
      return { rejected: true, expectedRow };
    }
    if (attribution.retry) {
      throw new AttributionRetryError();
    }
    if (attribution.organizationId === null || attribution.organizationId !== organizationId) {
      return { rejected: true, expectedRow };
    }
    return { confirmed, attribution, expectedRow };
  }

  private async applySnapshotIn(
    tx: Prisma.TransactionClient,
    provider: string,
    s: SubscriptionSnapshot,
    currentSnapshot: boolean,
    freshReadAt: Date | null = null,
    verifiedPaidEnd: Date | null = null,
    deadlineMs?: number,
    preAttribution?: SnapshotAttribution,
    preReplacementConfirmation?: PreReplacementConfirmation,
    pendingRead?: PendingChangeBinding | null,
    repair?: UnrevisedRepair,
    settledRecoveryTransactionId: string | null = null,
  ): Promise<TransactionResult> {
    let organizationId: string;
    let binding: SnapshotIntentBinding | undefined;
    if (s.organizationId === null) {
      if (preAttribution === undefined) {
        if (currentSnapshot) {
          return { outcome: "ignored_no_organization" };
        }
        throw new AttributionRetryError();
      }
      const attribution = preAttribution;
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
      await this.retryIfQuarantined(tx, binding, currentSnapshot);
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
    // Callers that already hold an organization id skip attribution, so check the quarantine here
    // too. A subscription already stored for this organization keeps updating.
    if (row === null || row.provider !== provider || row.providerSubscriptionId !== s.providerSubscriptionId) {
      const linked = await tx.billingCheckoutIntent.findUnique({
        where: {
          provider_providerSubscriptionId: { provider, providerSubscriptionId: s.providerSubscriptionId },
        },
        select: { status: true },
      });
      if (linked !== null && isHeldCheckoutIntent(linked.status)) {
        if (linked.status === CHECKOUT_INTENT_OPERATOR_STATE && !currentSnapshot) {
          throw new AttributionRetryError();
        }
        return { outcome: "ignored_no_organization" };
      }
    }
    const pendingMarkerExists = row !== null && (row.pendingSeatLimit ?? null) !== null;
    const pendingMarkerMatchesRead =
      pendingRead === undefined ||
      (pendingRead !== null &&
        pendingMarkerExists &&
        row !== null &&
        (row.pendingOperationId ?? null) === pendingRead.pendingOperationId &&
        row.pendingSeatLimitAt != null &&
        row.pendingSeatLimitAt.getTime() === pendingRead.pendingSeatLimitAt.getTime() &&
        (pendingRead.pendingDispatchDeadlineAt === undefined ||
          (row.pendingDispatchDeadlineAt ?? null)?.getTime() ===
            pendingRead.pendingDispatchDeadlineAt?.getTime()) &&
        (pendingRead.pendingDispatchMayHaveSent === undefined ||
          (row.pendingDispatchMayHaveSent ?? false) === pendingRead.pendingDispatchMayHaveSent));
    const pendingMarkerIdentity = pendingMarkerWhere(row, pendingRead);
    const pendingForDecision =
      pendingRead !== undefined && pendingRead !== null && row !== null
        ? {
            ...row,
            pendingSeatLimitAt: pendingRead.pendingSeatLimitAt,
            pendingDispatchDeadlineAt:
              pendingRead.pendingDispatchDeadlineAt !== undefined
                ? pendingRead.pendingDispatchDeadlineAt
                : row.pendingDispatchDeadlineAt ?? null,
            pendingDispatchMayHaveSent:
              pendingRead.pendingDispatchMayHaveSent !== undefined
                ? pendingRead.pendingDispatchMayHaveSent
                : row.pendingDispatchMayHaveSent ?? false,
          }
        : row;
    // A fresh read can differ from the row at the same revision, if the provider changed the terms
    // without bumping it. The row cannot be trusted to judge a pending change then, so once the read
    // can decide it (requested terms, a cancellation, or the window has passed) the read is applied
    // below. A canceled row is not revived this way.
    const unrevisedDifference =
      freshReadAt !== null &&
      row !== null &&
      row.status !== "canceled" &&
      row.providerSubscriptionId === s.providerSubscriptionId &&
      s.occurredAt.getTime() === row.providerUpdatedAt.getTime() &&
      (s.plan !== row.plan ||
        s.interval !== row.interval ||
        s.extraSeats !== row.extraSeats ||
        s.status !== row.status);
    const unrevisedChangeLanded =
      unrevisedDifference &&
      pendingMarkerExists &&
      pendingMarkerMatchesRead &&
      pendingForDecision !== null &&
      resolvesPendingChange(pendingForDecision, s, freshReadAt);
    // Only for the request that read the provider, with no change pending and the row still as that
    // request saw it. Other reads and webhooks may be older than the row they would overwrite.
    const unrevisedRepair =
      repair !== undefined &&
      unrevisedDifference &&
      !pendingMarkerExists &&
      row.providerSubscriptionId === repair.providerSubscriptionId &&
      row.providerUpdatedAt.getTime() === repair.providerUpdatedAt.getTime() &&
      row.plan === repair.plan &&
      row.interval === repair.interval &&
      row.extraSeats === repair.extraSeats &&
      row.status === repair.status;
    // A fresh snapshot at the stored revision can independently confirm an unsettled marker, even
    // when a webhook already stored the same requested terms. Only the snapshot's own terms may
    // release an unsettled marker here; stored terms alone cannot.
    const freshSnapshotConfirmsPending =
      freshReadAt !== null &&
      row !== null &&
      pendingMarkerExists &&
      pendingMarkerMatchesRead &&
      pendingForDecision !== null &&
      row.providerSubscriptionId === s.providerSubscriptionId &&
      s.occurredAt.getTime() === row.providerUpdatedAt.getTime() &&
      resolvesPendingChange(pendingForDecision, s, freshReadAt);
    if (
      row &&
      row.provider === provider &&
      (row.providerSubscriptionId === null || row.providerSubscriptionId === s.providerSubscriptionId) &&
      s.occurredAt <= row.providerUpdatedAt &&
      !unrevisedChangeLanded &&
      !unrevisedRepair
    ) {
      // Otherwise the row is at least as new as this read, so its terms are the ones to judge by.
      // An unsettled marker cannot be released from stored terms: those may come from a delayed
      // webhook or snapshot, not from an observed provider write outcome. A fresh snapshot at the
      // stored revision that itself confirms the requested terms is conclusive and clears it.
      if (
        freshSnapshotConfirmsPending ||
        (freshReadAt !== null &&
          !unrevisedDifference &&
          pendingMarkerExists &&
          pendingMarkerMatchesRead &&
          pendingForDecision !== null &&
          (pendingForDecision.pendingSettledAt != null || row.status === "canceled") &&
          resolvesPendingChange(pendingForDecision, row, freshReadAt))
      ) {
        await tx.subscription.updateMany({
          where: {
            organizationId,
            provider,
            providerSubscriptionId: row.providerSubscriptionId,
            status: row.status,
            providerUpdatedAt: row.providerUpdatedAt,
            pendingOperationId: pendingMarkerIdentity.pendingOperationId,
            pendingSeatLimitAt: pendingMarkerIdentity.pendingSeatLimitAt,
          },
          data: NO_PENDING_CHANGE,
        });
      }
      if (
        row.pendingRecoveryTransactionId !== null &&
        row.providerSubscriptionId === s.providerSubscriptionId &&
        (row.pendingRecoveryTransactionId === settledRecoveryTransactionId ||
          (s.originTransactionId === row.pendingRecoveryTransactionId && SETTLED_RECOVERY_STATUSES.includes(s.status)))
      ) {
        await tx.subscription.updateMany({
          where: {
            organizationId,
            provider,
            providerSubscriptionId: s.providerSubscriptionId,
            status: row.status,
            providerUpdatedAt: row.providerUpdatedAt,
            pendingRecoveryTransactionId: row.pendingRecoveryTransactionId,
          },
          data: { pendingRecoveryTransactionId: null },
        });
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
        if (preReplacementConfirmation === undefined) {
          throw new AttributionRetryError();
        }
        const expectedRow = preReplacementConfirmation.expectedRow;
        if (
          row.provider !== expectedRow.provider ||
          row.providerSubscriptionId !== expectedRow.providerSubscriptionId ||
          row.status !== expectedRow.status
        ) {
          throw new AttributionRetryError();
        }
        if ("rejected" in preReplacementConfirmation) {
          return { outcome: "ignored_other_subscription" };
        }
        let confirmedOrganizationId = preReplacementConfirmation.confirmed.organizationId;
        let confirmedBinding: SnapshotIntentBinding | undefined;
        if (confirmedOrganizationId === null) {
          const attribution = preReplacementConfirmation.attribution;
          if (attribution === undefined || attribution.organizationId === null) {
            throw new AttributionRetryError();
          }
          confirmedOrganizationId = attribution.organizationId;
          confirmedBinding = attribution.binding;
        }
        if (confirmedOrganizationId !== organizationId) {
          return { outcome: "ignored_other_subscription" };
        }
        if (
          confirmedBinding !== undefined &&
          !(await bindSnapshotIntent(tx, confirmedBinding))
        ) {
          await this.retryIfQuarantined(tx, confirmedBinding, currentSnapshot);
          return { outcome: "ignored_other_subscription" };
        }
        s = preReplacementConfirmation.confirmed;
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
    // An extended deletion date, which owners may have been told, survives a subscription that stays
    // paused or canceled. One inside the new grace period is dropped, or the row would read as inconsistent.
    const lapsed = ["paused", "canceled"];
    const deletesAt =
      row?.provider === provider &&
      row.providerSubscriptionId === s.providerSubscriptionId &&
      lapsed.includes(row.status) &&
      lapsed.includes(s.status) &&
      row.deletesAt &&
      row.deletesAt > addDays(pausedAt ?? canceledAccessEnd(verifiedPaidThrough ?? s.occurredAt, s.occurredAt), DELETE_AFTER_DAYS)
        ? row.deletesAt
        : null;
    // A marker belongs to one subscription and must not cap its replacement.
    const markerBelongsToSnapshot =
      pendingMarkerExists && row.providerSubscriptionId === s.providerSubscriptionId;
    const resolvedPending =
      markerBelongsToSnapshot &&
      pendingMarkerMatchesRead &&
      pendingForDecision !== null &&
      resolvesPendingChange(pendingForDecision, s, freshReadAt);
    const pending =
      markerBelongsToSnapshot && !resolvedPending
        ? {
            pendingOperationId: row.pendingOperationId ?? null,
            pendingDispatchDeadlineAt: row.pendingDispatchDeadlineAt ?? null,
            pendingDispatchMayHaveSent: row.pendingDispatchMayHaveSent ?? false,
            pendingSettledAt: row.pendingSettledAt ?? null,
            pendingSeatLimit: row.pendingSeatLimit,
            pendingSeatLimitAt: row.pendingSeatLimitAt,
            pendingPlan: row.pendingPlan,
            pendingInterval: row.pendingInterval,
            pendingExtraSeats: row.pendingExtraSeats,
          }
        : NO_PENDING_CHANGE;
    const recoveryMarkerRetired =
      row !== null &&
      row.providerSubscriptionId === s.providerSubscriptionId &&
      row.pendingRecoveryTransactionId !== null &&
      (row.pendingRecoveryTransactionId === settledRecoveryTransactionId ||
        (s.originTransactionId === row.pendingRecoveryTransactionId && SETTLED_RECOVERY_STATUSES.includes(s.status)));
    const replacingSubscription =
      row !== null && row.providerSubscriptionId !== s.providerSubscriptionId;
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
      deletesAt,
      ...(replacingSubscription ? { pendingRecoveryTransactionId: null } : {}),
      ...pending,
    };
    if (row === null) {
      await tx.subscription.upsert({
        where: { organizationId },
        create: { organizationId, ...data },
        update: data,
      });
    } else {
      // Keep a local ownership witness for the previous subscription before the
      // organization-scoped row is replaced by a resubscription. Verified history
      // is separate from purchase intents, so the witness cannot bind or settle a
      // webhook as a paid checkout. This synthetic key is never sent to Paddle.
      if (
        row.providerSubscriptionId !== null &&
        row.providerSubscriptionId !== s.providerSubscriptionId &&
        row.providerCustomerId !== null
      ) {
        const historicalHistory = await tx.billingVerifiedHistory.findUnique({
          where: {
            provider_providerSubscriptionId: {
              provider,
              providerSubscriptionId: row.providerSubscriptionId,
            },
          },
        });
        if (historicalHistory === null) {
          await tx.billingVerifiedHistory.create({
            data: {
              organizationId,
              provider,
              providerTransactionId: `legacy-subscription:${row.providerSubscriptionId}`,
              providerCustomerId: row.providerCustomerId,
              providerSubscriptionId: row.providerSubscriptionId,
            },
          });
        }
      }
      const updated = await tx.subscription.updateMany({
        where: {
          organizationId,
          provider: row.provider,
          providerSubscriptionId: row.providerSubscriptionId,
          status: row.status,
          providerUpdatedAt: row.providerUpdatedAt,
          pendingOperationId: pendingMarkerIdentity.pendingOperationId,
          pendingSeatLimitAt: pendingMarkerIdentity.pendingSeatLimitAt,
        },
        data,
      });
      if (updated.count !== 1) {
        return { outcome: "stale" };
      }
      if (recoveryMarkerRetired) {
        await tx.subscription.updateMany({
          where: {
            organizationId,
            provider,
            providerSubscriptionId: s.providerSubscriptionId,
            status: s.status,
            providerUpdatedAt: s.occurredAt,
            pendingRecoveryTransactionId: row.pendingRecoveryTransactionId,
          },
          data: { pendingRecoveryTransactionId: null },
        });
      }
    }
    await completeSnapshotIntent(tx, provider, organizationId, s.providerSubscriptionId);
    // Seats can drop below the people using them, for example if a plan change lands after it was
    // given up on. Nobody is removed, so tell the operator.
    if (
      s.status !== "canceled" &&
      row !== null &&
      row.providerSubscriptionId === s.providerSubscriptionId &&
      isPlanKey(row.plan) &&
      seatCount(s.plan, s.extraSeats) < seatCount(row.plan, row.extraSeats)
    ) {
      const used = await countSeatsInUse(tx, organizationId);
      if (used.members + used.pending > seatCount(s.plan, s.extraSeats)) {
        return {
          outcome: "applied",
          alert: { condition: "subscription.seats_exceeded", subjectId: organizationId, details: { organizationId } },
        };
      }
    }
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
