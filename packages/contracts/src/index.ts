import { z } from "zod";
import { ARTIFACT_NAME_MESSAGE, artifactNameValueSchema, normalizeArtifactName } from "./artifact-name.js";

export {
  ARTIFACT_NAME_MAX_LENGTH,
  ARTIFACT_NAME_MESSAGE,
  artifactNameCodePointLength,
  artifactNameFromFilename,
  artifactNameHasForbiddenCharacter,
  artifactNameValueSchema,
  normalizeArtifactName
} from "./artifact-name.js";

export {
  CREATE_ORGANIZATION_REQUEST_MESSAGE,
  ORGANIZATION_NAME_MAX_LENGTH,
  ORGANIZATION_NAME_MESSAGE,
  createOrganizationRequestSchema,
  createOrganizationResponseSchema,
  normalizeOrganizationName,
  organizationNameCodePointLength,
  type CreateOrganizationResponse
} from "./organization-name.js";

export {
  INVITATION_EMAIL_MAX_LENGTH,
  INVITATION_EMAIL_MESSAGE,
  INVITATION_LIST_DEFAULT_LIMIT,
  INVITATION_LIST_MAX_LIMIT,
  INVITATION_TOKEN_REQUEST_MESSAGE,
  createInvitationRequestSchema,
  invitationDeliverySchema,
  invitationEmailSchema,
  invitationEnvelopeSchema,
  invitationListSchema,
  invitationPreviewSchema,
  invitationRoleSchema,
  invitationSchema,
  invitationStatusSchema,
  invitationTokenRequestSchema,
  type CreateInvitationRequest,
  type Invitation,
  type InvitationEnvelope,
  type InvitationList,
  type InvitationPreview,
  type InvitationTokenRequest
} from "./invitations.js";

export {
  organizationMemberCallerSchema,
  organizationMemberListSchema,
  organizationMemberSchema,
  type OrganizationMember,
  type OrganizationMemberList
} from "./members.js";

export {
  REMOVE_MEMBER_REQUEST_MESSAGE,
  memberRemovalPreviewSchema,
  memberRemovalResultSchema,
  removeMemberRequestSchema,
  type MemberRemovalPreview,
  type MemberRemovalResult,
  type RemoveMemberRequest
} from "./member-removal.js";

export {
  ENTITLEMENT_ACTIONS,
  ENTITLEMENT_BANNER_TEXT_MAX_LENGTH,
  ENTITLEMENT_FEATURES,
  ENTITLEMENT_LIMITS,
  ENTITLEMENT_PATH_MAX_LENGTH,
  ENTITLEMENT_SHARE_NOTICE_MAX_LENGTH,
  entitlementActionSchema,
  entitlementBannerSchema,
  entitlementBillingSchema,
  entitlementFeatureSchema,
  entitlementFeaturesSchema,
  entitlementLimitSchema,
  entitlementLimitsSchema,
  entitlementStatusSchema,
  entitlementSuspensionSchema,
  entitlementsSchema,
  isSameOriginPath,
  type EntitlementAction,
  type EntitlementBanner,
  type EntitlementBilling,
  type EntitlementFeature,
  type EntitlementFeatures,
  type EntitlementLimit,
  type EntitlementLimits,
  type EntitlementStatus,
  type EntitlementSuspension,
  type EntitlementsResponse
} from "./entitlements.js";

export {
  billingChangeRequestSchema,
  billingIntervalSchema,
  billingPayTransactionResponseSchema,
  billingPlanKeySchema,
  billingPriceSchema,
  billingRedirectResponseSchema,
  billingSubscriptionResponseSchema,
  billingSubscriptionSchema,
  billingSubscriptionStatusSchema,
  changeSubscriptionRequestSchema,
  changeSubscriptionResponseSchema,
  checkoutConfigResponseSchema,
  createCheckoutSessionRequestSchema,
  offeredPlanSchema,
  offeredPlansResponseSchema,
  planChangePreviewRequestSchema,
  planChangePreviewResponseSchema,
  type BillingChangeRequest,
  type BillingInterval,
  type BillingPayTransactionResponse,
  type BillingPlanKey,
  type BillingPrice,
  type BillingRedirectResponse,
  type BillingSubscription,
  type BillingSubscriptionResponse,
  type BillingSubscriptionStatus,
  type ChangeSubscriptionResponse,
  type CheckoutConfigResponse,
  type OfferedPlan,
  type OfferedPlansResponse,
  type PlanChangePreviewResponse
} from "./billing.js";

