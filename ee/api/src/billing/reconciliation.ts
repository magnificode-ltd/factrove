// Daily provider reconciliation: reads subscription rows, compares the provider's
// snapshot with the stored organization, and applies changes through BillingService.
// Alerts carry ids and counts only, never provider response bodies.

import { Inject, Injectable } from "@nestjs/common";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingAlerts } from "./alerts.js";
import { attributeSnapshot, type SnapshotAttribution } from "./checkout-intents.js";
import { BillingService } from "./billing.service.js";
import { CLOCK, type Clock } from "./clock.js";
import {
  BILLING_PROVIDER,
  type BillingProvider,
  type CheckoutTransaction,
  type SubscriptionSnapshot,
} from "./provider/billing-provider.js";

const UNPROCESSED_EVENT_AGE_MS = 60 * 60 * 1000;
const LIVE_STATUSES: readonly string[] = ["active", "trialing", "past_due", "paused"];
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
};

type ReconciliationResult = { checked: number; repaired: number; failed: number };

@Injectable()
export class BillingReconciliation {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(BillingAlerts) private readonly alerts: BillingAlerts,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async reconcileAll(): Promise<ReconciliationResult> {
    const result: ReconciliationResult = { checked: 0, repaired: 0, failed: 0 };
    if (this.provider === null) {
      return result;
    }
    const handledProviderSubscriptionIds = new Set<string>();
    const rows = await this.prisma.subscription.findMany({
      where: { provider: { not: "grant" }, providerSubscriptionId: { not: null } },
      select: { organizationId: true, providerSubscriptionId: true },
    });
    for (const row of rows) {
      result.checked += 1;
      const providerSubscriptionId = row.providerSubscriptionId;
      if (providerSubscriptionId === null) {
        continue;
      }
      handledProviderSubscriptionIds.add(providerSubscriptionId);
      let snapshot: SubscriptionSnapshot | null;
      try {
        snapshot = await this.provider.getSubscription(providerSubscriptionId);
      } catch {
        result.failed += 1;
        continue;
      }
      if (snapshot === null) {
        await this.alerts.send("reconcile.subscription_missing", row.organizationId, { organizationId: row.organizationId });
        result.failed += 1;
        continue;
      }
      let attribution: SnapshotAttribution;
      try {
        attribution = await this.resolveSnapshot(this.provider, snapshot);
      } catch {
        result.failed += 1;
        continue;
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
        const outcome = await this.billing.applySnapshot(this.provider.name, resolved);
        if (outcome === "applied") {
          result.repaired += 1;
        }
      } catch {
        result.failed += 1;
      }
    }
    if (this.provider.listSubscriptions !== undefined) {
      let snapshots: SubscriptionSnapshot[];
      try {
        snapshots = await this.provider.listSubscriptions();
      } catch {
        result.failed += 1;
        snapshots = [];
      }
      const grouped = new Map<string, SubscriptionSnapshot[]>();
      for (const snapshot of snapshots) {
        let attribution: SnapshotAttribution;
        try {
          attribution = await this.resolveSnapshot(this.provider, snapshot);
        } catch {
          result.failed += 1;
          continue;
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
          const row = await this.prisma.subscription.findUnique({
            where: { organizationId },
            select: { provider: true, status: true, providerSubscriptionId: true },
          });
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
          const refresh =
            row !== null &&
            row.provider === this.provider.name &&
            row.providerSubscriptionId === chosen.providerSubscriptionId &&
            !handledProviderSubscriptionIds.has(chosen.providerSubscriptionId);
          const grantReplacement = row !== null && row.provider === "grant" && chosenIsLive;
          const canceledReplacement =
            row !== null &&
            row.provider === this.provider.name &&
            row.status === "canceled" &&
            chosenIsLive &&
            row.providerSubscriptionId !== chosen.providerSubscriptionId;
          if (row !== null && !refresh && !grantReplacement && !canceledReplacement) {
            continue;
          }
          const outcome = await this.billing.applySnapshot(this.provider.name, chosen);
          if (outcome === "applied") {
            result.repaired += 1;
          }
        } catch {
          result.failed += 1;
        }
      }
    }
    if (result.failed > 0) {
      await this.alerts.send("reconcile.failed", "job", { count: result.failed });
    }
    return result;
  }

