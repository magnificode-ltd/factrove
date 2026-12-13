import type { ArtifactRecord } from "../database/index.js";
import { storedObjectKey } from "../rendering/html-policy.js";
import { BlobNotFoundError } from "../storage/index.js";

export type OrganizationClaim<T> = { claimed: false } | { claimed: true; value: T };

export type PurgeOrganizationContentDeps = {
  listByOrganizationId(organizationId: string): Promise<ArtifactRecord[]>;
  // Locks the row and re-reads the organization before the callback deletes the object.
  withOrganizationLock<T>(
    id: string,
    organizationId: string,
    run: (record: ArtifactRecord, deleteIfCurrent: () => Promise<boolean>, signal: AbortSignal) => Promise<T>,
  ): Promise<OrganizationClaim<T>>;
  // Must reject when signal aborts and must not delete the object after that.
  deleteObject(objectKey: string, signal: AbortSignal): Promise<void>;
};

export type PurgeOrganizationContentResult = {
  deletedArtifactIds: string[];
  keptArtifactIds: string[];
};

// Deletes every artifact in the organization. The row is locked and the organization is
// checked again before the object delete. The object still goes before the row.
// A storage error keeps that row. A missing object still removes the row.
// An artifact that left the organization is left alone, including its object.
// Calling this again deletes only the rows that remain.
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
      const claim = await deps.withOrganizationLock(record.id, organizationId, async (current, deleteIfCurrent, signal) => {
        try {
          await deps.deleteObject(storedObjectKey(current.id, current.objectKey), signal);
        } catch (error) {
          if (!(error instanceof BlobNotFoundError)) {
            throw error;
          }
        }
        return deleteIfCurrent();
      });
      if (!claim.claimed) {
        continue;
      }
      if (claim.value) {
        deletedArtifactIds.push(record.id);
      } else {
        keptArtifactIds.push(record.id);
      }
    } catch {
      // A failed object delete keeps the row so a later call can retry that artifact.
      keptArtifactIds.push(record.id);
    }
  }
  return { deletedArtifactIds, keptArtifactIds };
}
