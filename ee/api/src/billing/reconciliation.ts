// Daily provider reconciliation: reads subscription rows, compares the provider's
// snapshot with the stored organization, and applies changes through BillingService.
// Alerts carry ids and counts only, never provider response bodies.

import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingAlerts } from "./alerts.js";
import {
  attributeSnapshot,
  bindSnapshotIntent,
  isHeldCheckoutIntent,
  CHECKOUT_INTENT_MISMATCH_CONDITION,
  checkoutSubscriptionLifecycle,
  commitCreatingAttemptResolution,
  isCheckoutAttemptTransactionId,
  isHistoricalSubscriptionWitnessTransactionId,
  resolveCreatingAttempt,
  touchCreatingAttempt,
  type SnapshotAttribution,
} from "./checkout-intents.js";
import {
  BillingService,
  type PendingChangeBinding,
  isKnownUnsentMarker,
  PENDING_CHANGE_SETTLE_MS,
} from "./billing.service.js";
import { CLOCK, type Clock } from "./clock.js";
import { lockOrganization } from "./purge-port.js";
import { addDays, canceledAccessEnd } from "./plan-entitlements.js";
import { DELETE_AFTER_DAYS } from "./plans.js";
import {
  BILLING_PROVIDER,
  type BillingProvider,
  type CheckoutTransaction,
  type SubscriptionSnapshot,
  type SubscriptionLifecycle,
} from "./provider/billing-provider.js";

const UNPROCESSED_EVENT_AGE_MS = 60 * 60 * 1000;
export const RECONCILIATION_TRACKED_ROW_BATCH_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
export const CHECKOUT_EXPIRY_MS = DAY_MS;
const OPEN_INTENT_BATCH_LIMIT = 50;
const LIVE_STATUSES: readonly string[] = ["active", "trialing", "past_due", "paused"];
const LIVE_ACCESS_STATUSES: readonly string[] = ["active", "trialing", "past_due"];
const UNPAID_TRANSACTION_STATUSES: readonly string[] = ["draft", "ready"];
const ACTIVE_TRANSACTION_STATUSES: readonly string[] = [
  "draft",
  "ready",
  "billed",
  "paid",
  "completed",
  "past_due",
];

type PurgeIntent = {
  providerTransactionId: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  status: string;
};

type PurgeSubscriptionRow = {
  provider: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  status: string;
  currentPeriodEnd: Date | null;
  verifiedPaidThrough: Date | null;
  providerUpdatedAt: Date;
  deletesAt: Date | null;
};

type ReconciliationResult = {
  checked: number;
  repaired: number;
  failed: number;
  truncated: boolean;
};

type ReconciliationOptions = { deadline?: number };

function pendingChangeBinding(
  row: {
    pendingOperationId?: string | null;
    pendingSeatLimitAt?: Date | null;
    pendingDispatchDeadlineAt?: Date | null;
    pendingDispatchMayHaveSent?: boolean | null;
  } | null,
): PendingChangeBinding | null {
  if (row === null || row.pendingSeatLimitAt == null) {
    return null;
  }
  return {
    pendingOperationId: row.pendingOperationId ?? null,
    pendingSeatLimitAt: row.pendingSeatLimitAt,
    pendingDispatchDeadlineAt: row.pendingDispatchDeadlineAt ?? null,
    pendingDispatchMayHaveSent: row.pendingDispatchMayHaveSent ?? false,
  };
}

export type PurgeConfirmation = { ok: boolean; fingerprint?: string };

async function verifyPaidThrough(
  provider: BillingProvider,
  providerSubscriptionId: string,
  deadline?: number,
): Promise<Date | null> {
  const getLastPaidPeriodEnd = provider.getLastPaidPeriodEnd;
  if (typeof getLastPaidPeriodEnd !== "function") {
    return null;
  }
  let verifiedEnd: Date | null;
  try {
    verifiedEnd = await getLastPaidPeriodEnd.call(
      provider,
      providerSubscriptionId,
      deadline === undefined ? undefined : { deadline },
    );
  } catch {
    return null;
  }
  if (!(verifiedEnd instanceof Date) || !Number.isFinite(verifiedEnd.getTime())) {
    return null;
  }
  return verifiedEnd;
}

function canceledPurgeDeferred(
  providerName: string,
  verifiedEnd: Date | null,
  snapshot: SubscriptionSnapshot | SubscriptionLifecycle,
  storedRow: PurgeSubscriptionRow | null,
  now: Date,
): boolean {
  if (snapshot.status !== "canceled") {
    return false;
  }
  if (verifiedEnd === null) {
    return true;
  }
  const storedMatches =
    storedRow !== null &&
    storedRow.provider === providerName &&
    storedRow.providerSubscriptionId === snapshot.providerSubscriptionId &&
    storedRow.status === snapshot.status;
  const cancellationAt =
    snapshot.occurredAt ??
    (storedMatches && storedRow !== null ? storedRow.providerUpdatedAt : null);
  if (cancellationAt === null) {
    return true;
  }
  // The same access end as resolveState, taking the newest cancellation time either side knows.
  let accessEndedAt = canceledAccessEnd(verifiedEnd, cancellationAt);
  if (storedRow !== null && storedMatches) {
    accessEndedAt = canceledAccessEnd(accessEndedAt, storedRow.providerUpdatedAt);
  }
  const graceEndsAt = addDays(accessEndedAt, DELETE_AFTER_DAYS);
  const storedDeletesAt =
    storedRow !== null && storedMatches && storedRow.deletesAt instanceof Date
      ? storedRow.deletesAt
      : null;
  const deletionAt =
    storedDeletesAt !== null &&
    Number.isFinite(storedDeletesAt.getTime()) &&
    storedDeletesAt.getTime() > graceEndsAt.getTime()
      ? storedDeletesAt
      : graceEndsAt;
  return now.getTime() < deletionAt.getTime();
}

