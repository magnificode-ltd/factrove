import * as z from "zod";

export const PROJECT_NAME_MAX_LENGTH = 120;
export const PROJECT_NAME_MESSAGE = "name must be one line of 1 to 120 characters.";
export const PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH = 253;
export const PROJECT_REPOSITORY_ID_MAX_LENGTH = 255;
export const PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE =
  `repositoryProviderDomain must be a hostname of at most ${PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH} characters, without a scheme, port, path, or whitespace.`;
export const PROJECT_REPOSITORY_ID_MESSAGE =
  `repositoryId must be a slash-separated repository path of at most ${PROJECT_REPOSITORY_ID_MAX_LENGTH} characters, with at least two segments and no spaces or empty segments.`;
export const PROJECT_REPOSITORY_PAIR_MESSAGE =
  "repositoryProviderDomain and repositoryId must both be set or both be empty.";
export const CREATE_PROJECT_REQUEST_MESSAGE =
  'Send { "name": "<project name>", "repositoryProviderDomain": "<git host or null>", "repositoryId": "<repository slug or null>" }.';
export const UPDATE_PROJECT_REQUEST_MESSAGE =
  "Send at least one of name, repositoryProviderDomain, or repositoryId. Git fields are normalized together; send both null to unlink a repository.";
export const UPDATE_ARTIFACT_PROJECT_REQUEST_MESSAGE =
  'Send { "projectId": "<project id>" } to link or change the project, or { "projectId": null } to unlink it.';
export const PROJECT_NOT_FOUND_MESSAGE = "Project was not found.";
export const PROJECT_CONFLICT_MESSAGE = "A project with this repository already exists in the organization.";

const PROJECT_NAME_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const PROJECT_GIT_FIELD_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const PROJECT_HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const PROJECT_REPOSITORY_SEGMENT = /^[a-z0-9._-]+$/u;

function projectCodePointLength(value: string): number {
  return [...value].length;
}

export function normalizeProjectName(value: string): string | null {
  const normalized = value.normalize("NFC");
  if (PROJECT_NAME_FORBIDDEN.test(normalized)) {
    return null;
  }
  const trimmed = normalized.trim();
  const length = projectCodePointLength(trimmed);
  if (length === 0 || length > PROJECT_NAME_MAX_LENGTH) {
    return null;
  }
  return trimmed;
}

export function normalizeProjectRepositoryProviderDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return normalized === "" ? null : normalized;
}

export function normalizeProjectRepositoryId(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return normalized === "" ? null : normalized;
}

function validProjectRepositoryProviderDomain(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "") {
    return true;
  }
  if (PROJECT_GIT_FIELD_FORBIDDEN.test(normalized)
    || projectCodePointLength(normalized) > PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH) {
    return false;
  }
  const labels = normalized.split(".");
  return labels.every((label) => label.length <= 63 && PROJECT_HOST_LABEL.test(label));
}

function validProjectRepositoryId(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "") {
    return true;
  }
  if (PROJECT_GIT_FIELD_FORBIDDEN.test(normalized)
    || projectCodePointLength(normalized) > PROJECT_REPOSITORY_ID_MAX_LENGTH) {
    return false;
  }
  const segments = normalized.split("/");
  return segments.length >= 2 && segments.every(
    (segment) => segment !== "" && segment !== "." && segment !== ".." && PROJECT_REPOSITORY_SEGMENT.test(segment),
  );
}

function repositoryProviderDomainInputSchema(): z.ZodOptional<z.ZodNullable<z.ZodString>> {
  return z
    .string()
    .refine(
      validProjectRepositoryProviderDomain,
      PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE,
    )
    .nullable()
    .optional();
}

function repositoryIdInputSchema(): z.ZodOptional<z.ZodNullable<z.ZodString>> {
  return z
    .string()
    .refine(
      validProjectRepositoryId,
      PROJECT_REPOSITORY_ID_MESSAGE,
    )
    .nullable()
    .optional();
}

export function projectRepositoryPairIsValid(
  repositoryProviderDomain: string | null,
  repositoryId: string | null,
): boolean {
  return (repositoryProviderDomain === null) === (repositoryId === null);
}

const projectNameValueSchema = z.string().superRefine((value, ctx) => {
  if (normalizeProjectName(value) === null) {
    ctx.addIssue(PROJECT_NAME_MESSAGE);
  }
});

export const projectDtoSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().min(1),
  createdByUserId: z.string().min(1),
  name: projectNameValueSchema,
  repositoryProviderDomain: z.string().nullable(),
  repositoryId: z.string().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true })
});

export const projectEnvelopeSchema = z.object({ project: projectDtoSchema });
export const projectListEnvelopeSchema = z.object({ items: z.array(projectDtoSchema) });

export const createProjectRequestSchema = z
  .object({
    name: projectNameValueSchema,
    repositoryProviderDomain: repositoryProviderDomainInputSchema(),
    repositoryId: repositoryIdInputSchema(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const domain = value.repositoryProviderDomain === undefined || value.repositoryProviderDomain === null
      ? null
      : normalizeProjectRepositoryProviderDomain(value.repositoryProviderDomain);
    const repository = value.repositoryId === undefined || value.repositoryId === null
      ? null
      : normalizeProjectRepositoryId(value.repositoryId);
    if (!projectRepositoryPairIsValid(domain, repository)) {
      ctx.addIssue(PROJECT_REPOSITORY_PAIR_MESSAGE);
    }
  })
  .transform((value) => ({
    name: normalizeProjectName(value.name)!,
    repositoryProviderDomain: value.repositoryProviderDomain == null
      ? null
      : normalizeProjectRepositoryProviderDomain(value.repositoryProviderDomain),
    repositoryId: value.repositoryId == null ? null : normalizeProjectRepositoryId(value.repositoryId),
  }));

export const updateProjectRequestSchema = z
  .object({
    name: projectNameValueSchema.optional(),
    repositoryProviderDomain: repositoryProviderDomainInputSchema(),
    repositoryId: repositoryIdInputSchema(),
  })
  .strict()
  .refine(
    (value) => Object.hasOwn(value, "name")
      || Object.hasOwn(value, "repositoryProviderDomain")
      || Object.hasOwn(value, "repositoryId"),
    UPDATE_PROJECT_REQUEST_MESSAGE,
  )
  .transform((value) => ({
    ...(value.name === undefined ? {} : { name: normalizeProjectName(value.name)! }),
    ...(value.repositoryProviderDomain === undefined ? {} : {
      repositoryProviderDomain: value.repositoryProviderDomain === null
        ? null
        : normalizeProjectRepositoryProviderDomain(value.repositoryProviderDomain),
    }),
    ...(value.repositoryId === undefined ? {} : {
      repositoryId: value.repositoryId === null ? null : normalizeProjectRepositoryId(value.repositoryId),
    }),
  }));

export const updateArtifactProjectRequestSchema = z
  .object({
    projectId: z.string().uuid().nullable()
  })
  .strict();

export type ProjectDto = z.infer<typeof projectDtoSchema>;
export type ProjectEnvelope = z.infer<typeof projectEnvelopeSchema>;
export type ProjectListEnvelope = z.infer<typeof projectListEnvelopeSchema>;
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;
export type UpdateArtifactProjectRequest = z.infer<typeof updateArtifactProjectRequestSchema>;
