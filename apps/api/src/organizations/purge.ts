export type PurgeOrganizationContentDeps = {
  claimOrganizationArtifacts(organizationId: string): Promise<string[]>;
  completeDeletion(id: string): Promise<"deleted" | "failed" | "missing" | "conflict">;
  deleteOrganizationProjects?: (organizationId: string) => Promise<number | void>;
  deleteProjects?: (organizationId: string) => Promise<number | void>;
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
// Projects in the organization are deleted after the artifact pass so their
// organization foreign key does not keep a later organization deletion. Deleting
// a project clears the project id on artifacts rather than deleting them.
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
  await (deps.deleteOrganizationProjects ?? deps.deleteProjects)?.(organizationId);
  return { deletedArtifactIds, keptArtifactIds };
}
