import type { Prisma } from "@prisma/client";
import { recordOperatorCustomerOwnership } from "../billing/customer-ownership.js";

export async function assertPaddleBackfillOwnership(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    providerCustomerId: string;
    providerSubscriptionId: string;
    transactionIds: string[];
  },
): Promise<void> {
  const expectedTransactions = [`legacy-subscription:${input.providerSubscriptionId}`, ...input.transactionIds];
  const [intentRows, subscriptionRows, ownershipRows, historyRows] = await Promise.all([
    tx.billingCheckoutIntent.findMany({
      where: { provider: "paddle", OR: [
        { providerCustomerId: input.providerCustomerId },
        { providerSubscriptionId: input.providerSubscriptionId },
        { providerTransactionId: { in: expectedTransactions } },
      ] },
    }),
    tx.subscription.findMany({
      where: { provider: "paddle", OR: [
        { providerCustomerId: input.providerCustomerId },
        { providerSubscriptionId: input.providerSubscriptionId },
      ] },
    }),
    tx.billingCustomerOwnership.findMany({
      where: { provider: "paddle", providerCustomerId: input.providerCustomerId },
    }),
    tx.billingVerifiedHistory.findMany({
      where: { provider: "paddle", OR: [
        { providerCustomerId: input.providerCustomerId },
        { providerSubscriptionId: input.providerSubscriptionId },
        { providerTransactionId: { in: expectedTransactions } },
      ] },
    }),
  ]);
  if (intentRows.some((row) =>
    (row.providerCustomerId === input.providerCustomerId && row.organizationId !== input.organizationId) ||
    (row.providerSubscriptionId === input.providerSubscriptionId && (row.organizationId !== input.organizationId || row.providerCustomerId !== input.providerCustomerId)) ||
    (expectedTransactions.includes(row.providerTransactionId) && (row.organizationId !== input.organizationId || row.providerCustomerId !== input.providerCustomerId ||
      (row.providerTransactionId === `legacy-subscription:${input.providerSubscriptionId}` ? row.providerSubscriptionId !== input.providerSubscriptionId : row.providerSubscriptionId !== null && row.providerSubscriptionId !== input.providerSubscriptionId)))
  )) {
    throw new Error("Refusing conflicting Paddle customer, subscription, or transaction mapping.");
  }
  if (subscriptionRows.some((row) =>
    (row.providerCustomerId === input.providerCustomerId && row.organizationId !== input.organizationId) ||
    (row.providerSubscriptionId === input.providerSubscriptionId && (row.organizationId !== input.organizationId || row.providerCustomerId !== input.providerCustomerId))
  )) {
    throw new Error("Refusing conflicting Paddle customer or subscription ownership.");
  }
  if (ownershipRows.some((row) => row.organizationId !== input.organizationId)) {
    throw new Error("Refusing conflicting Paddle customer ownership.");
  }
  if (historyRows.some((row) =>
    (row.providerCustomerId === input.providerCustomerId && row.organizationId !== input.organizationId) ||
    (row.providerSubscriptionId === input.providerSubscriptionId && (row.organizationId !== input.organizationId || row.providerCustomerId !== input.providerCustomerId)) ||
    (expectedTransactions.includes(row.providerTransactionId) && (row.organizationId !== input.organizationId || row.providerCustomerId !== input.providerCustomerId ||
      (row.providerTransactionId === `legacy-subscription:${input.providerSubscriptionId}` ? row.providerSubscriptionId !== input.providerSubscriptionId : row.providerSubscriptionId !== null && row.providerSubscriptionId !== input.providerSubscriptionId)))
  )) {
    throw new Error("Refusing conflicting Paddle verified history mapping.");
  }
}

export async function recordVerifiedBillingHistory(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    providerCustomerId: string;
    providerSubscriptionId: string;
    transactionIds: string[];
  },
  options: {
    approveCustomerPortal?: boolean;
    reviewedFullCustomerHistory?: boolean;
  } = {},
): Promise<number> {
  if (options.approveCustomerPortal && options.reviewedFullCustomerHistory !== true) {
    throw new Error("Refusing to approve Paddle customer portal access without an explicit review of the customer's full Paddle history.");
  }
  const rows = [
    {
      providerTransactionId: `legacy-subscription:${input.providerSubscriptionId}`,
      providerCustomerId: input.providerCustomerId,
      providerSubscriptionId: input.providerSubscriptionId,
    },
    ...input.transactionIds.map((providerTransactionId) => ({
      providerTransactionId,
      providerCustomerId: input.providerCustomerId,
      providerSubscriptionId: null,
    })),
  ];
  for (const row of rows) {
    await tx.billingVerifiedHistory.upsert({
      where: {
        provider_providerTransactionId: {
          provider: "paddle",
          providerTransactionId: row.providerTransactionId,
        },
      },
      create: {
        organizationId: input.organizationId,
        provider: "paddle",
        ...row,
      },
      update: {},
    });
  }
  if (options.approveCustomerPortal) {
    await recordOperatorCustomerOwnership(tx, input.organizationId, "paddle", input.providerCustomerId);
  }
  return rows.length;
}
