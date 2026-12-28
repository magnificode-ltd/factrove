import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { assertPaddleBackfillOwnership, recordVerifiedBillingHistory } from "../src/scripts/backfill-ownership.js";

const input = {
  organizationId: "org_target",
  providerCustomerId: "ctm_target",
  providerSubscriptionId: "sub_target",
  transactionIds: ["txn_target"],
};

function tx(
  intentRows: unknown[] = [],
  subscriptionRows: unknown[] = [],
  ownershipRows: unknown[] = [],
  historyRows: unknown[] = [],
): Prisma.TransactionClient {
  return {
    billingCheckoutIntent: { findMany: vi.fn(async () => intentRows) },
    subscription: { findMany: vi.fn(async () => subscriptionRows) },
    billingCustomerOwnership: { findMany: vi.fn(async () => ownershipRows) },
    billingVerifiedHistory: { findMany: vi.fn(async () => historyRows) },
  } as unknown as Prisma.TransactionClient;
}

describe("verified billing history backfill ownership", () => {
  it("rejects an exact customer, subscription, or transaction already assigned to another organization", async () => {
    const foreignRows = [
      [{ organizationId: "org_other", providerCustomerId: "ctm_target", providerSubscriptionId: null, providerTransactionId: "txn_other" }],
      [{ organizationId: "org_other", providerCustomerId: "ctm_other", providerSubscriptionId: "sub_target", providerTransactionId: "txn_other" }],
      [{ organizationId: "org_other", providerCustomerId: "ctm_other", providerSubscriptionId: null, providerTransactionId: "txn_target" }],
    ];
    for (const rows of foreignRows) {
      await expect(assertPaddleBackfillOwnership(tx(rows), input)).rejects.toThrow(/conflicting Paddle/);
    }
    await expect(assertPaddleBackfillOwnership(tx([], [
      { organizationId: "org_other", providerCustomerId: "ctm_target", providerSubscriptionId: "sub_other" },
    ]), input)).rejects.toThrow(/conflicting Paddle/);
  });

  it("allows unrelated same-organization transactions without matching null subscription IDs", async () => {
    await expect(assertPaddleBackfillOwnership(tx([
      { organizationId: "org_target", providerCustomerId: "ctm_target", providerSubscriptionId: null, providerTransactionId: "txn_unrelated" },
    ]), input)).resolves.toBeUndefined();
  });

  it("reuses an existing completed purchase bound to the subscription", async () => {
    await expect(assertPaddleBackfillOwnership(tx([
      { organizationId: "org_target", providerCustomerId: "ctm_target", providerSubscriptionId: "sub_target", providerTransactionId: "txn_target" },
    ]), input)).resolves.toBeUndefined();
  });

  it("rejects conflicting ownership or verified-history rows assigned to another organization", async () => {
    await expect(assertPaddleBackfillOwnership(tx([], [], [
      { organizationId: "org_other", providerCustomerId: "ctm_target" },
    ]), input)).rejects.toThrow(/conflicting Paddle customer ownership/);
    const foreignHistoryRows = [
      [{ organizationId: "org_other", providerCustomerId: "ctm_target" }],
      [{ organizationId: "org_other", providerCustomerId: "ctm_other", providerSubscriptionId: "sub_target" }],
      [{ organizationId: "org_other", providerCustomerId: "ctm_other", providerTransactionId: "txn_target" }],
    ];
    for (const rows of foreignHistoryRows) {
      await expect(assertPaddleBackfillOwnership(tx([], [], [], rows), input))
        .rejects.toThrow(/conflicting Paddle verified history mapping/);
    }
  });

  it("allows same-organization verified history rows for the customer and subscription", async () => {
    await expect(assertPaddleBackfillOwnership(tx([], [], [
      { organizationId: "org_target", providerCustomerId: "ctm_target" },
    ], [
      { organizationId: "org_target", providerCustomerId: "ctm_target", providerSubscriptionId: "sub_target", providerTransactionId: "legacy-subscription:sub_target" },
      { organizationId: "org_target", providerCustomerId: "ctm_target", providerSubscriptionId: null, providerTransactionId: "txn_target" },
    ]), input)).resolves.toBeUndefined();
  });

  it("records durable ownership and verified history without touching purchase intents", async () => {
    const ownershipUpsert = vi.fn(async ({ create }: { create: Record<string, unknown> }) => create);
    const historyUpsert = vi.fn(async ({ create }: { create: Record<string, unknown> }) => create);
    const db = {
      billingCustomerOwnership: { upsert: ownershipUpsert },
      billingVerifiedHistory: { upsert: historyUpsert },
    } as unknown as Prisma.TransactionClient;

    await expect(recordVerifiedBillingHistory(db, input)).resolves.toBe(2);
    expect(ownershipUpsert).toHaveBeenCalledWith({
      where: {
        provider_providerCustomerId: {
          provider: "paddle",
          providerCustomerId: "ctm_target",
        },
      },
      create: {
        organizationId: "org_target",
        provider: "paddle",
        providerCustomerId: "ctm_target",
        source: "operator_review",
      },
      update: {},
    });
    expect(historyUpsert).toHaveBeenCalledTimes(2);
    expect(historyUpsert.mock.calls[0]?.[0]).toMatchObject({
      create: {
        organizationId: "org_target",
        provider: "paddle",
        providerTransactionId: "legacy-subscription:sub_target",
        providerCustomerId: "ctm_target",
        providerSubscriptionId: "sub_target",
      },
    });
    expect(historyUpsert.mock.calls[1]?.[0]).toMatchObject({
      create: {
        organizationId: "org_target",
        provider: "paddle",
        providerTransactionId: "txn_target",
        providerCustomerId: "ctm_target",
        providerSubscriptionId: null,
      },
    });
  });
});
