import type { ArtifactRecord } from "../database/index.js";
import {
  deleteStoredArtifact,
  type DeleteStoredArtifactDeps,
} from "../services/delete-stored-artifact.js";

export type PurgeOrganizationContentDeps = DeleteStoredArtifactDeps & {
  listByOrganizationId(organizationId: string): Promise<ArtifactRecord[]>;
};

export type PurgeOrganizationContentResult = {
  deletedArtifactIds: string[];
  keptArtifactIds: string[];
};

// Deletes every artifact in the organization. The stored object goes first, then the row.
// A storage error or a replace that never settles keeps that row. A missing object still
// removes the row. Calling this again deletes only the rows that remain.
// The artifact row stores the current object key only, so an earlier object left behind
// by a failed replace is not removed here.
export async function purgeOrganizationContent(
  deps: PurgeOrganizationContentDeps,
  organizationId: string,
): Promise<PurgeOrganizationContentResult> {
  const deletedArtifactIds: string[] = [];
  const keptArtifactIds: string[] = [];
  const records = await deps.listByOrganizationId(organizationId);
  for (const record of records) {
    try {
      const outcome = await deleteStoredArtifact(deps, record, {
        organizationId,
        allow: (current) => current.organizationId === organizationId,
      });
      if (outcome === "deleted") {
        deletedArtifactIds.push(record.id);
      } else if (outcome === "conflict") {
        keptArtifactIds.push(record.id);
      }
    } catch {
      // A failed object delete keeps the row so a later call can retry that artifact.
      keptArtifactIds.push(record.id);
    }
  }
  return { deletedArtifactIds, keptArtifactIds };
}
