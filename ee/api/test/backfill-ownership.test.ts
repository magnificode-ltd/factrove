import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { readFileSync } from "node:fs";
import {
  assertPaddleBackfillOwnership,
  recoverCheckoutAttempt,
  recordVerifiedBillingHistory,
} from "../src/scripts/backfill-ownership.js";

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

function recoveryTx(
  attempt: Record<string, unknown>,
  ownership: Record<string, unknown> | null = null,
  updateCount = 1,
  foreignClaims: { intent?: number; subscription?: number; history?: number } = {},
) {
  const ownershipUpsert = vi.fn(async () => undefined);
  const ownershipUpdate = vi.fn(async () => undefined);
  const intentUpdateMany = vi.fn(async () => ({ count: updateCount }));
  const intentCount = vi.fn(async () => foreignClaims.intent ?? 0);
  const subscriptionCount = vi.fn(async () => foreignClaims.subscription ?? 0);
  const historyCount = vi.fn(async () => foreignClaims.history ?? 0);
  const transaction = {
    billingCheckoutIntent: {
      findFirst: vi.fn(async () => attempt),
      count: intentCount,
      updateMany: intentUpdateMany,
    },
    subscription: { count: subscriptionCount },
    billingCustomerOwnership: {
      findUnique: vi.fn(async () => ownership),
      upsert: ownershipUpsert,
      update: ownershipUpdate,
    },
    billingVerifiedHistory: { count: historyCount },
  } as unknown as Prisma.TransactionClient;
  return {
    transaction,
    ownershipUpsert,
    ownershipUpdate,
    intentUpdateMany,
    intentCount,
    subscriptionCount,
    historyCount,
  };
}

