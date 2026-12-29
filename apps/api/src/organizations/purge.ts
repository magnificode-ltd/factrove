import { Prisma } from "@prisma/client";

// One transaction-scoped lock serializes lifecycle work and every path that
// claims or purges organization content. Take it first in the destructive
// transaction and hold it through the final eligibility recheck and commit, so
// a concurrent purge or lifecycle step cannot enter while that transaction is
// deciding whether to commit.
export const LIFECYCLE_LOCK_KEY = 4_217_001;

export async function lockOrganizationPurge(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY}::bigint)`;
}

export type PurgeOrganizationContentDeps = {
  claimOrganizationArtifacts(organizationId: string): Promise<string[]>;
  completeDeletion(id: string): Promise<"deleted" | "failed" | "missing" | "conflict">;
};

export type PurgeOrganizationContentResult = {
  deletedArtifactIds: string[];
  keptArtifactIds: string[];
};

// Claims every artifact row in the organization in one statement (a final
// deletion claim: the row becomes private, share data is cleared, and the row
// cannot be moved or replaced), then deletes each claimed row's object and then
// the row. A failed or aborted storage delete keeps the claimed row so a later
// call resumes it. Calling again claims nothing new but resumes the remaining
// claimed rows. Artifacts that already left the organization are untouched. The
// artifact row stores only the current object key, so an earlier object left
// behind by a failed replace is not removed here.
export async function purgeOrganizationContent(
  deps: PurgeOrganizationContentDeps,
  organizationId: string,
): Promise<PurgeOrganizationContentResult> {
  const deletedArtifactIds: string[] = [];
  const keptArtifactIds: string[] = [];
  const claimedIds = await deps.claimOrganizationArtifacts(organizationId);
  for (const id of claimedIds) {
    try {
      const outcome = await deps.completeDeletion(id);
      if (outcome === "deleted") {
        deletedArtifactIds.push(id);
      } else {
        keptArtifactIds.push(id);
      }
    } catch {
      // A failed object delete keeps the claimed row so a later call can retry it.
      keptArtifactIds.push(id);
    }
  }
  return { deletedArtifactIds, keptArtifactIds };
}