export { invitationReturnPath, safeNextPath } from "./return-path.js";

export {
  CREATE_PROJECT_REQUEST_MESSAGE,
  PROJECT_CONFLICT_MESSAGE,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_NAME_MESSAGE,
  PROJECT_NOT_FOUND_MESSAGE,
  PROJECT_REPOSITORY_ID_MAX_LENGTH,
  PROJECT_REPOSITORY_ID_MESSAGE,
  PROJECT_REPOSITORY_PAIR_MESSAGE,
  PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH,
  PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE,
  UPDATE_ARTIFACT_PROJECT_REQUEST_MESSAGE,
  UPDATE_PROJECT_REQUEST_MESSAGE,
  createProjectRequestSchema,
  normalizeProjectName,
  normalizeProjectRepositoryId,
  normalizeProjectRepositoryProviderDomain,
  projectDtoSchema,
  projectEnvelopeSchema,
  projectListEnvelopeSchema,
  projectRepositoryPairIsValid,
  updateArtifactProjectRequestSchema,
  updateProjectRequestSchema,
  type CreateProjectRequest,
  type ProjectDto,
  type ProjectEnvelope,
  type ProjectListEnvelope,
  type UpdateArtifactProjectRequest,
  type UpdateProjectRequest
} from "./projects.js";

export const accessTypeSchema = z.enum(["private", "org_shared"]);
// Add a value here and in the artifact_type enum in apps/api/prisma/schema.prisma.
export const ARTIFACT_TYPES = ["tech_spec", "general"] as const;
export const artifactTypeSchema = z.enum(ARTIFACT_TYPES);
export const DEFAULT_ARTIFACT_TYPE = "general" satisfies z.infer<typeof artifactTypeSchema>;
export const ARTIFACT_TYPE_MESSAGE = `type must be ${ARTIFACT_TYPES.join(" or ")}.`;
export const artifactViewSchema = z.enum(["mine", "org"]);
export const artifactListStateSchema = z.enum(["deletion_pending"]);
export const contentFormatSchema = z.enum(["html", "markdown"]);
export const storedFormatSchema = contentFormatSchema;
export const storedMimeTypeSchema = z.enum(["text/html", "text/markdown"]);

export const contentMediaTypes = {
  html: "text/html",
  markdown: "text/markdown"
} as const;

// Better Auth email/password defaults. createAuth passes these through so the
// API and the OpenAPI request schemas share one source.
export const AUTH_PASSWORD_MIN_LENGTH = 8;
export const AUTH_PASSWORD_MAX_LENGTH = 128;
// @better-auth/api-key defaults. factroveApiKey passes these through.
export const API_KEY_NAME_MIN_LENGTH = 1;
export const API_KEY_NAME_MAX_LENGTH = 32;
// Seconds. Create omits expiresIn for 90 days. null means the key does not expire.
export const API_KEY_EXPIRES_IN_30_DAYS = 30 * 24 * 60 * 60;
export const API_KEY_EXPIRES_IN_90_DAYS = 90 * 24 * 60 * 60;
export const API_KEY_EXPIRES_IN_365_DAYS = 365 * 24 * 60 * 60;
export const API_KEY_EXPIRES_IN_CHOICES = [
  API_KEY_EXPIRES_IN_30_DAYS,
  API_KEY_EXPIRES_IN_90_DAYS,
  API_KEY_EXPIRES_IN_365_DAYS
] as const;
export const API_KEY_DEFAULT_EXPIRES_IN_SECONDS = API_KEY_EXPIRES_IN_90_DAYS;