describe("verified billing history backfill ownership", () => {
  const unresolvedAttempt = {
    id: "intent_unresolved",
    status: "customer_provisioning_unresolved",
    providerCustomerId: null,
    transactionDispatched: false,
    transactionSendRefused: true,
  };

  it("records checkout recovery evidence separately from portal approval", async () => {
    const {
      transaction,
      ownershipUpsert,
      intentUpdateMany,
      intentCount,
      subscriptionCount,
      historyCount,
    } = recoveryTx(unresolvedAttempt);

    await expect(recoverCheckoutAttempt(transaction, {
      organizationId: "org_target",
      attemptId: unresolvedAttempt.id,
      providerCustomerId: "ctm_target",
      attachVerifiedCustomer: true,
    })).resolves.toBe("attached verified customer evidence");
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
        source: "checkout_recovery",
      },
      update: {},
    });
    for (const count of [intentCount, subscriptionCount, historyCount]) {
      expect(count).toHaveBeenCalledWith({
        where: {
          provider: "paddle",
          providerCustomerId: "ctm_target",
          organizationId: { not: "org_target" },
        },
      });
    }
    expect(intentUpdateMany).toHaveBeenCalledWith({
      where: {
        id: unresolvedAttempt.id,
        organizationId: "org_target",
        provider: "paddle",
        status: unresolvedAttempt.status,
        providerCustomerId: unresolvedAttempt.providerCustomerId,
        transactionDispatched: unresolvedAttempt.transactionDispatched,
        transactionSendRefused: unresolvedAttempt.transactionSendRefused,
      },
      data: { providerCustomerId: "ctm_target" },
    });
  });

  it("adopts a legacy open draft with verified customer ownership", async () => {
    const attempt = {
      id: "intent_draft",
      status: "open",
      providerCustomerId: "ctm_target",
      transactionDispatched: true,
      transactionSendRefused: false,
    };
    const { transaction, ownershipUpsert, intentUpdateMany } = recoveryTx(attempt);

    await expect(recoverCheckoutAttempt(transaction, {
      organizationId: "org_target",
      attemptId: attempt.id,
      providerCustomerId: "ctm_target",
      adoptLegacyDraft: true,
    })).resolves.toBe("adopted the legacy draft with verified customer evidence");
    expect(ownershipUpsert).toHaveBeenCalledTimes(1);
    expect(intentUpdateMany).toHaveBeenCalledWith({
      where: {
        id: attempt.id,
        organizationId: "org_target",
        provider: "paddle",
        status: "open",
        providerCustomerId: "ctm_target",
        transactionDispatched: true,
        transactionSendRefused: false,
      },
      data: { providerCustomerId: "ctm_target" },
    });
  });

  it("closes an attempt only after confirming no transaction was sent", async () => {
    const { transaction, ownershipUpsert, intentUpdateMany } = recoveryTx(unresolvedAttempt);

    await expect(recoverCheckoutAttempt(transaction, {
      organizationId: "org_target",
      attemptId: unresolvedAttempt.id,
      confirmNoTransactionSent: true,
    })).resolves.toBe("closed the confirmed unsent attempt");
    expect(ownershipUpsert).not.toHaveBeenCalled();
    expect(intentUpdateMany).toHaveBeenCalledWith({
      where: {
        id: unresolvedAttempt.id,
        organizationId: "org_target",
        provider: "paddle",
        status: unresolvedAttempt.status,
        providerCustomerId: null,
        transactionDispatched: false,
        transactionSendRefused: true,
      },
      data: { status: "closed" },
    });
  });

  it("refuses to close an attempt whose send status is not definitively unsent", async () => {
    const dispatchedAttempt = { ...unresolvedAttempt, transactionDispatched: true, transactionSendRefused: false };
    const { transaction, intentUpdateMany } = recoveryTx(dispatchedAttempt);

    await expect(recoverCheckoutAttempt(transaction, {
      organizationId: "org_target",
      attemptId: dispatchedAttempt.id,
      confirmNoTransactionSent: true,
    })).rejects.toThrow(/definitively unsent/);
    expect(intentUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses verified customer evidence owned by another organization", async () => {
    const { transaction, ownershipUpsert, intentUpdateMany } = recoveryTx(unresolvedAttempt, {
      organizationId: "org_other",
      providerCustomerId: "ctm_target",
      source: "server_checkout",
    });

    await expect(recoverCheckoutAttempt(transaction, {
      organizationId: "org_target",
      attemptId: unresolvedAttempt.id,
      providerCustomerId: "ctm_target",
      attachVerifiedCustomer: true,
    })).rejects.toThrow(/another organization/);
    expect(ownershipUpsert).not.toHaveBeenCalled();
    expect(intentUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["subscription", { subscription: 1 }],
    ["checkout intent", { intent: 1 }],
    ["verified history", { history: 1 }],
  ])("refuses checkout recovery when another organization claims the customer through a %s", async (_label, foreignClaims) => {
    const {
      transaction,
      ownershipUpsert,
      intentUpdateMany,
      intentCount,
      subscriptionCount,
      historyCount,
    } = recoveryTx(unresolvedAttempt, null, 1, foreignClaims);

    await expect(recoverCheckoutAttempt(transaction, {
      organizationId: "org_target",
      attemptId: unresolvedAttempt.id,
      providerCustomerId: "ctm_target",
      attachVerifiedCustomer: true,
    })).rejects.toThrow(/another organization/);
    expect(ownershipUpsert).not.toHaveBeenCalled();
    expect(intentUpdateMany).not.toHaveBeenCalled();
    for (const count of [intentCount, subscriptionCount, historyCount]) {
      expect(count).toHaveBeenCalledWith({
        where: {
          provider: "paddle",
          providerCustomerId: "ctm_target",
          organizationId: { not: "org_target" },
        },
      });
    }
  });

  it("rejects legacy adoption when the draft is no longer open and rolls back failed atomic updates", async () => {
    const closedAttempt = { ...unresolvedAttempt, status: "closed" };
    await expect(recoverCheckoutAttempt(recoveryTx(closedAttempt).transaction, {
      organizationId: "org_target",
      attemptId: closedAttempt.id,
      providerCustomerId: "ctm_target",
      adoptLegacyDraft: true,
    })).rejects.toThrow(/already closed/);

    const nonOpenAttempt = { ...unresolvedAttempt, status: "creating" };
    await expect(recoverCheckoutAttempt(recoveryTx(nonOpenAttempt).transaction, {
      organizationId: "org_target",
      attemptId: nonOpenAttempt.id,
      providerCustomerId: "ctm_target",
      adoptLegacyDraft: true,
    })).rejects.toThrow(/open legacy checkout draft/);

    await expect(recoverCheckoutAttempt(recoveryTx(unresolvedAttempt, null, 0).transaction, {
      organizationId: "org_target",
      attemptId: unresolvedAttempt.id,
      providerCustomerId: "ctm_target",
      attachVerifiedCustomer: true,
    })).rejects.toThrow(/committed atomically/);
  });

  it("migrates legacy mappings atomically without granting customer portal access", () => {
    const migration = readFileSync(
      new URL(
        "../../../apps/api/prisma/migrations/20261228120000_add_customer_ownership/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(migration).not.toContain('INSERT INTO "billing_customer_ownership"');
    expect(migration).toContain("WITH copied_history AS (");
    expect(migration).toContain("ON CONFLICT DO NOTHING");
    expect(migration).toContain('FROM copied_history AS copied');
    expect(migration).toContain('intent."provider_customer_id" IS NOT NULL');
    expect(migration).toContain("WITH copied_subscription_witnesses AS (");
    expect(migration).toContain("LIKE 'legacy-subscription:%'");
    expect(migration).toContain("FROM copied_subscription_witnesses AS copied");
    expect(migration).toContain('WITH audited_legacy_invoice_transactions ("provider_transaction_id") AS (');
    expect(migration).toContain("VALUES ('txn_legacy_invoice')");
    expect(migration).toContain("copied_legacy_invoice_mappings AS (");
    expect(migration).toContain('intent."provider_subscription_id" IS NULL');
    expect(migration).toContain('intent."transaction_dispatched" = false');
    expect(migration).toContain('intent."expected_items" IS NULL');
    expect(migration).toContain("FROM copied_legacy_invoice_mappings AS copied");
    expect(migration).toContain("audited_legacy_invoice_transactions");
    expect(migration).toContain("JOIN audited_legacy_invoice_transactions AS audited");

    const dispatchMigration = readFileSync(
      new URL(
        "../../../apps/api/prisma/migrations/20261223130000_checkout_transaction_dispatch/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(dispatchMigration.trimEnd()).toBe(
      '-- AlterTable\nALTER TABLE "billing_checkout_intent" ADD COLUMN "transaction_dispatched" BOOLEAN NOT NULL DEFAULT false;',
    );
    const dispatchBackfillMigration = readFileSync(
      new URL(
        "../../../apps/api/prisma/migrations/20261223130001_checkout_transaction_dispatch_backfill/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    expect(dispatchBackfillMigration).toContain('UPDATE "billing_checkout_intent"');
    expect(dispatchBackfillMigration).toContain('"status" = \'completed\'');
    expect(dispatchBackfillMigration).toContain('"provider_subscription_id" IS NOT NULL');
    expect(dispatchBackfillMigration).toContain('"expected_items" IS NOT NULL');
  });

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

  it("records verified history without granting portal access by default", async () => {
    const ownershipUpdateMany = vi.fn(async () => ({ count: 0 }));
    const ownershipUpsert = vi.fn(async ({ create }: { create: Record<string, unknown> }) => create);
    const historyUpsert = vi.fn(async ({ create }: { create: Record<string, unknown> }) => create);
    const db = {
      billingCustomerOwnership: { upsert: ownershipUpsert, updateMany: ownershipUpdateMany },
      billingVerifiedHistory: { upsert: historyUpsert },
    } as unknown as Prisma.TransactionClient;

    await expect(recordVerifiedBillingHistory(db, input)).resolves.toBe(2);
    expect(ownershipUpdateMany).not.toHaveBeenCalled();
    expect(ownershipUpsert).not.toHaveBeenCalled();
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

  it("requires an explicit full-history review before granting portal access", async () => {
    const ownershipUpdateMany = vi.fn(async () => ({ count: 0 }));
    const ownershipUpsert = vi.fn(async ({ create }: { create: Record<string, unknown> }) => create);
    const historyUpsert = vi.fn(async ({ create }: { create: Record<string, unknown> }) => create);
    const db = {
      billingCustomerOwnership: { upsert: ownershipUpsert, updateMany: ownershipUpdateMany },
      billingVerifiedHistory: { upsert: historyUpsert },
    } as unknown as Prisma.TransactionClient;

    await expect(recordVerifiedBillingHistory(db, input, { approveCustomerPortal: true }))
      .rejects.toThrow(/full Paddle history/);
    expect(ownershipUpdateMany).not.toHaveBeenCalled();
    expect(ownershipUpsert).not.toHaveBeenCalled();
    expect(historyUpsert).not.toHaveBeenCalled();

    await expect(recordVerifiedBillingHistory(db, input, {
      approveCustomerPortal: true,
      reviewedFullCustomerHistory: true,
    })).resolves.toBe(2);
    expect(ownershipUpdateMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org_target",
        provider: "paddle",
        providerCustomerId: "ctm_target",
        source: "checkout_recovery",
      },
      data: { source: "operator_review" },
    });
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
  });

  it("promotes same-organization checkout recovery evidence after full-history approval", async () => {
    const ownershipUpdateMany = vi.fn(async () => ({ count: 1 }));
    const ownershipUpsert = vi.fn(async () => undefined);
    const historyUpsert = vi.fn(async () => undefined);
    const db = {
      billingCustomerOwnership: { upsert: ownershipUpsert, updateMany: ownershipUpdateMany },
      billingVerifiedHistory: { upsert: historyUpsert },
    } as unknown as Prisma.TransactionClient;

    await recordVerifiedBillingHistory(db, input, {
      approveCustomerPortal: true,
      reviewedFullCustomerHistory: true,
    });

    expect(ownershipUpdateMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org_target",
        provider: "paddle",
        providerCustomerId: "ctm_target",
        source: "checkout_recovery",
      },
      data: { source: "operator_review" },
    });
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
  });
});
