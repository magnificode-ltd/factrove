import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { assertPaddleBackfillOwnership } from "../src/scripts/backfill-ownership.js";

const input = {
  organizationId: "org_target",
  providerCustomerId: "ctm_target",
  providerSubscriptionId: "sub_target",
  transactionIds: ["txn_target"],
};

function tx(intentRows: unknown[] = [], subscriptionRows: unknown[] = []): Prisma.TransactionClient {
  return {
    billingCheckoutIntent: { findMany: vi.fn(async () => intentRows) },
    subscription: { findMany: vi.fn(async () => subscriptionRows) },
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
});