// An organization can cap the lifetime of its keys. null is no limit.
export const apiKeyMaxExpiresInChoiceSchema = z.union([
  z.literal(API_KEY_EXPIRES_IN_30_DAYS),
  z.literal(API_KEY_EXPIRES_IN_90_DAYS),
  z.literal(API_KEY_EXPIRES_IN_365_DAYS)
]);
export const apiKeyMaxExpiresInSchema = apiKeyMaxExpiresInChoiceSchema.nullable();
export type ApiKeyMaxExpiresIn = z.infer<typeof apiKeyMaxExpiresInSchema>;

// The lifetime a create request gets when it omits expiresIn.
export function apiKeyDefaultExpiresIn(maxExpiresIn: number | null): number {
  return maxExpiresIn === null
    ? API_KEY_DEFAULT_EXPIRES_IN_SECONDS
    : Math.min(API_KEY_DEFAULT_EXPIRES_IN_SECONDS, maxExpiresIn);
}

export const ORGANIZATION_SETTINGS_REQUEST_MESSAGE =
  `Send at least one known setting. apiKeyMaxExpiresIn is ${API_KEY_EXPIRES_IN_30_DAYS} (30 days), ${API_KEY_EXPIRES_IN_90_DAYS} (90 days), ${API_KEY_EXPIRES_IN_365_DAYS} (365 days), or null.`;

export const organizationSettingsSchema = z.object({
  apiKeyMaxExpiresIn: apiKeyMaxExpiresInSchema
});

// A partial update. An omitted setting is unchanged.
export const updateOrganizationSettingsRequestSchema = z.object({
  apiKeyMaxExpiresIn: apiKeyMaxExpiresInSchema.optional()
}).strict().refine((value) => Object.values(value).some((setting) => setting !== undefined));

export const updateOrganizationSettingsResponseSchema = z.object({
  settings: organizationSettingsSchema,
  shortenedApiKeys: z.number().int().nonnegative()
});

export const organizationSettingsPreviewSchema = z.object({
  apiKeyMaxExpiresIn: apiKeyMaxExpiresInChoiceSchema,
  count: z.number().int().nonnegative(),
  expiresAt: z.string(),
  apiKeys: z.array(z.object({
    id: z.string(),
    name: z.string(),
    creatorName: z.string()
  }))
});

export type OrganizationSettings = z.infer<typeof organizationSettingsSchema>;
export type UpdateOrganizationSettingsRequest = z.infer<typeof updateOrganizationSettingsRequestSchema>;
export type UpdateOrganizationSettingsResponse = z.infer<typeof updateOrganizationSettingsResponseSchema>;
export type OrganizationSettingsPreview = z.infer<typeof organizationSettingsPreviewSchema>;

export const SHARE_PASSWORD_MIN_LENGTH = 10;
export const SHARE_PASSWORD_MAX_LENGTH = 128;
export const SHARE_PASSWORD_MIN_UNIQUE = 4;
export {
  isAllWhitespaceSharePassword,
  isCommonSharePassword,
  uniqueSharePasswordCharacters
} from "./common-passwords.js";
import {
  isAllWhitespaceSharePassword,
  isCommonSharePassword,
  uniqueSharePasswordCharacters
} from "./common-passwords.js";
// The visitor sends an unlock grant in this header. It is never a cookie or part of a URL.
export const SHARE_GRANT_HEADER = "x-factrove-share-grant";

export const artifactDtoSchema = z.object({
  id: z.string().uuid(),
  creatorUserId: z.string(),
  organizationId: z.string().nullable(),
  projectId: z.string().uuid().nullable().optional(),
  accessType: accessTypeSchema,
  type: artifactTypeSchema,
  filename: z.string(),
  name: artifactNameValueSchema()
    .nullable()
    .describe("Library name. Null when the artifact has no name."),
  mimeType: storedMimeTypeSchema,
  storedFormat: storedFormatSchema
    .optional()
    .describe("Read-only stored format derived from mimeType. html or markdown. Clients do not send this."),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  uploadedAt: z.string().datetime({ offset: true }),
  viewerUrl: z.string().url(),
  contentUrl: z.string().url(),
  shared: z.boolean(),
  passwordProtected: z.boolean()
});

