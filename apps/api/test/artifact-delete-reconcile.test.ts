import { describe, expect, it } from "vitest";
import { ArtifactsService } from "../src/services/artifacts.service.js";
import { ApiErrorException } from "../src/services/api-error.js";

// deleteArtifact reconciles a declined or failed deletion by re-reading the row.
// A reconciliation read that fails is not a storage failure: it must surface as
// a plain 500 INTERNAL_ERROR instead of 503 STORAGE_UNAVAILABLE unless the
// storage delete itself already failed.

const id = "11111111-1111-4111-8111-111111111111";

// An unclaimed artifact owned by another creator. The owner caller passes the
// initial eligibility lookup but the creator-only claim declines the write.
const unclaimedRecord = {
  id,
  creatorUserId: "other-creator",
  organizationId: "org",
  accessType: "private",
  type: "general",
  name: null,
  mimeType: "text/html",
  sizeBytes: 1,
  objectKey: `${id}.html`,
  contentRevision: 0,
  createdAt: new Date("2026-10-22T00:00:00.000Z"),
  updatedAt: new Date("2026-10-22T00:00:00.000Z"),
  uploadedAt: null,
  shareToken: null,
  shareTokenHash: null,
  sharePasswordHash: null,
  deletionClaim: null,
};

const claimedRecord = {
  ...unclaimedRecord,
  creatorUserId: "owner",
  deletionClaim: "claim-token",
};

function serviceWith({ findById, readDeletionClaim, claimDeletion, callerMayFinishDeletion, blobsDelete }) {
  const repo = {
    callerMayDelete: async () => true,
    findById,
    readDeletionClaim,
    claimDeletion,
    callerMayFinishDeletion: async () => callerMayFinishDeletion ?? true,
  };
  const actors = {
    requireCurrentOrganization: async () => ({ user: { id: "owner" }, organization: { id: "org" } }),
  };
  const blobs = { delete: blobsDelete };
  const service = new ArtifactsService(
    repo as never,
    {} as never,
    blobs as never,
    actors as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { get: async () => ({ status: "active", limits: {} }), assert: async () => {} } as never,
  );
  return { service, blobs };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

describe("deleteArtifact reconciliation", () => {
  it("returns a plain error (not 503) when a declined claim and a failed reconciliation read leave presence unknown", async () => {
    let findByIdCalls = 0;
    let deleteCalls = 0;
    const { service } = serviceWith({
      // The first two reads establish the row and the unchanged current revision.
      // The reconciliation reads in deletedIfGone and deleteArtifact then fail.
      findById: async () => {
        findByIdCalls += 1;
        if (findByIdCalls <= 2) {
          return unclaimedRecord;
        }
        throw new Error("database read failed");
      },
      readDeletionClaim: async () => null,
      claimDeletion: async () => false,
      blobsDelete: async () => {
        deleteCalls += 1;
      },
    });

    const error = await caught(service.deleteArtifact({} as never, id));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ApiErrorException);
    expect((error as ApiErrorException | undefined)?.status).not.toBe(503);
    expect(deleteCalls).toBe(0);
  });

  it("keeps 503 STORAGE_UNAVAILABLE when the storage delete fails and the reconciliation reads fail", async () => {
    let findByIdCalls = 0;
    const { service } = serviceWith({
      // The initial read finds the claimed row. The storage delete then fails,
      // and the reconciliation reads fail too.
      findById: async () => {
        findByIdCalls += 1;
        if (findByIdCalls <= 1) {
          return claimedRecord;
        }
        throw new Error("database read failed");
      },
      readDeletionClaim: async () => ({ token: "claim-token", objectKey: `${id}.html`, contentRevision: 0 }),
      claimDeletion: async () => true,
      blobsDelete: async () => {
        throw new Error("object storage exploded");
      },
    });

    const error = await caught(service.deleteArtifact({} as never, id));
    expect(error).toBeInstanceOf(ApiErrorException);
    expect(error).toMatchObject({
      status: 503,
      code: "STORAGE_UNAVAILABLE",
    });
  });
});
