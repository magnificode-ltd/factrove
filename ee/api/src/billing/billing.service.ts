// The only writer of the subscription row from provider events. One transaction
// per webhook: record billing_event, apply or skip the snapshot, mark processed.
// Alerts carry ids and counts only, never payload contents.

import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingAlerts, type AlertDetails } from "./alerts.js";
import { attributeSnapshot, bindSnapshotIntent, type SnapshotIntentBinding } from "./checkout-intents.js";
import { CLOCK, type Clock } from "./clock.js";
import { lockOrganization } from "./purge-port.js";
import { isPlanKey, seatCount } from "./plans.js";
import { BILLING_PROVIDER, type BillingProvider, type SubscriptionSnapshot, type WebhookResult } from "./provider/billing-provider.js";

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

class AttributionRetryError extends Error {
  constructor() {
    super("Checkout transaction is paid but its subscription is not linked yet.");
    this.name = "AttributionRetryError";
  }
}

const UNMAPPED_REASONS = ["no_organization", "unknown_items", "invalid"] as const;
const PENDING_EVENT_BATCH_SIZE = 50;
const ACTIVE_STATUSES: readonly string[] = ["active", "trialing", "past_due"];
const LIVE_STATUSES: readonly string[] = [...ACTIVE_STATUSES, "paused"];

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "P2002";
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger("BillingService");
  private processingPendingEvents = false;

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
    if (event === null || event.processedAt !== null) {
      return "duplicate";
    }
    if (this.provider === null) {
      throw new Error("Billing provider is not configured.");
    }
    const result = await this.provider.parseStoredEvent(event.payload);
    const verifiedPaidEnd =
      result.kind === "ignored"
        ? null
        : await this.verifyCanceledPaidThrough(
            result.snapshot,
            deadlineMs ?? Date.now() + 3000,
          );
    const settled = await this.prisma.$transaction((tx) =>
      this.settleResultIn(tx, provider, eventId, result, verifiedPaidEnd, deadlineMs),
    );
    return await this.settleAndAlert(settled);
  }

  async processPendingEvents(deadlineMs?: number): Promise<void> {
    if (this.provider === null || this.processingPendingEvents) {
      return;
    }
    this.processingPendingEvents = true;
    try {
      const events = await this.prisma.billingEvent.findMany({
        where: { processedAt: null },
        orderBy: { receivedAt: "asc" },
        take: PENDING_EVENT_BATCH_SIZE,
      });
      for (const event of events) {
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
          break;
        }
        try {
          await this.processStoredEvent(event.provider, event.providerEventId, deadlineMs);
        } catch {
          this.logger.warn(
            "Pending billing event failed for " + event.provider + "/" + event.providerEventId,
          );
        }
      }
    } finally {
      this.processingPendingEvents = false;
    }
  }

  private async settleResultIn(
    tx: Prisma.TransactionClient,
    provider: string,
    eventId: string,
    result: WebhookResult,
    verifiedPaidEnd: Date | null,
    deadlineMs?: number,
  ): Promise<TransactionResult> {
    if (result.kind === "ignored") {
      await this.markProcessed(tx, provider, eventId);
      const reason = result.reason ?? "invalid";
      const alert =
        result.type.startsWith("subscription.") &&
        (UNMAPPED_REASONS as readonly string[]).includes(reason)
          ? { condition: "webhook.unmapped", subjectId: eventId, details: {} }
          : undefined;
      return { outcome: ("ignored_" + reason) as ApplyOutcome, alert };
    }
    const settled = await this.applySnapshotIn(
      tx,
      provider,
      result.snapshot,
      false,
      false,
      verifiedPaidEnd,
      deadlineMs,
    );
    if (
      settled.outcome === "applied" ||
      settled.outcome === "stale" ||
      settled.outcome === "ignored_no_organization"
    ) {
      await this.markProcessed(tx, provider, eventId);
    }
    if (settled.outcome === "ignored_no_organization" && settled.alert === undefined) {
      settled.alert = { condition: "webhook.unmapped", subjectId: eventId, details: {} };
    }
    return settled;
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
  ): Promise<TransactionResult> {
    let organizationId: string;
    let binding: SnapshotIntentBinding | undefined;
    if (s.organizationId === null) {
      const attribution = await attributeSnapshot(tx, provider, s, this.provider, deadlineMs);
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
    return { outcome: "applied" };
  }

  private async markProcessed(tx: Prisma.TransactionClient, provider: string, providerEventId: string): Promise<void> {
    await tx.billingEvent.update({
      where: { provider_providerEventId: { provider, providerEventId } },
      data: { processedAt: this.clock.now() },
    });
  }
}