  async confirmForPurge(organizationId: string): Promise<boolean> {
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, providerSubscriptionId: true },
    });
    if (this.provider === null) {
      let intents: Array<{ id: string }>;
      try {
        intents = await this.prisma.billingCheckoutIntent.findMany({
          where: { organizationId },
          select: { id: true },
        });
      } catch {
        return false;
      }
      if (intents.length > 0) {
        return false;
      }
      return row === null || row.provider === "grant" || row.providerSubscriptionId === null;
    }
    let intents: PurgeIntent[];
    try {
      intents = await this.prisma.billingCheckoutIntent.findMany({
        where: { organizationId, provider: this.provider.name },
        select: {
          providerTransactionId: true,
          providerSubscriptionId: true,
          providerCustomerId: true,
        },
      });
    } catch {
      return false;
    }
    if (row === null || row.provider === "grant" || row.providerSubscriptionId === null) {
      return this.intentsHarmless(this.provider, intents, null);
    }
    if (!(await this.intentsHarmless(this.provider, intents, row.providerSubscriptionId))) {
      return false;
    }
    let snapshot: SubscriptionSnapshot | null;
    try {
      snapshot = await this.provider.getSubscription(row.providerSubscriptionId);
    } catch {
      return false;
    }
    if (snapshot === null) {
      return false;
    }
    let attribution: SnapshotAttribution;
    try {
      attribution = await this.resolveSnapshot(this.provider, snapshot);
    } catch {
      return false;
    }
    if (attribution.organizationId === null || attribution.organizationId !== organizationId) {
      return false;
    }
    try {
      const resolved = snapshot.organizationId === attribution.organizationId
        ? snapshot
        : { ...snapshot, organizationId: attribution.organizationId };
      await this.billing.applySnapshot(this.provider.name, resolved);
      return true;
    } catch {
      return false;
    }
  }

  private async intentsHarmless(
    provider: BillingProvider,
    intents: readonly PurgeIntent[],
    confirmedSubscriptionId: string | null,
  ): Promise<boolean> {
    if (intents.length === 0) {
      return true;
    }
    const attributedSubscriptionIds = new Set<string>();
    const attributedTransactionIds = new Set<string>();
    const customerIds = new Set<string>();
    for (const intent of intents) {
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
      let boundSnapshot: SubscriptionSnapshot | null = null;
      if (intent.providerSubscriptionId !== null && !matchesConfirmed) {
        try {
          boundSnapshot = await provider.getSubscription(intent.providerSubscriptionId);
        } catch {
          return false;
        }
        if (boundSnapshot === null || boundSnapshot.status !== "canceled") {
          return false;
        }
      }

      if (!matchesConfirmed) {
        let transaction: CheckoutTransaction | null;
        try {
          transaction = await provider.getCheckoutTransaction(intent.providerTransactionId);
        } catch {
          return false;
        }
        if (transaction === null) {
          return false;
        }

        if (transaction.providerSubscriptionId !== null) {
          if (
            intent.providerSubscriptionId !== null &&
            intent.providerSubscriptionId !== transaction.providerSubscriptionId
          ) {
            return false;
          }
          attributedSubscriptionIds.add(transaction.providerSubscriptionId);
          let transactionSnapshot: SubscriptionSnapshot | null;
          if (
            boundSnapshot !== null &&
            intent.providerSubscriptionId === transaction.providerSubscriptionId
          ) {
            transactionSnapshot = boundSnapshot;
          } else {
            try {
              transactionSnapshot = await provider.getSubscription(transaction.providerSubscriptionId);
            } catch {
              return false;
            }
          }
          if (transactionSnapshot === null || transactionSnapshot.status !== "canceled") {
            return false;
          }
        }

        if (transaction.status !== "canceled") {
          if (!ACTIVE_TRANSACTION_STATUSES.includes(transaction.status)) {
            return false;
          }
          if (transaction.providerSubscriptionId === null) {
            if (boundSnapshot === null || boundSnapshot.status !== "canceled") {
              return false;
            }
          }
        }
      }
    }

    const listCustomerSubscriptions =
      provider.listSubscriptionsByCustomer ?? provider.listCustomerSubscriptions;
    if (listCustomerSubscriptions !== undefined && customerIds.size > 0) {
      for (const customerId of customerIds) {
        let snapshots: SubscriptionSnapshot[];
        try {
          snapshots = await listCustomerSubscriptions.call(provider, customerId);
        } catch {
          return false;
        }
        if (!Array.isArray(snapshots)) {
          return false;
        }
        for (const snapshot of snapshots) {
          if (snapshot.status === "canceled") {
            continue;
          }
          const attributed =
            attributedSubscriptionIds.has(snapshot.providerSubscriptionId) ||
            (snapshot.originTransactionId != null &&
              attributedTransactionIds.has(snapshot.originTransactionId));
          if (attributed) {
            return false;
          }
        }
      }
    }
    return true;
  }

  private async resolveSnapshot(
    provider: BillingProvider,
    snapshot: SubscriptionSnapshot,
  ): Promise<SnapshotAttribution> {
    if (snapshot.organizationId !== null) {
      return { organizationId: snapshot.organizationId };
    }
    const attribution = await attributeSnapshot(this.prisma, provider.name, snapshot, provider);
    if (attribution.alert !== undefined) {
      await this.alerts.send(attribution.alert.condition, attribution.alert.subjectId, attribution.alert.details);
    }
    return attribution;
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
