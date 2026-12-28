import type { AccessType, ArtifactType, ArtifactView } from "@factrove/contracts";

export type ArtifactRecord = {
  id: string;
  creatorUserId: string;
  organizationId: string;
  projectId: string | null;
  accessType: AccessType;
  type: ArtifactType;
  name: string | null;
  mimeType: string;
  sizeBytes: number;
  objectKey: string;
  contentRevision: number;
  createdAt: Date;
  updatedAt: Date;
  uploadedAt: Date | null;
  shareToken: string | null;
  shareTokenHash: string | null;
  sharePasswordHash: string | null;
  // Set while a deletion is unfinished. Library, content, and public reads omit it.
  deletionClaim: string | null;
};

export type CreateArtifactInput = {
  id: string;
  creatorUserId: string;
  organizationId: string;
  projectId?: string | null;
  accessType: AccessType;
  type?: ArtifactType;
  mimeType: string;
  sizeBytes: number;
  name?: string | null;
  objectKey?: string;
  uploadedAt?: Date | null;
  // Product uploads set this. The insert then locks the user, the organization,
  // that membership id, and, for an API key, that key. A different membership
  // for the same user does not pass.
  membership?: {
    memberId: string;
    sessionId: string | null;
    apiKeyId: string | null;
  };
};

export type UpdateArtifactInput = {
  organizationId?: string;
  projectId?: string | null;
  accessType?: AccessType;
  mimeType?: string;
  sizeBytes?: number;
  uploadedAt?: Date | null;
};

export type ListArtifactsInput = {
  view: ArtifactView;
  type?: ArtifactType;
  projectId?: string;
  userId: string;
  organizationId: string | null;
  // Set for an API key. view=mine then includes only that organization.
  // A session leaves this unset and still lists the creator's artifacts in every organization.
  mineOrganizationId?: string;
};
