// Gives every organization that exists now a free Team subscription row that ends on GRANT_ENDS_AT, and
// records when it ran in the grant run marker, in the same transaction. Run it once, just before the
// Cloud build is switched on. A rerun after the marker exists changes nothing.
//
//   node dist/scripts/grant-existing-orgs.js --dry-run   prints counts only
//   node dist/scripts/grant-existing-orgs.js             writes the rows and the marker
//
// Only counts are printed. DATABASE_URL comes from the environment.
import { PrismaClient } from "@prisma/client";

import { GRANT_ENDS_AT } from "../billing/grant.js";

export { GRANT_ENDS_AT };
export const GRANT_LOCK_KEY = 4_217_002;
const INCLUDED_SEATS = 10;

export type GrantCounts = { organizations: number; withoutSubscription: number; markerExists: boolean };
export type GrantResult = GrantCounts & { dryRun: boolean; granted: number; markerWritten: boolean };

type Db = Pick<PrismaClient, "$queryRaw">;

export async function countGrantTargets(db: Db): Promise<GrantCounts> {
  const [row] = await db.$queryRaw<GrantCounts[]>`
    SELECT
      (SELECT count(*)::int FROM organization) AS organizations,
      (SELECT count(*)::int FROM organization o
        WHERE NOT EXISTS (SELECT 1 FROM subscription s WHERE s.organization_id = o.id)) AS "withoutSubscription",
      EXISTS (SELECT 1 FROM billing_grant_run) AS "markerExists"`;
  return row ?? { organizations: 0, withoutSubscription: 0, markerExists: false };
}

export async function grantExistingOrganizations(prisma: PrismaClient, options: { dryRun: boolean }): Promise<GrantResult> {
  if (options.dryRun) {
    return { ...(await countGrantTargets(prisma)), dryRun: true, granted: 0, markerWritten: false };
  }
  return prisma.$transaction(
    async (tx) => {
      // One run at a time, so two runs cannot both write a marker.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GRANT_LOCK_KEY}::bigint)`;
      // The marker means the one-time grant already ran. A rerun must not grant newer organizations.
      const before = await countGrantTargets(tx);
      if (before.markerExists) {
        return { ...before, dryRun: false, granted: 0, markerWritten: false };
      }
      const granted = await tx.$executeRaw`
        INSERT INTO subscription (
          id, organization_id, plan, interval, status, extra_seats,
          current_period_end, cancel_at_period_end,
          provider, provider_updated_at, created_at, updated_at)
        SELECT gen_random_uuid()::text, o.id, 'team',
          'year'::billing_interval, 'active'::subscription_status,
          greatest(0, (SELECT count(*)::int FROM member m WHERE m."organizationId" = o.id) - ${INCLUDED_SEATS}),
          ${GRANT_ENDS_AT}, true,
          'grant', now(), now(), now()
        FROM organization o
        ON CONFLICT (organization_id) DO NOTHING`;
      // Only the first run writes the marker, so a rerun keeps the first run time.
      const marker = await tx.$executeRaw`
        INSERT INTO billing_grant_run (id, ran_at)
        SELECT gen_random_uuid()::text, now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_grant_run)`;
      const counts = await countGrantTargets(tx);
      return { ...counts, dryRun: false, granted, markerWritten: marker > 0 };
    },
    { maxWait: 10_000, timeout: 5 * 60 * 1000 },
  );
}

type ProcessLike = { argv?: string[]; exitCode?: number };

async function main(): Promise<void> {
  const proc = (globalThis as { process?: ProcessLike }).process;
  const prisma = new PrismaClient();
  try {
    const result = await grantExistingOrganizations(prisma, { dryRun: proc?.argv?.includes("--dry-run") === true });
    console.log(JSON.stringify(result));
  } finally {
    await prisma.$disconnect();
  }
}

const entry = (globalThis as { process?: ProcessLike }).process?.argv?.[1] ?? "";
if (entry.endsWith("grant-existing-orgs.js")) {
  main().catch(() => {
    console.error("The grant run failed. No counts are available.");
    const proc = (globalThis as { process?: ProcessLike }).process;
    if (proc) proc.exitCode = 1;
  });
}
