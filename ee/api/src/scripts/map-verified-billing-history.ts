// Operator-only recovery tool. Supply only Paddle IDs independently verified in the Paddle
// dashboard and against the organization's billing records. This is intentionally not an API.
import { PrismaClient } from "@prisma/client";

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
  throw new Error("Usage: pnpm exec tsx ee/api/src/scripts/map-verified-billing-history.ts --organization <org> --customer <ctm_...> --subscription <sub_...> --transactions <txn_...,txn_...>");
}
if (!/^ctm_[a-zA-Z0-9]+$/.test(providerCustomerId) || !/^sub_[a-zA-Z0-9]+$/.test(providerSubscriptionId) || transactionIds.some((id) => !/^txn_[a-zA-Z0-9]+$/.test(id))) {
  throw new Error("Paddle IDs have an invalid format.");
}

const prisma = new PrismaClient();
try {
  const current = await prisma.subscription.findUnique({ where: { organizationId } });
  if (!current) throw new Error("Organization has no subscription row; verify and establish its current billing record first.");
  const rows = [
    {
      organizationId,
      provider: "paddle",
      providerTransactionId: `legacy-subscription:${providerSubscriptionId}`,
      providerCustomerId,
      providerSubscriptionId,
      plan: current.plan,
      interval: current.interval,
      extraSeats: current.extraSeats,
      status: "completed",
    },
    ...transactionIds.map((providerTransactionId) => ({
      organizationId,
      provider: "paddle",
      providerTransactionId,
      providerCustomerId,
      providerSubscriptionId: null,
      plan: current.plan,
      interval: current.interval,
      extraSeats: current.extraSeats,
      status: "completed",
    })),
  ];
  for (const row of rows) {
    const existing = await prisma.billingCheckoutIntent.findFirst({
      where: { provider: row.provider, OR: [{ providerTransactionId: row.providerTransactionId }, { providerSubscriptionId: row.providerSubscriptionId }] },
    });
    if (existing && existing.organizationId !== organizationId) {
      throw new Error(`Refusing to reassign provider mapping ${row.providerTransactionId}; it belongs to another organization.`);
    }
    if (existing && existing.providerCustomerId !== providerCustomerId) {
      throw new Error(`Refusing conflicting customer mapping for ${row.providerTransactionId}.`);
    }
  }
  await prisma.$transaction(rows.map((row) => prisma.billingCheckoutIntent.upsert({
    where: { provider_providerTransactionId: { provider: row.provider, providerTransactionId: row.providerTransactionId } },
    create: row,
    update: {},
  })));
  console.log(`Recorded ${rows.length} verified Paddle history mappings for organization ${organizationId}.`);
} finally {
  await prisma.$disconnect();
}
