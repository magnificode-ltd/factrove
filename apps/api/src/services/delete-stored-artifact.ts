import type { ArtifactRecord } from "../database/index.js";
import { storedObjectKey } from "../rendering/html-policy.js";
import { BlobNotFoundError } from "../storage/index.js";

// A replace can commit between the object delete and the conditional row delete.
// Each attempt reads the row that won and removes that object. Eight is enough for
// a burst of replaces without spinning if they never stop.
export const DELETE_REPLACE_ATTEMPTS = 8;

export type DeleteStoredArtifactDeps = {
  deleteObject(objectKey: string): Promise<void>;
  deleteIfUnchanged(input: {
    id: string;
    creatorUserId: string;
    contentRevision: number;
    objectKey: string;
    organizationId?: string;
  }): Promise<boolean>;
  findById(id: string): Promise<ArtifactRecord | null>;
};

export type DeleteStoredArtifactOptions = {
  // When set, the row delete also requires this organization. An API key passes its organization.
  organizationId?: string;
  // Called before any delete and again when a replace wins the race. Returning false deletes nothing further.
  allow?(record: ArtifactRecord): boolean;
};

export type DeleteStoredArtifactResult = "deleted" | "rejected" | "conflict";

// Removes the object for the revision that was read, then the row, only while that creator,
// revision, and object key are still current. A missing object still allows the row delete.
// A storage error is thrown and the row is left in place. The object may already be gone.
export async function deleteStoredArtifact(
  deps: DeleteStoredArtifactDeps,
  initial: ArtifactRecord,
  options: DeleteStoredArtifactOptions = {},
): Promise<DeleteStoredArtifactResult> {
  const allow = options.allow ?? (() => true);
  let record = initial;
  if (!allow(record)) {
    return "rejected";
  }
  for (let attempt = 0; attempt < DELETE_REPLACE_ATTEMPTS; attempt += 1) {
    try {
      await deps.deleteObject(storedObjectKey(record.id, record.objectKey));
    } catch (error) {
      if (!(error instanceof BlobNotFoundError)) {
        throw error;
      }
    }
    const removed = await deps.deleteIfUnchanged({
      id: record.id,
      creatorUserId: record.creatorUserId,
      contentRevision: record.contentRevision,
      objectKey: record.objectKey,
      ...(options.organizationId === undefined ? {} : { organizationId: options.organizationId }),
    });
    if (removed) {
      return "deleted";
    }
    const current = await deps.findById(record.id);
    if (!current) {
      return "deleted";
    }
    if (!allow(current)) {
      return "rejected";
    }
    record = current;
  }
  return "conflict";
}
