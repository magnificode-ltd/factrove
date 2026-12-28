// Operator-only recovery tool. Supply only Paddle IDs independently verified in the Paddle
// dashboard and against the organization's billing records. This is intentionally not an API.
import { PrismaClient } from "@prisma/client";
import {
  assertPaddleBackfillOwnership,
  recoverCheckoutAttempt,
  recordVerifiedBillingHistory,
} from "./backfill-ownership.js";

const runtimeArgs = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];

function option(name: string): string | undefined {
  const index = runtimeArgs.indexOf(name);
  return index < 0 ? undefined : runtimeArgs[index + 1];
}

const organizationId = option("--organization");
const providerCustomerId = option("--customer");
const providerSubscriptionId = option("--subscription");
const transactionIds = (option("--transactions") ?? "").split(",").filter(Boolean);
const attemptId = option("--attempt");
const attachVerifiedCustomer = runtimeArgs.includes("--attach-verified-customer");
const adoptLegacyDraft = runtimeArgs.includes("--adopt-legacy-draft");
const confirmNoTransactionSent = runtimeArgs.includes("--confirm-no-transaction-sent");
const approveCustomerPortal = runtimeArgs.includes("--approve-portal");
const reviewedFullCustomerHistory = runtimeArgs.includes("--full-history-reviewed");
const recoveringAttempt = attemptId !== undefined || attachVerifiedCustomer || adoptLegacyDraft || confirmNoTransactionSent;
const verifiedCustomerRecovery = attachVerifiedCustomer || adoptLegacyDraft;
if (recoveringAttempt) {
  if (!organizationId || !attemptId || (!verifiedCustomerRecovery && !confirmNoTransactionSent)) {
    throw new Error("Usage for checkout recovery: node /app/ee/api/dist/scripts/map-verified-billing-history.js --organization <org> --attempt <intent-id> [--attach-verified-customer --customer <ctm_...> | --adopt-legacy-draft --customer <ctm_...>] [--confirm-no-transaction-sent]");
  }
  if (verifiedCustomerRecovery && !providerCustomerId) {
    throw new Error("Verified customer recovery requires --customer <ctm_...>.");
  }
  if (adoptLegacyDraft && confirmNoTransactionSent) {
    throw new Error("--adopt-legacy-draft cannot be combined with --confirm-no-transaction-sent.");
  }
  if (approveCustomerPortal || reviewedFullCustomerHistory || providerSubscriptionId || transactionIds.length > 0) {
    throw new Error("Checkout recovery cannot be combined with history mapping or portal approval options.");
  }
} else if (!organizationId || !providerCustomerId || !providerSubscriptionId || transactionIds.length === 0) {
  throw new Error("Usage in the API image: node /app/ee/api/dist/scripts/map-verified-billing-history.js --organization <org> --customer <ctm_...> --subscription <sub_...> --transactions <txn_...,txn_...> [--approve-portal --full-history-reviewed]");
}
if (
  (providerCustomerId !== undefined && !/^ctm_[a-zA-Z0-9]+$/.test(providerCustomerId)) ||
  (providerSubscriptionId !== undefined && !/^sub_[a-zA-Z0-9]+$/.test(providerSubscriptionId)) ||
  transactionIds.some((id) => !/^txn_[a-zA-Z0-9]+$/.test(id))
) {
  throw new Error("Paddle IDs have an invalid format.");
}
if (approveCustomerPortal && !reviewedFullCustomerHistory) {
  throw new Error("--approve-portal requires --full-history-reviewed after reviewing the customer's complete Paddle transaction history.");
}

const prisma = new PrismaClient();
try {
  if (recoveringAttempt) {
    const result = await prisma.$transaction((tx) => recoverCheckoutAttempt(tx, {
      organizationId: organizationId!,
      attemptId: attemptId!,
      providerCustomerId,
      attachVerifiedCustomer,
      adoptLegacyDraft,
      confirmNoTransactionSent,
    }), { isolationLevel: "Serializable" });
    console.log(`Recovered checkout attempt ${attemptId} for organization ${organizationId}: ${result}.`);
  } else {
    const count = await prisma.$transaction(async (tx) => {
      const current = await tx.subscription.findUnique({ where: { organizationId } });
      if (!current) throw new Error("Organization has no subscription row; verify and establish its current billing record first.");
      await assertPaddleBackfillOwnership(tx, { organizationId: organizationId!, providerCustomerId: providerCustomerId!, providerSubscriptionId: providerSubscriptionId!, transactionIds });
      return recordVerifiedBillingHistory(tx, {
        organizationId: organizationId!,
        providerCustomerId: providerCustomerId!,
        providerSubscriptionId: providerSubscriptionId!,
        transactionIds,
      }, {
        approveCustomerPortal,
        reviewedFullCustomerHistory,
      });
    }, { isolationLevel: "Serializable" });
    console.log(`Recorded ${count} verified Paddle history mappings for organization ${organizationId}.`);
  }
} finally {
  await prisma.$disconnect();
}
