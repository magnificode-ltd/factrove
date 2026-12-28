import type { Prisma } from "@prisma/client";
import {
  CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE,
  OPERATOR_CUSTOMER_OWNERSHIP_SOURCE,
  SERVER_CUSTOMER_OWNERSHIP_SOURCE,
  recordOperatorCustomerOwnership,
} from "../billing/customer-ownership.js";

export async function recoverCheckoutAttempt(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    attemptId: string;
    providerCustomerId?: string;
    attachVerifiedCustomer?: boolean;
    adoptLegacyDraft?: boolean;
    confirmNoTransactionSent?: boolean;
  },
): Promise<string> {
  const verifiedCustomerRecovery = input.attachVerifiedCustomer === true || input.adoptLegacyDraft === true;
  const closeConfirmedUnsent = input.confirmNoTransactionSent === true;
  if (!verifiedCustomerRecovery && !closeConfirmedUnsent) {
    throw new Error("Checkout recovery requires verified customer evidence or confirmation that no transaction was sent.");
  }
  if (verifiedCustomerRecovery && input.providerCustomerId === undefined) {
    throw new Error("Verified customer recovery requires --customer <ctm_...>.");
  }
  if (input.adoptLegacyDraft === true && closeConfirmedUnsent) {
    throw new Error("--adopt-legacy-draft cannot be combined with --confirm-no-transaction-sent.");
  }

  const attempt = await tx.billingCheckoutIntent.findFirst({
    where: { id: input.attemptId, organizationId: input.organizationId, provider: "paddle" },
    select: {
      id: true,
      status: true,
      providerCustomerId: true,
      transactionDispatched: true,
      transactionSendRefused: true,
    },
  });
  if (!attempt) throw new Error("Checkout attempt was not found in this organization.");
  if (attempt.status === "closed") throw new Error("Checkout attempt is already closed.");
  if (input.adoptLegacyDraft === true && attempt.status !== "open") {
    throw new Error("--adopt-legacy-draft requires an open legacy checkout draft.");
  }
  if (closeConfirmedUnsent && (attempt.transactionDispatched !== false || attempt.transactionSendRefused !== true)) {
    throw new Error("Checkout attempt is not recorded as definitively unsent; verify Paddle before recovery.");
  }

  if (verifiedCustomerRecovery) {
    const foreignClaims = await Promise.all([
      tx.billingCheckoutIntent.count({
        where: {
          provider: "paddle",
          providerCustomerId: input.providerCustomerId!,
          organizationId: { not: input.organizationId },
        },
      }),
      tx.subscription.count({
        where: {
          provider: "paddle",
          providerCustomerId: input.providerCustomerId!,
          organizationId: { not: input.organizationId },
        },
      }),
      tx.billingVerifiedHistory.count({
        where: {
          provider: "paddle",
          providerCustomerId: input.providerCustomerId!,
          organizationId: { not: input.organizationId },
        },
      }),
    ]);
    if (foreignClaims.some((count) => count > 0)) {
      throw new Error("Verified Paddle customer belongs to another organization.");
    }
    const ownership = await tx.billingCustomerOwnership.findUnique({
      where: {
        provider_providerCustomerId: {
          provider: "paddle",
          providerCustomerId: input.providerCustomerId!,
        },
      },
      select: { organizationId: true, providerCustomerId: true, source: true },
    });
    if (ownership && ownership.organizationId !== input.organizationId) {
      throw new Error("Verified Paddle customer belongs to another organization.");
    }
    if (!ownership) {
      await tx.billingCustomerOwnership.upsert({
        where: {
          provider_providerCustomerId: {
            provider: "paddle",
            providerCustomerId: input.providerCustomerId!,
          },
        },
        create: {
          organizationId: input.organizationId,
          provider: "paddle",
          providerCustomerId: input.providerCustomerId!,
          source: CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE,
        },
        update: {},
      });
    } else if (
      ownership.source !== OPERATOR_CUSTOMER_OWNERSHIP_SOURCE &&
      ownership.source !== SERVER_CUSTOMER_OWNERSHIP_SOURCE &&
      ownership.source !== CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE
    ) {
      await tx.billingCustomerOwnership.update({
        where: {
          provider_providerCustomerId: {
            provider: "paddle",
            providerCustomerId: input.providerCustomerId!,
          },
        },
        data: { source: CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE },
      });
    }
  }

  const updated = await tx.billingCheckoutIntent.updateMany({
    where: {
      id: attempt.id,
      organizationId: input.organizationId,
      provider: "paddle",
      status: attempt.status,
      providerCustomerId: attempt.providerCustomerId,
      transactionDispatched: attempt.transactionDispatched,
      transactionSendRefused: attempt.transactionSendRefused,
    },
    data: {
      ...(verifiedCustomerRecovery ? { providerCustomerId: input.providerCustomerId! } : {}),
      ...(closeConfirmedUnsent ? { status: "closed" } : {}),
    },
  });
  if (updated.count !== 1) throw new Error("Checkout attempt recovery could not be committed atomically.");
  return input.adoptLegacyDraft === true
    ? "adopted the legacy draft with verified customer evidence"
    : verifiedCustomerRecovery
      ? "attached verified customer evidence"
      : "closed the confirmed unsent attempt";
}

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
