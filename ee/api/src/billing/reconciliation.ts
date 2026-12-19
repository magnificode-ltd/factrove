// Daily provider reconciliation: reads subscription rows, compares the provider's
// snapshot with the stored organization, and applies changes through BillingService.
// Alerts carry ids and counts only, never provider response bodies.

import { Inject, Injectable } from "@nestjs/common";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingAlerts } from "./alerts.js";
import { BillingService } from "./billing.service.js";
import { CLOCK, type Clock } from "./clock.js";
import { BILLING_PROVIDER, type BillingProvider, type SubscriptionSnapshot } from "./provider/billing-provider.js";

const UNPROCESSED_EVENT_AGE_MS = 60 * 60 * 1000;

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
      let snapshot: SubscriptionSnapshot | null;
      try {
        snapshot = await this.provider.getSubscription(providerSubscriptionId);
      } catch {
        result.failed += 1;
        continue;
      }
      if (snapshot === null) {
        // Covers a missing subscription and an unverifiable organization binding.
        await this.alerts.send("reconcile.subscription_missing", row.organizationId, { organizationId: row.organizationId });
        result.failed += 1;
        continue;
      }
      if (snapshot.organizationId !== row.organizationId) {
        await this.alerts.send("reconcile.organization_mismatch", row.organizationId, { organizationId: row.organizationId });
        continue;
      }
      try {
        const outcome = await this.billing.applySnapshot(this.provider.name, snapshot);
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
      for (const snapshot of snapshots) {
        try {
          const row = await this.prisma.subscription.findUnique({
            where: { organizationId: snapshot.organizationId },
            select: { organizationId: true },
          });
          if (row !== null) {
            continue;
          }
          const organization = await this.prisma.organization.findUnique({
            where: { id: snapshot.organizationId },
            select: { id: true },
          });
          if (organization === null) {
            continue;
          }
          const outcome = await this.billing.applySnapshot(this.provider.name, snapshot);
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
    if (row === null || row.provider === "grant") {
      return true;
    }
    if (row.providerSubscriptionId === null) {
      return true;
    }
    if (this.provider === null) {
      return false;
    }
    let snapshot: SubscriptionSnapshot | null;
    try {
      snapshot = await this.provider.getSubscription(row.providerSubscriptionId);
    } catch {
      return false;
    }
    if (snapshot === null || snapshot.organizationId !== organizationId) {
      return false;
    }
    try {
      await this.billing.applySnapshot(this.provider.name, snapshot);
      return true;
    } catch {
      return false;
    }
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
