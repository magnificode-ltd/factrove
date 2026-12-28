import type { Prisma } from "@prisma/client";
import { OPERATOR_CUSTOMER_OWNERSHIP_SOURCE } from "../billing/customer-ownership.js";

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
): Promise<number> {
  await tx.billingCustomerOwnership.upsert({
    where: {
      provider_providerCustomerId: {
        provider: "paddle",
        providerCustomerId: input.providerCustomerId,
      },
    },
    create: {
      organizationId: input.organizationId,
      provider: "paddle",
      providerCustomerId: input.providerCustomerId,
      source: OPERATOR_CUSTOMER_OWNERSHIP_SOURCE,
    },
    update: {},
  });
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
  return rows.length;
}