// Everything a purge confirmation relied on: a checkout intent created or changed (including a
// creating attempt), or a subscription row changed, after confirmation produces a different
// fingerprint and fails the locked recheck.
export async function purgeStateFingerprint(
  db: Pick<Prisma.TransactionClient, "subscription" | "billingCheckoutIntent">,
  organizationId: string,
): Promise<string> {
  const subscription = await db.subscription.findUnique({
    where: { organizationId },
    select: {
      id: true,
      provider: true,
      providerSubscriptionId: true,
      status: true,
      providerUpdatedAt: true,
      verifiedPaidThrough: true,
    },
  });
  const intents = (await db.billingCheckoutIntent.findMany({
    where: { organizationId },
    select: {
      id: true,
      providerTransactionId: true,
      status: true,
      providerSubscriptionId: true,
      transactionDispatched: true,
      transactionSendRefused: true,
      sendDeadlineAt: true,
      updatedAt: true,
    },
  })).filter(
    (intent) => !isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId),
  );
  const subscriptionState = subscription === null
    ? null
    : {
        id: subscription.id,
        provider: subscription.provider,
        providerSubscriptionId: subscription.providerSubscriptionId,
        status: subscription.status,
        providerUpdatedAt: subscription.providerUpdatedAt.toISOString(),
        verifiedPaidThrough: subscription.verifiedPaidThrough?.toISOString() ?? null,
      };
  const intentStates = intents
    .map((intent) => ({
      id: intent.id,
      status: intent.status,
      providerSubscriptionId: intent.providerSubscriptionId,
      transactionDispatched: intent.transactionDispatched,
      transactionSendRefused: intent.transactionSendRefused,
      sendDeadlineAt: intent.sendDeadlineAt?.toISOString() ?? null,
      updatedAt: intent.updatedAt.toISOString(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return JSON.stringify({ subscription: subscriptionState, intents: intentStates });
}

@Injectable()
export class BillingReconciliation {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(BillingAlerts) private readonly alerts: BillingAlerts,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async reconcileAll(options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
    return this.runReconciliation(options, true, true);
  }

  async expireCheckouts(options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
    return this.runReconciliation(options, true, false);
  }

  async reconcileSubscriptions(options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
    return this.runReconciliation(options, false, true);
  }

  private async touchCheckoutIntent(result: ReconciliationResult, intentId: string, status: string): Promise<void> {
    try {
      await this.prisma.billingCheckoutIntent.updateMany({
        where: { id: intentId, status },
        data: { updatedAt: this.clock.now() },
      });
    } catch {
      result.failed += 1;
    }
  }

  private async closeExpiredIntent(result: ReconciliationResult, intentId: string): Promise<void> {
    try {
      await this.prisma.billingCheckoutIntent.update({
        where: { id: intentId },
        data: { status: "closed" },
      });
      result.repaired += 1;
    } catch {
      result.failed += 1;
      await this.touchCheckoutIntent(result, intentId, "open");
    }
  }

  private async runReconciliation(
    options: ReconciliationOptions,
    expireCheckouts: boolean,
    reconcileSubscriptions: boolean,
  ): Promise<ReconciliationResult> {
    const result: ReconciliationResult = {
      checked: 0,
      repaired: 0,
      failed: 0,
      truncated: false,
    };
    if (this.provider === null) {
      return result;
    }
    const deadlinePassed = () =>
      options.deadline !== undefined && Date.now() > options.deadline;
    const queueDeadlinePassed = (deadline: number | undefined) =>
      deadline !== undefined && Date.now() > deadline;
    const finish = async (): Promise<ReconciliationResult> => {
      if (result.failed > 0) {
        await this.alerts.send("reconcile.failed", "job", { count: result.failed });
      }
      return result;
    };
    const stop = async (): Promise<ReconciliationResult> => {
      result.truncated = true;
      return finish();
    };
    if (expireCheckouts) {
      const expiryCutoff = new Date(this.clock.now().getTime() - CHECKOUT_EXPIRY_MS);
      const expiryStartedAt = Date.now();
      const creatingDeadline =
        options.deadline === undefined
          ? undefined
          : Math.min(
              options.deadline,
              expiryStartedAt + Math.floor((options.deadline - expiryStartedAt) / 2),
            );
      // A creating attempt can lose its transaction response. Reconcile it against the provider
      // before closing: adopt a matching transaction, close only confirmed absence, and leave an
      // unresolved attempt in place with a fresh updatedAt so later runs back off and retry.
      let staleCreatingIntents: Array<{
        id: string;
        organizationId: string;
        providerTransactionId: string;
        providerCustomerId: string | null;
        transactionDispatched: boolean;
        transactionSendRefused: boolean;
        sendDeadlineAt: Date | null;
        plan: string;
        interval: string;
        extraSeats: number;
        expectedItems: Prisma.JsonValue | null;
        createdAt: Date;
      }>;
      try {
        staleCreatingIntents = await this.prisma.billingCheckoutIntent.findMany({
          where: {
            provider: this.provider.name,
            status: "creating",
            createdAt: { lte: expiryCutoff },
          },
          select: {
            id: true,
            organizationId: true,
            providerTransactionId: true,
            providerCustomerId: true,
            transactionDispatched: true,
            transactionSendRefused: true,
            sendDeadlineAt: true,
            plan: true,
            interval: true,
            extraSeats: true,
            expectedItems: true,
            createdAt: true,
          },
          orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
          take: OPEN_INTENT_BATCH_LIMIT,
        });
      } catch {
        result.failed += 1;
        staleCreatingIntents = [];
      }
      for (const intent of staleCreatingIntents) {
        if (queueDeadlinePassed(creatingDeadline)) {
          result.truncated = true;
          break;
        }
        const attempt = {
          id: intent.id,
          organizationId: intent.organizationId,
          providerTransactionId: intent.providerTransactionId,
          providerCustomerId: intent.providerCustomerId ?? null,
          transactionDispatched: intent.transactionDispatched ?? false,
          transactionSendRefused: intent.transactionSendRefused ?? false,
          sendDeadlineAt: intent.sendDeadlineAt ?? null,
          plan: intent.plan,
          interval: intent.interval,
          extraSeats: intent.extraSeats,
          expectedItems: intent.expectedItems ?? null,
        };
        const resolution = await resolveCreatingAttempt(
          this.provider,
          attempt,
          creatingDeadline === undefined ? undefined : { deadline: creatingDeadline },
          this.clock.now().getTime(),
        );
        if (resolution.kind === "unresolved") {
          result.failed += 1;
          const touched = await touchCreatingAttempt(this.prisma, attempt, this.clock.now());
          if (touched === "failed") {
            result.failed += 1;
          }
          await this.alerts.send("checkout.creating_expired", intent.id, {
            organizationId: intent.organizationId,
          });
          if (queueDeadlinePassed(creatingDeadline)) {
            result.truncated = true;
            break;
          }
          continue;
        }
        if (queueDeadlinePassed(creatingDeadline)) {
          await touchCreatingAttempt(this.prisma, attempt, this.clock.now());
          result.truncated = true;
          break;
        }
        const committed = await commitCreatingAttemptResolution(this.prisma, attempt, resolution, this.provider);
        if (committed === "updated" || committed === "operator_review") {
          result.repaired += 1;
        } else if (committed === "failed") {
          result.failed += 1;
          await touchCreatingAttempt(this.prisma, attempt, this.clock.now());
        }
        if (committed === "operator_review") {
          await this.alerts.send(CHECKOUT_INTENT_MISMATCH_CONDITION, intent.id, {
            organizationId: intent.organizationId,
          });
        }
        await this.alerts.send("checkout.creating_expired", intent.id, {
          organizationId: intent.organizationId,
        });
        if (queueDeadlinePassed(creatingDeadline)) {
          result.truncated = true;
          break;
        }
      }
      if (deadlinePassed()) {
        return stop();
      }
      let openIntents: Array<{ id: string; providerTransactionId: string; createdAt: Date }>;
      try {
        openIntents = await this.prisma.billingCheckoutIntent.findMany({
          where: {
            provider: this.provider.name,
            status: "open",
            createdAt: { lte: expiryCutoff },
          },
          select: { id: true, providerTransactionId: true, createdAt: true },
          orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
          take: OPEN_INTENT_BATCH_LIMIT,
        });
      } catch {
        result.failed += 1;
        openIntents = [];
      }
      for (const intent of openIntents) {
        if (deadlinePassed()) {
          return stop();
        }
        let transaction: CheckoutTransaction | null;
        try {
          transaction = await this.provider.getCheckoutTransaction(
            intent.providerTransactionId,
            options.deadline === undefined ? undefined : { deadline: options.deadline },
          );
        } catch {
          result.failed += 1;
          await this.touchCheckoutIntent(result, intent.id, "open");
          if (deadlinePassed()) {
            return stop();
          }
          continue;
        }
        if (deadlinePassed()) {
          await this.touchCheckoutIntent(result, intent.id, "open");
          return stop();
        }
        if (transaction === null) {
          await this.closeExpiredIntent(result, intent.id);
          if (deadlinePassed()) {
            return stop();
          }
          continue;
        }
        // An abandoned checkout expires. It is canceled at the provider and read again,
        // and the intent closes below only if that read says canceled.
        if (
          UNPAID_TRANSACTION_STATUSES.includes(transaction.status) &&
          intent.createdAt instanceof Date &&
          this.clock.now().getTime() - intent.createdAt.getTime() >= CHECKOUT_EXPIRY_MS &&
          this.provider.cancelCheckoutTransaction !== undefined
        ) {
          const requestOptions = options.deadline === undefined ? undefined : { deadline: options.deadline };
          try {
            await this.provider.cancelCheckoutTransaction(intent.providerTransactionId, requestOptions);
          } catch {
            // The read below decides: the cancel can have applied, or the buyer can have just paid.
          }
          if (deadlinePassed()) {
            await this.touchCheckoutIntent(result, intent.id, "open");
            return stop();
          }
          try {
            transaction = await this.provider.getCheckoutTransaction(intent.providerTransactionId, requestOptions);
          } catch {
            result.failed += 1;
            await this.touchCheckoutIntent(result, intent.id, "open");
            if (deadlinePassed()) {
              return stop();
            }
            continue;
          }
          if (deadlinePassed()) {
            await this.touchCheckoutIntent(result, intent.id, "open");
            return stop();
          }
          if (transaction !== null && UNPAID_TRANSACTION_STATUSES.includes(transaction.status)) {
            result.failed += 1;
          }
        }
        if (transaction === null) {
          await this.closeExpiredIntent(result, intent.id);
          if (deadlinePassed()) {
            return stop();
          }
          continue;
        }
        if (transaction.status !== "canceled") {
          await this.touchCheckoutIntent(result, intent.id, "open");
          if (deadlinePassed()) {
            return stop();
          }
          continue;
        }
        await this.closeExpiredIntent(result, intent.id);
        if (deadlinePassed()) {
          return stop();
        }
      }
      if (deadlinePassed()) {
        return stop();
      }
    }
    if (!reconcileSubscriptions) {
      return finish();
    }
    const handledProviderSubscriptionIds = new Set<string>();
    const rows = await this.prisma.subscription.findMany({
      where: { provider: { not: "grant" }, providerSubscriptionId: { not: null } },
      select: {
        organizationId: true,
        providerCustomerId: true,
        providerSubscriptionId: true,
        pendingRecoveryTransactionId: true,
        pendingOperationId: true,
        pendingSeatLimitAt: true,
        pendingDispatchDeadlineAt: true,
        pendingDispatchMayHaveSent: true,
      },
      orderBy: { organizationId: "asc" },
    });
    const pendingReads = new Map<string, PendingChangeBinding | null>();
    for (const row of rows) {
      pendingReads.set(row.organizationId, pendingChangeBinding(row));
    }
    rows.sort((left, right) =>
      left.organizationId < right.organizationId ? -1 : left.organizationId > right.organizationId ? 1 : 0,
    );
    const day = Math.floor(this.clock.now().getTime() / DAY_MS);
    const startOffset =
      rows.length === 0
        ? 0
        : (((day * RECONCILIATION_TRACKED_ROW_BATCH_SIZE) % rows.length) + rows.length) % rows.length;
    const rotatedRows = [...rows.slice(startOffset), ...rows.slice(0, startOffset)];
    const trackedRows = rotatedRows.slice(0, RECONCILIATION_TRACKED_ROW_BATCH_SIZE);
    if (trackedRows.length < rows.length) {
      result.truncated = true;
    }
    for (const row of trackedRows) {
      if (deadlinePassed()) {
        return stop();
      }
      result.checked += 1;
      const providerSubscriptionId = row.providerSubscriptionId;
      if (providerSubscriptionId === null) {
        continue;
      }
      handledProviderSubscriptionIds.add(providerSubscriptionId);
      let snapshot: SubscriptionSnapshot | null;
      const readAt = this.clock.now();
      try {
        snapshot = await this.provider.getSubscription(
          providerSubscriptionId,
          options.deadline === undefined ? undefined : { deadline: options.deadline },
        );
      } catch {
        result.failed += 1;
        if (deadlinePassed()) {
          return stop();
        }
        continue;
      }
      if (deadlinePassed()) {
        return stop();
      }
      if (snapshot === null) {
        await this.alerts.send("reconcile.subscription_missing", row.organizationId, { organizationId: row.organizationId });
        result.failed += 1;
        continue;
      }
      if (deadlinePassed()) {
        return stop();
      }
      let attribution: SnapshotAttribution;
      try {
        attribution = await this.resolveSnapshot(this.provider, snapshot, options.deadline);
      } catch {
        result.failed += 1;
        if (deadlinePassed()) {
          return stop();
        }
        continue;
      }
      if (deadlinePassed()) {
        return stop();
      }
      if (attribution.organizationId === null) {
        continue;
      }
      if (attribution.organizationId !== row.organizationId) {
        await this.alerts.send("reconcile.organization_mismatch", row.organizationId, { organizationId: row.organizationId });
        continue;
      }
      try {
        const resolved = snapshot.organizationId === attribution.organizationId
          ? snapshot
          : { ...snapshot, organizationId: attribution.organizationId };
        if (deadlinePassed()) {
          return stop();
        }
        const settledRecoveryTransactionId = await this.settledRecoveryTransaction(row, options.deadline);
        if (deadlinePassed()) {
          return stop();
        }
        const outcome = await this.billing.applySnapshot(
          this.provider.name,
          resolved,
          false,
          readAt,
          options.deadline,
          pendingReads.get(row.organizationId) ?? null,
          undefined,
          settledRecoveryTransactionId,
        );
        if (outcome === "applied") {
          result.repaired += 1;
        }
        if (deadlinePassed()) {
          return stop();
        }
        await this.reviewPendingChange(row.organizationId, resolved, readAt);
        if (deadlinePassed()) {
          return stop();
        }
      } catch {
        result.failed += 1;
        if (deadlinePassed()) {
          return stop();
        }
      }
    }
    if (this.provider.listSubscriptions !== undefined) {
      if (deadlinePassed()) {
        return stop();
      }
      let snapshots: SubscriptionSnapshot[];
      try {
        snapshots = await this.provider.listSubscriptions(
          options.deadline === undefined ? undefined : { deadline: options.deadline },
        );
      } catch {
        result.failed += 1;
        snapshots = [];
      }
      if (deadlinePassed()) {
        return stop();
      }
      const grouped = new Map<string, SubscriptionSnapshot[]>();
      for (const snapshot of snapshots) {
        if (deadlinePassed()) {
          return stop();
        }
        let attribution: SnapshotAttribution;
        try {
          attribution = await this.resolveSnapshot(this.provider, snapshot, options.deadline);
        } catch {
          result.failed += 1;
          if (deadlinePassed()) {
            return stop();
          }
          continue;
        }
        if (deadlinePassed()) {
          return stop();
        }
        if (attribution.organizationId === null) {
          continue;
        }
        const resolved = snapshot.organizationId === attribution.organizationId
          ? snapshot
          : { ...snapshot, organizationId: attribution.organizationId };
        const existing = grouped.get(attribution.organizationId);
        if (existing === undefined) {
          grouped.set(attribution.organizationId, [resolved]);
        } else {
          existing.push(resolved);
        }
      }
      for (const [organizationId, organizationSnapshots] of grouped) {
        if (deadlinePassed()) {
          return stop();
        }
        const live = organizationSnapshots.filter((snapshot) => LIVE_STATUSES.includes(snapshot.status));
        if (live.length > 1) {
          await this.alerts.send("reconcile.ambiguous_subscriptions", organizationId, { organizationId });
          result.failed += 1;
          continue;
        }
        let chosen: SubscriptionSnapshot;
        if (live.length === 1) {
          chosen = live[0];
        } else {
          let latestCanceled: SubscriptionSnapshot | null = null;
          for (const snapshot of organizationSnapshots) {
            if (
              snapshot.status === "canceled" &&
              (latestCanceled === null || snapshot.occurredAt > latestCanceled.occurredAt)
            ) {
              latestCanceled = snapshot;
            }
          }
          if (latestCanceled === null) {
            continue;
          }
          chosen = latestCanceled;
        }
        try {
          if (deadlinePassed()) {
            return stop();
          }
          const row = await this.prisma.subscription.findUnique({
            where: { organizationId },
            select: { provider: true, status: true, providerSubscriptionId: true },
          });
          let pendingRead = pendingReads.get(organizationId) ?? null;
          if (row === null) {
            const organization = await this.prisma.organization.findUnique({
              where: { id: organizationId },
              select: { id: true },
            });
            if (organization === null) {
              continue;
            }
          }
          const chosenIsLive = LIVE_STATUSES.includes(chosen.status);
          const storedMatchesCandidate =
            row !== null &&
            row.provider === this.provider.name &&
            row.providerSubscriptionId === chosen.providerSubscriptionId;
          const refresh =
            storedMatchesCandidate &&
            !handledProviderSubscriptionIds.has(chosen.providerSubscriptionId);
          const grantReplacement = row !== null && row.provider === "grant" && chosenIsLive;
          const canceledReplacement =
            row !== null &&
            row.provider === this.provider.name &&
            row.status === "canceled" &&
            chosenIsLive &&
            !storedMatchesCandidate;
          if (row !== null && !refresh && !grantReplacement && !canceledReplacement) {
            continue;
          }
          const confirmCandidate = chosenIsLive && !storedMatchesCandidate;
          if (confirmCandidate) {
            if (deadlinePassed()) {
              return stop();
            }
            const pendingSubscription = await this.prisma.subscription.findUnique({
              where: { organizationId },
              select: {
                pendingOperationId: true,
                pendingSeatLimitAt: true,
                pendingDispatchDeadlineAt: true,
                pendingDispatchMayHaveSent: true,
              },
            });
            pendingRead = pendingChangeBinding(pendingSubscription);
            const confirmed = await this.confirmLiveCandidate(
              chosen.providerSubscriptionId,
              organizationId,
              options.deadline,
            );
            if (deadlinePassed()) {
              return stop();
            }
            if (confirmed === null) {
              continue;
            }
            chosen = confirmed;
          }
          if (deadlinePassed()) {
            return stop();
          }
          const outcome = await this.billing.applySnapshot(
            this.provider.name,
            chosen,
            confirmCandidate,
            null,
            options.deadline,
            pendingRead,
          );
          if (outcome === "applied") {
            result.repaired += 1;
          }
          if (deadlinePassed()) {
            return stop();
          }
        } catch {
          result.failed += 1;
          if (deadlinePassed()) {
            return stop();
          }
        }
      }
    }
    if (deadlinePassed()) {
      return stop();
    }
    return finish();
  }

  // What a fresh read left pending. An old change that recorded no dispatch is retired. One that
  // may have been sent stays held, and the operator is told once its dispatch deadline has passed.
  private async reviewPendingChange(
    organizationId: string,
    snapshot: SubscriptionSnapshot,
    readAt: Date,
  ): Promise<void> {
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: {
        pendingOperationId: true,
        pendingSeatLimit: true,
        pendingSeatLimitAt: true,
        pendingDispatchDeadlineAt: true,
        pendingSettledAt: true,
        pendingPlan: true,
        pendingInterval: true,
        pendingExtraSeats: true,
      },
    });
    if (
      row === null ||
      row.pendingSeatLimit === null ||
      row.pendingSeatLimitAt === null ||
      row.pendingSettledAt !== null
    ) {
      return;
    }
    const settleBy = row.pendingSeatLimitAt.getTime() + PENDING_CHANGE_SETTLE_MS;
    if (isKnownUnsentMarker(row)) {
      if (this.clock.now().getTime() >= settleBy) {
        await this.billing.retireUnsentPendingChange(organizationId, {
          pendingOperationId: row.pendingOperationId,
          pendingSeatLimitAt: row.pendingSeatLimitAt,
        });
      }
      return;
    }
    if (
      readAt.getTime() >= (row.pendingDispatchDeadlineAt?.getTime() ?? settleBy) &&
      snapshot.status !== "canceled" &&
      (snapshot.plan !== row.pendingPlan ||
        snapshot.interval !== row.pendingInterval ||
        snapshot.extraSeats !== row.pendingExtraSeats)
    ) {
      await this.alerts.send("plan_change.unresolved", organizationId, { organizationId });
    }
  }

  async confirmForPurge(organizationId: string, deadline?: number): Promise<boolean> {
    return (await this.confirmForPurgeWithFingerprint(organizationId, deadline)).ok;
  }

  async confirmForPurgeWithFingerprint(organizationId: string, deadline?: number): Promise<PurgeConfirmation> {
    let baseline: string;
    try {
      baseline = await purgeStateFingerprint(this.prisma, organizationId);
    } catch {
      return { ok: false };
    }
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: {
        provider: true,
        providerSubscriptionId: true,
        providerCustomerId: true,
        status: true,
        currentPeriodEnd: true,
        verifiedPaidThrough: true,
        providerUpdatedAt: true,
        deletesAt: true,
      },
    });
    if (this.provider === null) {
      let intents: Array<{ id: string; providerTransactionId: string }>;
      try {
        intents = await this.prisma.billingCheckoutIntent.findMany({
          where: { organizationId },
          select: { id: true, providerTransactionId: true },
        });
      } catch {
        return { ok: false };
      }
      if (intents.some(
        (intent) => !isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId),
      )) {
        return { ok: false };
      }
      if (!(row === null || row.provider === "grant" || row.providerSubscriptionId === null)) {
        return { ok: false };
      }
      if (row !== null && row.status === "canceled") {
        return { ok: false };
      }
      return this.confirmedFingerprint(organizationId, baseline);
    }
    let intents: PurgeIntent[];
    try {
      intents = await this.prisma.billingCheckoutIntent.findMany({
        where: { organizationId, provider: this.provider.name },
        select: {
          providerTransactionId: true,
          providerSubscriptionId: true,
          providerCustomerId: true,
          status: true,
        },
      });
    } catch {
      return { ok: false };
    }
    if (row === null || row.provider === "grant" || row.providerSubscriptionId === null) {
      if (row !== null && row.status === "canceled") {
        return { ok: false };
      }
      if (!(
        await this.intentsHarmless(this.provider, organizationId, intents, null, row, deadline)
      )) {
        return { ok: false };
      }
      return this.confirmedFingerprint(organizationId, baseline);
    }
    if (
      !(await this.intentsHarmless(
        this.provider,
        organizationId,
        intents,
        row.providerSubscriptionId,
        row,
        deadline,
      ))
    ) {
      return { ok: false };
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return { ok: false };
    }
    let snapshot: SubscriptionSnapshot | null;
    try {
      snapshot = await this.provider.getSubscription(
        row.providerSubscriptionId,
        deadline === undefined ? undefined : { deadline },
      );
    } catch {
      return { ok: false };
    }
    if (snapshot === null) {
      return { ok: false };
    }
    let attribution: SnapshotAttribution;
    try {
      attribution = await this.resolveSnapshot(this.provider, snapshot, deadline);
    } catch {
      return { ok: false };
    }
    if (attribution.organizationId === null || attribution.organizationId !== organizationId) {
      return { ok: false };
    }
    if (snapshot.status !== row.status) {
      return { ok: false };
    }
    const now = this.clock.now();
    let snapshotDeferred =
      LIVE_ACCESS_STATUSES.includes(snapshot.status) || snapshot.status === "paused";
    if (snapshot.status === "canceled") {
      const verifiedEnd = await verifyPaidThrough(this.provider, snapshot.providerSubscriptionId, deadline);
      if (verifiedEnd === null) {
        return { ok: false };
      }
      const kept = await this.persistVerifiedPaidThrough(
        organizationId,
        verifiedEnd,
        {
          provider: row.provider,
          providerSubscriptionId: row.providerSubscriptionId,
          providerUpdatedAt: row.providerUpdatedAt,
        },
      ).catch(() => null);
      if (kept === null) {
        return { ok: false };
      }
      snapshotDeferred = canceledPurgeDeferred(
        this.provider.name,
        kept,
        snapshot,
        row,
        now,
      );
    }
    if (snapshotDeferred) {
      return { ok: false };
    }
    return this.confirmedFingerprint(organizationId, baseline);
  }

  private async persistVerifiedPaidThrough(
    organizationId: string,
    verifiedPaidThrough: Date,
    expected: {
      provider: string;
      providerSubscriptionId: string;
      providerUpdatedAt: Date;
    },
  ): Promise<Date | null> {
    return await this.prisma.$transaction(async (tx) => {
      await lockOrganization(tx, organizationId);
      const row = await tx.subscription.findUnique({
        where: { organizationId },
        select: {
          provider: true,
          providerSubscriptionId: true,
          status: true,
          providerUpdatedAt: true,
          verifiedPaidThrough: true,
        },
      });
      if (
        row === null ||
        row.provider !== expected.provider ||
        row.providerSubscriptionId !== expected.providerSubscriptionId ||
        row.status !== "canceled" ||
        row.providerUpdatedAt.getTime() !== expected.providerUpdatedAt.getTime()
      ) {
        return null;
      }
      const storedVerifiedPaidThrough = row.verifiedPaidThrough ?? null;
      const kept =
        storedVerifiedPaidThrough === null ||
        verifiedPaidThrough.getTime() > storedVerifiedPaidThrough.getTime()
          ? verifiedPaidThrough
          : storedVerifiedPaidThrough;
      if (storedVerifiedPaidThrough === null || kept.getTime() !== storedVerifiedPaidThrough.getTime()) {
        const result = await tx.subscription.updateMany({
          where: {
            organizationId,
            provider: expected.provider,
            providerSubscriptionId: expected.providerSubscriptionId,
            status: "canceled",
            providerUpdatedAt: expected.providerUpdatedAt,
          },
          data: { verifiedPaidThrough: kept },
        });
        if (result.count !== 1) {
          return null;
        }
      }
      return kept;
    });
  }

  private async confirmedFingerprint(
    organizationId: string,
    baseline: string,
  ): Promise<PurgeConfirmation> {
    try {
      if ((await purgeStateFingerprint(this.prisma, organizationId)) !== baseline) {
        return { ok: false };
      }
      return { ok: true, fingerprint: baseline };
    } catch {
      return { ok: false };
    }
  }

  private async intentsHarmless(
    provider: BillingProvider,
    organizationId: string,
    intents: readonly PurgeIntent[],
    confirmedSubscriptionId: string | null,
    storedSubscriptionRow: PurgeSubscriptionRow | null,
    deadline?: number,
  ): Promise<boolean> {
    const attributedSubscriptionIds = new Set<string>();
    const attributedTransactionIds = new Set<string>();
    const customerIds = new Set<string>();
    const storedCustomerId = storedSubscriptionRow === null ? null : storedSubscriptionRow.providerCustomerId;
    if (storedCustomerId !== null) {
      customerIds.add(storedCustomerId);
    }
    for (const intent of intents) {
      if (isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId)) {
        continue;
      }
      if (intent.status === "creating") {
        return false;
      }
      if (isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
        if (intent.status !== "closed") {
          return false;
        }
        // A stale attempt is closed after expiry and reported; never send its placeholder id.
        if (intent.providerCustomerId !== null) {
          customerIds.add(intent.providerCustomerId);
        }
        continue;
      }
      attributedTransactionIds.add(intent.providerTransactionId);
      if (intent.providerSubscriptionId !== null) {
        attributedSubscriptionIds.add(intent.providerSubscriptionId);
      }
      if (intent.providerCustomerId !== null) {
        customerIds.add(intent.providerCustomerId);
      }

      const matchesConfirmed =
        confirmedSubscriptionId !== null &&
        intent.providerSubscriptionId === confirmedSubscriptionId;
      let boundLifecycle: SubscriptionLifecycle | null = null;
      if (intent.providerSubscriptionId !== null && !matchesConfirmed) {
        if (deadline !== undefined && Date.now() >= deadline) {
          return false;
        }
        boundLifecycle = await checkoutSubscriptionLifecycle(
          provider,
          intent.providerSubscriptionId,
          intent.providerCustomerId ?? storedCustomerId,
          deadline === undefined ? undefined : { deadline },
        );
        if (boundLifecycle === null || boundLifecycle.status !== "canceled") {
          return false;
        }
        const verifiedEnd = await verifyPaidThrough(provider, boundLifecycle.providerSubscriptionId, deadline);
        if (
          canceledPurgeDeferred(
            provider.name,
            verifiedEnd,
            boundLifecycle,
            storedSubscriptionRow,
            this.clock.now(),
          )
        ) {
          return false;
        }
      }

      if (!matchesConfirmed) {
        if (deadline !== undefined && Date.now() >= deadline) {
          return false;
        }
        let transaction: CheckoutTransaction | null;
        try {
          transaction = await provider.getCheckoutTransaction(
            intent.providerTransactionId,
            deadline === undefined ? undefined : { deadline },
          );
        } catch {
          return false;
        }
        if (transaction === null) {
          // A 404 proves nothing about a payment already seen. Only the linked subscription,
          // confirmed canceled above, releases it.
          if (
            (isHeldCheckoutIntent(intent.status) || intent.status === "completed") &&
            boundLifecycle === null
          ) {
            return false;
          }
          continue;
        }

        if (transaction.providerSubscriptionId !== null) {
          if (
            intent.providerSubscriptionId !== null &&
            intent.providerSubscriptionId !== transaction.providerSubscriptionId
          ) {
            return false;
          }
          attributedSubscriptionIds.add(transaction.providerSubscriptionId);
          let transactionLifecycle: SubscriptionLifecycle | null;
          if (
            boundLifecycle !== null &&
            intent.providerSubscriptionId === transaction.providerSubscriptionId
          ) {
            transactionLifecycle = boundLifecycle;
          } else {
            if (deadline !== undefined && Date.now() >= deadline) {
              return false;
            }
            transactionLifecycle = await checkoutSubscriptionLifecycle(
              provider,
              transaction.providerSubscriptionId,
              transaction.providerCustomerId ??
                intent.providerCustomerId ??
                storedCustomerId,
              deadline === undefined ? undefined : { deadline },
            );
          }
          if (transactionLifecycle === null || transactionLifecycle.status !== "canceled") {
            return false;
          }
          const verifiedEnd = await verifyPaidThrough(
            provider,
            transactionLifecycle.providerSubscriptionId,
            deadline,
          );
          if (
            canceledPurgeDeferred(
              provider.name,
              verifiedEnd,
              transactionLifecycle,
              storedSubscriptionRow,
              this.clock.now(),
            )
          ) {
            return false;
          }
        }

        if (transaction.status !== "canceled") {
          if (!ACTIVE_TRANSACTION_STATUSES.includes(transaction.status)) {
            return false;
          }
          if (transaction.providerSubscriptionId === null) {
            if (boundLifecycle === null || boundLifecycle.status !== "canceled") {
              return false;
            }
          }
        }
      }
    }

    if (provider.listCustomerSubscriptionStates !== undefined && customerIds.size > 0) {
      for (const customerId of customerIds) {
        let states: { providerSubscriptionId: string; status: string }[];
        try {
          states = await provider.listCustomerSubscriptionStates(
            customerId,
            deadline === undefined ? undefined : { deadline },
          );
        } catch {
          return false;
        }
        if (!Array.isArray(states)) {
          return false;
        }
        for (const state of states) {
          if (
            state === null ||
            typeof state !== "object" ||
            typeof state.providerSubscriptionId !== "string" ||
            state.providerSubscriptionId.length === 0 ||
            typeof state.status !== "string"
          ) {
            return false;
          }
          if (state.status === "canceled") {
            continue;
          }
          const trackedSubscription =
            confirmedSubscriptionId !== null &&
            state.providerSubscriptionId === confirmedSubscriptionId;
          if (trackedSubscription) {
            if (LIVE_ACCESS_STATUSES.includes(state.status) || state.status === "paused") {
              return false;
            }
          }
          if (attributedSubscriptionIds.has(state.providerSubscriptionId)) {
            return false;
          }

          let transactionIds: string[];
          try {
            transactionIds = await provider.listSubscriptionTransactionIds(
              state.providerSubscriptionId,
              deadline === undefined ? undefined : { deadline },
            );
          } catch {
            return false;
          }
          if (
            !Array.isArray(transactionIds) ||
            !transactionIds.every(
              (transactionId) => typeof transactionId === "string" && transactionId.length > 0,
            )
          ) {
            return false;
          }
          if (transactionIds.some((transactionId) => attributedTransactionIds.has(transactionId))) {
            return false;
          }

          let boundOrganizationId: string | null = null;
          try {
            const boundBySubscription = await this.prisma.billingCheckoutIntent.findUnique({
              where: {
                provider_providerSubscriptionId: {
                  provider: provider.name,
                  providerSubscriptionId: state.providerSubscriptionId,
                },
              },
              select: { organizationId: true },
            });
            if (boundBySubscription !== null) {
              boundOrganizationId = boundBySubscription.organizationId;
            } else {
              for (const transactionId of transactionIds) {
                const boundByTransaction = await this.prisma.billingCheckoutIntent.findUnique({
                  where: {
                    provider_providerTransactionId: {
                      provider: provider.name,
                      providerTransactionId: transactionId,
                    },
                  },
                  select: { organizationId: true },
                });
                if (boundByTransaction !== null) {
                  boundOrganizationId = boundByTransaction.organizationId;
                  break;
                }
              }
            }
          } catch {
            return false;
          }
          if (boundOrganizationId === null || boundOrganizationId === organizationId) {
            return false;
          }
        }
      }
    }
    return true;
  }

  private async confirmLiveCandidate(
    providerSubscriptionId: string,
    organizationId: string,
    deadline?: number,
  ): Promise<SubscriptionSnapshot | null> {
    const provider = this.provider;
    if (provider === null) {
      return null;
    }
    let confirmed: SubscriptionSnapshot | null;
    try {
      confirmed = await provider.getSubscription(
        providerSubscriptionId,
        deadline === undefined ? undefined : { deadline },
      );
    } catch {
      return null;
    }
    if (
      confirmed === null ||
      confirmed.providerSubscriptionId !== providerSubscriptionId ||
      !LIVE_STATUSES.includes(confirmed.status)
    ) {
      return null;
    }
    if (confirmed.organizationId !== null) {
      return confirmed.organizationId === organizationId ? confirmed : null;
    }
    let attribution: SnapshotAttribution;
    try {
      attribution = await attributeSnapshot(this.prisma, provider.name, confirmed, provider, deadline);
    } catch {
      return null;
    }
    let bound = true;
    try {
      bound = await this.prisma.$transaction(async (tx): Promise<boolean> => {
        if (attribution.organizationId !== organizationId) {
          return true;
        }
        await lockOrganization(tx, organizationId);
        if (
          attribution.binding !== undefined &&
          !(await bindSnapshotIntent(tx, attribution.binding))
        ) {
          return false;
        }
        return true;
      });
    } catch {
      return null;
    }
    if (attribution.alert !== undefined) {
      await this.alerts.send(
        attribution.alert.condition,
        attribution.alert.subjectId,
        attribution.alert.details,
      );
    }
    if (!bound || attribution.organizationId !== organizationId) {
      return null;
    }
    return { ...confirmed, organizationId };
  }

  private async resolveSnapshot(
    provider: BillingProvider,
    snapshot: SubscriptionSnapshot,
    deadline?: number,
  ): Promise<SnapshotAttribution> {
    if (snapshot.organizationId !== null) {
      return { organizationId: snapshot.organizationId };
    }
    const attribution = await attributeSnapshot(this.prisma, provider.name, snapshot, provider, deadline);
    let resolved: SnapshotAttribution = attribution;
    if (attribution.organizationId !== null) {
      resolved = await this.prisma.$transaction(async (tx): Promise<SnapshotAttribution> => {
        await lockOrganization(tx, attribution.organizationId!);
        if (
          attribution.binding !== undefined &&
          !(await bindSnapshotIntent(tx, attribution.binding))
        ) {
          return { organizationId: null };
        }
        return attribution;
      });
    }
    if (resolved.alert !== undefined) {
      await this.alerts.send(resolved.alert.condition, resolved.alert.subjectId, resolved.alert.details);
    }
    return resolved;
  }

  private async settledRecoveryTransaction(
    row: {
      providerSubscriptionId: string | null;
      providerCustomerId: string | null;
      pendingRecoveryTransactionId: string | null;
    },
    deadline?: number,
  ): Promise<string | null> {
    const marker = row.pendingRecoveryTransactionId ?? null;
    if (marker === null || row.providerSubscriptionId === null || this.provider === null) {
      return null;
    }
    let transaction;
    try {
      transaction = await this.provider.getTransactionDetails(
        marker,
        deadline === undefined ? undefined : { deadline },
      );
    } catch {
      return null;
    }
    if (
      transaction === null ||
      !["paid", "completed"].includes(transaction.status) ||
      transaction.providerSubscriptionId !== row.providerSubscriptionId ||
      !(transaction.providerCustomerId === null ||
        (row.providerCustomerId !== null && transaction.providerCustomerId === row.providerCustomerId))
    ) {
      return null;
    }
    return marker;
  }

  async checkUnprocessed(): Promise<number> {
    const cutoff = new Date(this.clock.now().getTime() - UNPROCESSED_EVENT_AGE_MS);
    const count = await this.prisma.billingEvent.count({
      where: { processedAt: null, receivedAt: { lt: cutoff } },
    });
    if (count > 0) {
      await this.alerts.send("billing.unprocessed_events", "job", { count });
    }
    return count;
  }
}
