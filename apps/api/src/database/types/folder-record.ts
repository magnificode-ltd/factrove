import type { AccessType } from "@factrove/contracts";

export type FolderRecord = {
  id: string;
  creatorUserId: string;
  organizationId: string;
  accessType: AccessType;
  parentId: string | null;
  name: string;
  createdAt: Date;
  updatedAt: Date;
};

export type CreateFolderInput = {
  id: string;
  creatorUserId: string;
  organizationId: string;
  accessType: AccessType;
  parentId: string | null;
  name: string;
};

export type ListFoldersInput = {
  view: "mine" | "org";
  userId: string;
  organizationId: string;
  mineOrganizationId?: string;
};