export const shareStateSchema = z.object({
  shared: z.boolean(),
  shareUrl: z.string().url().nullable(),
  passwordProtected: z.boolean(),
  guessesLockedOut: z.boolean().optional()
});

export const shareEnvelopeSchema = z.object({
  share: shareStateSchema
});

const sharePasswordRules = z
  .string()
  .min(SHARE_PASSWORD_MIN_LENGTH, `Use at least ${SHARE_PASSWORD_MIN_LENGTH} characters.`)
  .max(SHARE_PASSWORD_MAX_LENGTH, `Use at most ${SHARE_PASSWORD_MAX_LENGTH} characters.`)
  .refine((value) => !isAllWhitespaceSharePassword(value), {
    message: "Choose a password with letters or numbers."
  })
  .refine((value) => uniqueSharePasswordCharacters(value) >= SHARE_PASSWORD_MIN_UNIQUE, {
    message: `Use at least ${SHARE_PASSWORD_MIN_UNIQUE} different characters.`
  })
  .refine((value) => !isCommonSharePassword(value), {
    message: "Choose a less common password."
  });

export const sharePasswordSchema = z.preprocess(
  (value) => typeof value === "string" ? value.normalize("NFC") : value,
  sharePasswordRules
);

export const createShareRequestSchema = z
  .object({
    password: z.preprocess(
      (value) => value === undefined || typeof value !== "string" ? value : value.normalize("NFC"),
      sharePasswordRules.optional()
    )
  })
  .strict();

// Two access changes: share a private artifact with an organization, or make an organization-shared one private.
// For sharing, organizationId is the organization the caller confirmed, and it must be the current membership.
// Making private takes no organizationId.
export const UPDATE_ARTIFACT_ACCESS_REQUEST_MESSAGE =
  'Send { "accessType": "org_shared", "organizationId": "<current organization id>" } to share a private artifact with that organization, or { "accessType": "private" } to make it private.';

export const ORGANIZATION_CHANGED_MESSAGE =
  "The current organization changed. Confirm the organization and try again.";

export const shareWithOrganizationRequestSchema = z
  .object({
    accessType: z.literal("org_shared"),
    organizationId: z.string().min(1)
  })
  .strict();

export const makePrivateRequestSchema = z
  .object({
    accessType: z.literal("private")
  })
  .strict();

export const updateArtifactAccessRequestSchema = z.union([shareWithOrganizationRequestSchema, makePrivateRequestSchema]);

// Name only. This is not the organization-share body, and it cannot clear a name.
export const RENAME_ARTIFACT_REQUEST_MESSAGE =
  'Send { "name": "<library name>" }. The name is one line of 1 to 120 characters.';

export const renameArtifactRequestSchema = z
  .object({
    // Same acceptance rule as upload: NFC, then trim, then 1 to 120 code points.
    // A raw string can be longer than 120 before that normalization.
    name: z.string().superRefine((value, ctx) => {
      if (normalizeArtifactName(value) === null) {
        ctx.addIssue(ARTIFACT_NAME_MESSAGE);
      }
    })
  })
  .strict();

// Type only. This does not change the name, the HTML, or access.
export const UPDATE_ARTIFACT_TYPE_REQUEST_MESSAGE =
  'Send { "type": "tech_spec" } or { "type": "general" }.';

export const updateArtifactTypeRequestSchema = z
  .object({
    type: artifactTypeSchema
  })
  .strict();

export const publicArtifactSchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  name: artifactNameValueSchema()
    .nullable()
    .describe("Library name. Null when the artifact has no name."),
  mimeType: storedMimeTypeSchema,
  storedFormat: storedFormatSchema
    .optional()
    .describe("Read-only stored format derived from mimeType. html or markdown. Clients do not send this."),
  sizeBytes: z.number().int().nonnegative(),
  uploadedAt: z.string().datetime({ offset: true }),
  contentUrl: z.string().url(),
  passwordProtected: z.boolean()
});

