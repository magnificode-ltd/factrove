// Operator-only recovery tool. Supply only Paddle IDs independently verified in the Paddle
// dashboard and against the organization's billing records. This is intentionally not an API.
import { PrismaClient } from "@prisma/client";
import { assertPaddleBackfillOwnership } from "./backfill-ownership.js";

const runtimeProcess = (globalThis as { process?: { argv?: string[] } }).process;

function option(name: string): string | undefined {
  const args = runtimeProcess?.argv ?? [];
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

const organizationId = option("--organization");
const providerCustomerId = option("--customer");
const providerSubscriptionId = option("--subscription");
const transactionIds = (option("--transactions") ?? "").split(",").filter(Boolean);
if (!organizationId || !providerCustomerId || !providerSubscriptionId || transactionIds.length === 0) {
  throw new Error("Usage in the API image: node /app/ee/api/dist/scripts/map-verified-billing-history.js --organization <org> --customer <ctm_...> --subscription <sub_...> --transactions <txn_...,txn_...>");
}
if (!/^ctm_[a-zA-Z0-9]+$/.test(providerCustomerId) || !/^sub_[a-zA-Z0-9]+$/.test(providerSubscriptionId) || transactionIds.some((id) => !/^txn_[a-zA-Z0-9]+$/.test(id))) {
  throw new Error("Paddle IDs have an invalid format.");
}

const prisma = new PrismaClient();
try {
  const count = await prisma.$transaction(async (tx) => {
    const current = await tx.subscription.findUnique({ where: { organizationId } });
    if (!current) throw new Error("Organization has no subscription row; verify and establish its current billing record first.");
    await assertPaddleBackfillOwnership(tx, { organizationId, providerCustomerId, providerSubscriptionId, transactionIds });
    const existingSubscriptionMapping = await tx.billingCheckoutIntent.findFirst({
      where: { provider: "paddle", organizationId, providerCustomerId, providerSubscriptionId },
      select: { id: true },
    });
    const rows = [
      ...(existingSubscriptionMapping ? [] : [{ organizationId, provider: "paddle", providerTransactionId: `legacy-subscription:${providerSubscriptionId}`, providerCustomerId, providerSubscriptionId, plan: current.plan, interval: current.interval, extraSeats: current.extraSeats, status: "ownership_verified" }]),
      ...transactionIds.map((providerTransactionId) => ({ organizationId, provider: "paddle", providerTransactionId, providerCustomerId, providerSubscriptionId: null, plan: current.plan, interval: current.interval, extraSeats: current.extraSeats, status: "ownership_verified" })),
    ];
    for (const row of rows) {
      await tx.billingCheckoutIntent.upsert({
        where: { provider_providerTransactionId: { provider: "paddle", providerTransactionId: row.providerTransactionId } },
        create: row,
        update: {},
      });
    }
    return rows.length;
  }, { isolationLevel: "Serializable" });
  console.log(`Recorded ${count} verified Paddle history mappings for organization ${organizationId}.`);
} finally {
  await prisma.$disconnect();
}
