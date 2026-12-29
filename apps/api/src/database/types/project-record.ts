export type ProjectRecord = {
  id: string;
  organizationId: string;
  createdByUserId: string;
  name: string;
  repositoryProviderDomain: string | null;
  repositoryId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ProjectMembership = {
  memberId: string;
  sessionId: string | null;
  apiKeyId: string | null;
};

export type CreateProjectInput = {
  id: string;
  organizationId: string;
  createdByUserId: string;
  name: string;
  repositoryProviderDomain: string | null;
  repositoryId: string | null;
  membership?: ProjectMembership;
};

export type UpdateProjectInput = {
  id: string;
  organizationId: string;
  createdByUserId: string;
  name?: string;
  repositoryProviderDomain?: string | null;
  repositoryId?: string | null;
  membership?: ProjectMembership;
};