export const publicArtifactEnvelopeSchema = z.object({
  artifact: publicArtifactSchema
});

export const publicUnlockRequestSchema = z
  .object({
    password: z.string().min(1).max(1024)
  })
  .strict();

// grant is null when the link has no password, so the visitor can open it directly.
export const publicUnlockEnvelopeSchema = z.object({
  grant: z
    .object({
      token: z.string().min(1),
      expiresAt: z.string().datetime({ offset: true })
    })
    .nullable()
});

export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() })
});

export const artifactEnvelopeSchema = z.object({ artifact: artifactDtoSchema });
export const artifactListEnvelopeSchema = z.object({ items: z.array(artifactDtoSchema) });
export const contextEnvelopeSchema = z.object({
  user: z.object({ id: z.string(), name: z.string() }),
  organization: z.object({ id: z.string(), name: z.string() }).nullable()
});
export const healthEnvelopeSchema = z.object({ status: z.literal("ok") });

// The sign-in methods this instance offers. organizationCreation is false once no one else can create
// an organization, so the web app stops offering new accounts. automaticJoin means a Google sign-in can add a person
// to the instance's organization, so an invitation link may already be used up.
export const signInOptionsSchema = z.object({
  google: z.boolean(),
  password: z.boolean(),
  automaticJoin: z.boolean(),
  organizationCreation: z.boolean()
});
export type SignInOptions = z.infer<typeof signInOptionsSchema>;

// What a signed-in user with no organization can do. join names the organization they can join now.
export const onboardingStatusSchema = z.object({
  creation: z.enum(["open", "closed"]),
  join: z.object({ organization: z.object({ name: z.string() }) }).nullable(),
  // The Google sign-in is too old to join with. Signing in again makes the join possible.
  signInAgain: z.boolean()
});
export type OnboardingStatus = z.infer<typeof onboardingStatusSchema>;

export type AccessType = z.infer<typeof accessTypeSchema>;
export type ArtifactType = z.infer<typeof artifactTypeSchema>;
export type ArtifactView = z.infer<typeof artifactViewSchema>;
export type ContentFormat = z.infer<typeof contentFormatSchema>;
export type StoredFormat = z.infer<typeof storedFormatSchema>;
export type StoredMimeType = z.infer<typeof storedMimeTypeSchema>;
export type ContentMediaType = (typeof contentMediaTypes)[ContentFormat];
export type ArtifactDto = z.infer<typeof artifactDtoSchema>;
export type ShareState = z.infer<typeof shareStateSchema>;
export type ShareEnvelope = z.infer<typeof shareEnvelopeSchema>;
export type CreateShareRequest = z.infer<typeof createShareRequestSchema>;
export type ShareWithOrganizationRequest = z.infer<typeof shareWithOrganizationRequestSchema>;
export type UpdateArtifactAccessRequest = z.infer<typeof updateArtifactAccessRequestSchema>;
export type RenameArtifactRequest = z.infer<typeof renameArtifactRequestSchema>;
export type UpdateArtifactTypeRequest = z.infer<typeof updateArtifactTypeRequestSchema>;
export type PublicArtifact = z.infer<typeof publicArtifactSchema>;
export type PublicArtifactEnvelope = z.infer<typeof publicArtifactEnvelopeSchema>;
export type PublicUnlockRequest = z.infer<typeof publicUnlockRequestSchema>;
export type PublicUnlockEnvelope = z.infer<typeof publicUnlockEnvelopeSchema>;
export type ApiError = z.infer<typeof apiErrorSchema>;
export type ArtifactEnvelope = z.infer<typeof artifactEnvelopeSchema>;
export type ArtifactListEnvelope = z.infer<typeof artifactListEnvelopeSchema>;
export type ContextEnvelope = z.infer<typeof contextEnvelopeSchema>;
export type HealthEnvelope = z.infer<typeof healthEnvelopeSchema>;

export { apiErrorCatalog, type ApiErrorCode } from "./errors.js";
