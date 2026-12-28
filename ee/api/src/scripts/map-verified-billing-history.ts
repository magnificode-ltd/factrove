// Operator-only recovery tool. Supply only Paddle IDs independently verified in the Paddle
// dashboard and against the organization's billing records. This is intentionally not an API.
import { PrismaClient } from "@prisma/client";
import { assertPaddleBackfillOwnership, recordVerifiedBillingHistory } from "./backfill-ownership.js";

const runtimeArgs = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];

function option(name: string): string | undefined {
  const index = runtimeArgs.indexOf(name);
  return index < 0 ? undefined : runtimeArgs[index + 1];
}

const organizationId = option("--organization");
const providerCustomerId = option("--customer");
const providerSubscriptionId = option("--subscription");
const transactionIds = (option("--transactions") ?? "").split(",").filter(Boolean);
const approveCustomerPortal = runtimeArgs.includes("--approve-portal");
const reviewedFullCustomerHistory = runtimeArgs.includes("--full-history-reviewed");
if (!organizationId || !providerCustomerId || !providerSubscriptionId || transactionIds.length === 0) {
  throw new Error("Usage in the API image: node /app/ee/api/dist/scripts/map-verified-billing-history.js --organization <org> --customer <ctm_...> --subscription <sub_...> --transactions <txn_...,txn_...> [--approve-portal --full-history-reviewed]");
}
if (!/^ctm_[a-zA-Z0-9]+$/.test(providerCustomerId) || !/^sub_[a-zA-Z0-9]+$/.test(providerSubscriptionId) || transactionIds.some((id) => !/^txn_[a-zA-Z0-9]+$/.test(id))) {
  throw new Error("Paddle IDs have an invalid format.");
}
if (approveCustomerPortal && !reviewedFullCustomerHistory) {
  throw new Error("--approve-portal requires --full-history-reviewed after reviewing the customer's complete Paddle transaction history.");
}

const prisma = new PrismaClient();
try {
  const count = await prisma.$transaction(async (tx) => {
    const current = await tx.subscription.findUnique({ where: { organizationId } });
    if (!current) throw new Error("Organization has no subscription row; verify and establish its current billing record first.");
    await assertPaddleBackfillOwnership(tx, { organizationId, providerCustomerId, providerSubscriptionId, transactionIds });
    return recordVerifiedBillingHistory(tx, {
      organizationId,
      providerCustomerId,
      providerSubscriptionId,
      transactionIds,
    }, {
      approveCustomerPortal,
      reviewedFullCustomerHistory,
    });
  }, { isolationLevel: "Serializable" });
  console.log(`Recorded ${count} verified Paddle history mappings for organization ${organizationId}.`);
} finally {
  await prisma.$disconnect();
}
