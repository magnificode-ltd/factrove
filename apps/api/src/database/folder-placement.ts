import type { AccessType } from "@factrove/contracts";
import type { Prisma } from "@prisma/client";

type PlacedArtifact = {
  organizationId: string;
  creatorUserId: string;
  accessType: AccessType;
};

type PlacedFolder = {
  organizationId: string;
  creatorUserId: string;
  accessType: AccessType;
};

// Root (no folder) always fits. A private artifact fits only the creator's private folder
// in that organization. An org_shared artifact also fits an org_shared folder there.
export function folderFitsArtifact(artifact: PlacedArtifact, folder: PlacedFolder | null): boolean {
  if (folder === null) {
    return false;
  }
  if (folder.organizationId !== artifact.organizationId) {
    return false;
  }
  if (folder.accessType === "private" && folder.creatorUserId === artifact.creatorUserId) {
    return true;
  }
  return artifact.accessType === "org_shared" && folder.accessType === "org_shared";
}

// Clears folder_id when the current folder does not fit this artifact. Call it in the
// same transaction that changed the artifact's organization or access.
export async function clearFolderIfItNoLongerFits(
  tx: Prisma.TransactionClient,
  artifact: PlacedArtifact & { id: string; folderId: string | null },
): Promise<void> {
  if (artifact.folderId === null) {
    return;
  }
  const folder = await tx.folder.findUnique({
    where: { id: artifact.folderId },
    select: { organizationId: true, creatorUserId: true, accessType: true },
  });
  if (folderFitsArtifact(artifact, folder)) {
    return;
  }
  await tx.artifact.update({
    where: { id: artifact.id },
    data: { folderId: null },
  });
}
