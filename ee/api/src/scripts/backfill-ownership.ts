import type { Prisma } from "@prisma/client";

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
  const [intentRows, subscriptionRows] = await Promise.all([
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
}
