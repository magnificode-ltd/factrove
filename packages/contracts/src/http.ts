import { z } from "zod";
import { ARTIFACT_NAME_MESSAGE, artifactNameValueSchema } from "./artifact-name.js";
import {
  billingRedirectResponseSchema,
  billingSubscriptionResponseSchema,
  changeSubscriptionRequestSchema,
  changeSubscriptionResponseSchema,
  checkoutConfigResponseSchema,
  createCheckoutSessionRequestSchema,
  offeredPlansResponseSchema,
  planChangePreviewRequestSchema,
  planChangePreviewResponseSchema
} from "./billing.js";
import {
  API_KEY_DEFAULT_EXPIRES_IN_SECONDS,
  API_KEY_EXPIRES_IN_30_DAYS,
  API_KEY_EXPIRES_IN_365_DAYS,
  API_KEY_EXPIRES_IN_90_DAYS,
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_NAME_MIN_LENGTH,
  AUTH_PASSWORD_MAX_LENGTH,
  AUTH_PASSWORD_MIN_LENGTH,
  SHARE_GRANT_HEADER,
  accessTypeSchema,
  artifactTypeSchema,
  artifactEnvelopeSchema,
  artifactFolderQuerySchema,
  artifactListEnvelopeSchema,
  artifactListStateSchema,
  artifactViewSchema,
  contentFormatSchema,
  contextEnvelopeSchema,
  createShareRequestSchema,
  healthEnvelopeSchema,
  ARTIFACT_TYPE_MESSAGE,
  ARTIFACT_FOLDER_MESSAGE,
  CREATE_FOLDER_REQUEST_MESSAGE,
  MOVE_ARTIFACT_REQUEST_MESSAGE,
  MOVE_FOLDER_REQUEST_MESSAGE,
  RENAME_ARTIFACT_REQUEST_MESSAGE,
  RENAME_FOLDER_REQUEST_MESSAGE,
  SHARE_WITH_ORGANIZATION_REQUEST_MESSAGE,
  UPDATE_ARTIFACT_TYPE_REQUEST_MESSAGE,
  createFolderRequestSchema,
  folderEnvelopeSchema,
  folderListEnvelopeSchema,
  moveArtifactRequestSchema,
  moveFolderRequestSchema,
  renameArtifactRequestSchema,
  renameFolderRequestSchema,
  updateArtifactTypeRequestSchema,
  shareWithOrganizationRequestSchema,
  publicArtifactEnvelopeSchema,
  publicUnlockEnvelopeSchema,
  publicUnlockRequestSchema,
  shareEnvelopeSchema,
  CREATE_ORGANIZATION_REQUEST_MESSAGE,
  ORGANIZATION_NAME_MESSAGE,
  createOrganizationRequestSchema,
  createOrganizationResponseSchema,
  INVITATION_EMAIL_MESSAGE,
  INVITATION_LIST_DEFAULT_LIMIT,
  INVITATION_LIST_MAX_LIMIT,
  INVITATION_TOKEN_REQUEST_MESSAGE,
  createInvitationRequestSchema,
  invitationEnvelopeSchema,
  invitationListSchema,
  invitationPreviewSchema,
  invitationTokenRequestSchema,
  entitlementsSchema,
  organizationMemberListSchema,
  REMOVE_MEMBER_REQUEST_MESSAGE,
  memberRemovalPreviewSchema,
  memberRemovalResultSchema,
  removeMemberRequestSchema
} from "./index.js";

export const createApiKeyRequestSchema = z.object({
  name: z.string().min(API_KEY_NAME_MIN_LENGTH).max(API_KEY_NAME_MAX_LENGTH),
  expiresIn: z.union([
    z.literal(API_KEY_EXPIRES_IN_30_DAYS),
    z.literal(API_KEY_EXPIRES_IN_90_DAYS),
    z.literal(API_KEY_EXPIRES_IN_365_DAYS),
    z.null()
  ]).optional().describe(
    `Lifetime in seconds. Omit it for ${API_KEY_DEFAULT_EXPIRES_IN_SECONDS} (90 days). 2592000 is 30 days, 7776000 is 90 days, and 31536000 is 365 days. null does not expire. Any other value is rejected.`
  )
});

export const deleteApiKeyRequestSchema = z.object({
  keyId: z.string().min(1)
});

export const createApiKeyResponseSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    key: z.string(),
    start: z.string().nullable().optional(),
    expiresAt: z.string().nullable().optional()
  })
  .passthrough();

export const listApiKeysResponseSchema = z
  .object({
    apiKeys: z.array(
      z
        .object({
          id: z.string(),
          name: z.string().optional(),
          start: z.string().nullable().optional(),
          expiresAt: z.string().nullable().optional()
        })
        .passthrough()
    ),
    total: z.number().int().nonnegative()
  })
  .passthrough();

export const deleteApiKeyResponseSchema = z.object({ success: z.literal(true) }).passthrough();

export const signUpEmailRequestSchema = z.object({
  name: z.string(),
  email: z.string(),
  password: z.string().min(AUTH_PASSWORD_MIN_LENGTH).max(AUTH_PASSWORD_MAX_LENGTH),
  turnstileToken: z.string().max(2048).optional().describe(
    "Cloudflare Turnstile token from the signup widget. Required when TURNSTILE_SECRET_KEY is set. Ignored when that secret is unset."
  )
});

export const signInEmailRequestSchema = z.object({
  email: z.string(),
  password: z.string().min(AUTH_PASSWORD_MIN_LENGTH).max(AUTH_PASSWORD_MAX_LENGTH)
});

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";
export type HttpSecurity = "none" | "sessionOrApiKey" | "sessionOrApiKeyOrContentGrant" | "owner" | "session";
export type ResponseContentType = "application/json" | "text/html" | "text/markdown";

export type HeaderParameter = {
  name: string;
  required: boolean;
  description: string;
  schemaName?: string;
};

export type QueryParameter = {
  name: string;
  required: boolean;
  description: string;
  schema: z.ZodType;
};

export type PathParameter = {
  name: string;
  description: string;
  schema: z.ZodType;
};

export type RequestBodySpec =
  | {
      contentType: "application/json";
      required: boolean;
      description: string;
      schema: z.ZodType;
      schemaName: string;
    }
  | {
      contentType: "multipart/form-data";
      required: boolean;
      description: string;
      schema: z.ZodType;
      schemaName: string;
    };

export type ResponseHeaderSpec = {
  name: string;
  description: string;
};

export type ResponseSpec = {
  description: string;
  schema?: z.ZodType;
  schemaName?: string;
  contentType?: ResponseContentType;
  contentTypes?: readonly ResponseContentType[];
  headers?: readonly ResponseHeaderSpec[];
};

export type HttpOperation = {
  operationId: string;
  method: HttpMethod;
  path: string;
  tags: readonly string[];
  summary: string;
  description: string;
  security: HttpSecurity;
  published?: boolean;
  pathParameters?: readonly PathParameter[];
  queryParameters?: readonly QueryParameter[];
  headerParameters?: readonly HeaderParameter[];
  requestBody?: RequestBodySpec;
  responses: Record<string, ResponseSpec>;
};

const artifactIdParam: PathParameter = {
  name: "id",
  description: "Artifact UUID.",
  schema: z.string().uuid()
};

const folderIdParam: PathParameter = {
  name: "id",
  description: "Folder UUID.",
  schema: z.string().uuid()
};

const shareTokenParam: PathParameter = {
  name: "token",
  description: "Public share token from the owner share URL. The stored column is a hash, not this value.",
  schema: z.string().min(1)
};

const invitationIdParam: PathParameter = {
  name: "id",
  description: "Invitation id. This is not the secret in the email link.",
  schema: z.string().min(1).max(200)
};

const memberIdParam: PathParameter = {
  name: "id",
  description: "Membership id in the caller's current organization.",
  schema: z.string().min(1).max(200)
};

const retryAfterHeader: ResponseHeaderSpec = {
  name: "Retry-After",
  description: "Seconds to wait before retrying. Set when retryAfterSeconds is present on the thrown API error."
};

const artifactNameField = artifactNameValueSchema().describe(
  `Library name. Normalized to NFC, then trimmed. One line of 1 to 120 Unicode code points. U+0000–U+001F, U+007F–U+009F, U+2028, and U+2029 are rejected before trimming, so a trailing break is not removed. An invalid value is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_NAME_MESSAGE}\``,
);

const uploadFormSchema = z.object({
  file: z.string().describe("One non-empty .html or .htm file, at most 10 MiB."),
  accessType: accessTypeSchema.optional(),
  type: artifactTypeSchema.optional().describe("Artifact type. Defaults to general when omitted. Unknown values are 400 INVALID_REQUEST."),
  name: artifactNameField.optional(),
  folderId: z.string().uuid().optional().describe(
    "Folder to file the new artifact in. Omit it to leave the artifact at the root. The folder must be in the current organization and allowed for this access type."
  )
});

const replaceFormSchema = z.object({
  file: z.string().describe("One non-empty .html or .htm file, at most 10 MiB. accessType is not accepted."),
  type: artifactTypeSchema.optional().describe("Artifact type. Omit it to keep the current type. Unknown values are 400 INVALID_REQUEST and leave the current HTML in place."),
  name: artifactNameField.optional()
});

const apiErrorResponse: ResponseSpec = {
  description: "JSON error envelope `{ error: { code, message } }`.",
  schemaName: "ApiError"
};

const ownerShareReadErrors = {
  "400": apiErrorResponse,
  "401": {
    description: "Missing session or API key. Code `UNAUTHENTICATED`.",
    schemaName: "ApiError"
  },
  "404": {
    description: "Unknown artifact, or the caller is not the owner. Code `ARTIFACT_NOT_FOUND`.",
    schemaName: "ApiError"
  },
  "500": apiErrorResponse
} as const;

const ownerShareWriteErrors = {
  ...ownerShareReadErrors,
  "403": {
    description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from an origin that is not allowed is `FORBIDDEN`. A suspended organization is 403 `ACCESS_SUSPENDED`, and 503 `ACCESS_CHECK_UNAVAILABLE` when access cannot be checked.",
    schemaName: "ApiError"
  }
} as const;

export const namedSchemas: Record<string, z.ZodType> = {
  AccessType: accessTypeSchema,
  ArtifactType: artifactTypeSchema,
  ArtifactView: artifactViewSchema,
  ContentFormat: contentFormatSchema,
  ArtifactEnvelope: artifactEnvelopeSchema,
  ArtifactListEnvelope: artifactListEnvelopeSchema,
  ContextEnvelope: contextEnvelopeSchema,
  HealthEnvelope: healthEnvelopeSchema,
  ShareEnvelope: shareEnvelopeSchema,
  CreateShareRequest: createShareRequestSchema,
  ShareWithOrganizationRequest: shareWithOrganizationRequestSchema,
  RenameArtifactRequest: renameArtifactRequestSchema,
  UpdateArtifactTypeRequest: updateArtifactTypeRequestSchema,
  CreateFolderRequest: createFolderRequestSchema,
  RenameFolderRequest: renameFolderRequestSchema,
  MoveFolderRequest: moveFolderRequestSchema,
  MoveArtifactRequest: moveArtifactRequestSchema,
  FolderEnvelope: folderEnvelopeSchema,
  FolderListEnvelope: folderListEnvelopeSchema,
  PublicArtifactEnvelope: publicArtifactEnvelopeSchema,
  PublicUnlockRequest: publicUnlockRequestSchema,
  PublicUnlockEnvelope: publicUnlockEnvelopeSchema,
  UploadForm: uploadFormSchema,
  ReplaceForm: replaceFormSchema,
  CreateApiKeyRequest: createApiKeyRequestSchema,
  CreateApiKeyResponse: createApiKeyResponseSchema,
  ListApiKeysResponse: listApiKeysResponseSchema,
  DeleteApiKeyRequest: deleteApiKeyRequestSchema,
  DeleteApiKeyResponse: deleteApiKeyResponseSchema,
  SignUpEmailRequest: signUpEmailRequestSchema,
  SignInEmailRequest: signInEmailRequestSchema,
  CreateOrganizationRequest: createOrganizationRequestSchema,
  CreateOrganizationResponse: createOrganizationResponseSchema,
  CreateInvitationRequest: createInvitationRequestSchema,
  InvitationEnvelope: invitationEnvelopeSchema,
  InvitationList: invitationListSchema,
  OrganizationMemberList: organizationMemberListSchema,
  InvitationTokenRequest: invitationTokenRequestSchema,
  InvitationPreview: invitationPreviewSchema,
  MemberRemovalPreview: memberRemovalPreviewSchema,
  RemoveMemberRequest: removeMemberRequestSchema,
  MemberRemovalResult: memberRemovalResultSchema,
  Entitlements: entitlementsSchema
};

export const httpOperations: HttpOperation[] = [
  {
    operationId: "getHealth",
    method: "get",
    path: "/api/v1/health",
    tags: ["Health"],
    summary: "Check that the API is initialized",
    description: "Returns `{ status: \"ok\" }` after the process has started. No credentials.",
    security: "none",
    responses: {
      "200": {
        description: "The API is initialized.",
        schema: healthEnvelopeSchema,
        schemaName: "HealthEnvelope"
      }
    }
  },
  {
    operationId: "getContext",
    method: "get",
    path: "/api/v1/context",
    tags: ["Auth"],
    summary: "Return the caller and current organization",
    description:
      "Reads the session cookie or `Authorization: Bearer` API key. A session uses `activeOrganizationId` when the caller is a member of that organization. Otherwise the organization is the caller's only membership. Zero memberships is `403 ORGANIZATION_SETUP_REQUIRED`. More than one membership and no active organization that matches one of them is `409 ORGANIZATION_SELECTION_REQUIRED`. An API key acts in the organization that owns the key. The user is the member who created the key. If that person is no longer a member, the key is `401 UNAUTHENTICATED`. A present Authorization header that is not a valid key does not fall back to the session cookie. `x-api-key` does not authenticate.",
    security: "sessionOrApiKey",
    responses: {
      "200": {
        description: "The signed-in user and current organization.",
        schema: contextEnvelopeSchema,
        schemaName: "ContextEnvelope"
      },
      "401": {
        description: "Missing or invalid credentials. Code `UNAUTHENTICATED`.",
        schemaName: "ApiError"
      },
      "403": {
        description: "Authenticated, with no organization membership. Code `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "getEntitlements",
    method: "get",
    path: "/api/v1/entitlements",
    tags: ["Entitlements"],
    summary: "Return access for the current organization",
    description:
      "Reads the session cookie or `Authorization: Bearer` API key, the same way as `GET /api/v1/context`. `status` is `active` or `suspended`. `limits` names numeric caps. An omitted limit, or null, means there is no cap. `features` names optional capabilities. An omitted feature is not restricted by this response. `banner` is omitted or null when there is nothing to show. `banner.text` is plain text and rejects C0 and C1 controls. `banner.href`, when present, is a same-origin path with one leading slash and no encoded slash or backslash. `suspension` is omitted when there is nothing to show. `suspension.redirectTo` uses the same path rule, and `suspension.shareNotice` is plain text without C0 or C1 controls. `billing.enabled` is false unless this server enables it. Omitting `billing` means the same thing. This server returns `active`, no limits, `banner: null`, no suspension, and `billing.enabled` false. Zero memberships is `403 ORGANIZATION_SETUP_REQUIRED`. More than one membership and no active organization that matches one of them is `409 ORGANIZATION_SELECTION_REQUIRED`.",
    security: "sessionOrApiKey",
    responses: {
      "200": {
        description: "Access for the caller's current organization.",
        schema: entitlementsSchema,
        schemaName: "Entitlements"
      },
      "401": {
        description: "Missing or invalid credentials. Code `UNAUTHENTICATED`.",
        schemaName: "ApiError"
      },
      "403": {
        description: "Authenticated, with no organization membership. Code `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "createOrganization",
    method: "post",
    path: "/api/v1/onboarding/organization",
    tags: ["Auth"],
    summary: "Create the signed-in user's first organization",
    description:
      "Session cookie only. An API key is rejected. The body is `{ \"name\" }` and nothing else. The name is NFC-normalized, then rejected when it contains U+0000–U+001F, U+007F–U+009F, U+2028, or U+2029 before trimming, or when the trimmed value is not 1 to 80 Unicode code points. The server generates a unique slug. The user becomes the owner and the session's active organization is set to the new organization. A user who already has a membership gets 409 and no second organization. Cookie writes require an allowed Origin. Limited to 10 requests per 60 seconds per client address.",
    security: "session",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: CREATE_ORGANIZATION_REQUEST_MESSAGE,
      schema: createOrganizationRequestSchema,
      schemaName: "CreateOrganizationRequest"
    },
    responses: {
      "201": {
        description: "The organization was created.",
        schema: createOrganizationResponseSchema,
        schemaName: "CreateOrganizationResponse"
      },
      "400": {
        description: `Wrong JSON shape, or a name that fails validation. Shape failures use \`${CREATE_ORGANIZATION_REQUEST_MESSAGE}\` An invalid name uses \`${ORGANIZATION_NAME_MESSAGE}\``,
        schemaName: "ApiError"
      },
      "401": {
        description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.",
        schemaName: "ApiError"
      },
      "403": {
        description: "The cookie Origin or Referer is not allowed. Code `FORBIDDEN`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "The user already has an organization. Code `ORGANIZATION_EXISTS`.",
        schemaName: "ApiError"
      },
      "429": {
        description: "Too many create attempts from this client address. Code `RATE_LIMITED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "signUpEmail",
    method: "post",
    path: "/api/auth/sign-up/email",
    tags: ["Auth"],
    summary: "Create an account with email and password",
    description:
      "Better Auth email/password sign-up. requireEmailVerification stays false and autoSignIn stays true, so sign-in is not blocked. Passwords are 8 to 128 characters, the same limits createAuth passes to Better Auth. This route is rate limited to 10 requests per 60 seconds per client address. The response body is Better Auth JSON, not the product `{ error: { code, message } }` envelope. A successful sign-up sets the session cookie and can return the user. It sends one verification email to that address. That message also welcomes the person, so signup does not send a second invite. A plus-address such as name+tag@example.com is valid and is stored in lower case with the plus tag kept. EMAIL_TRANSPORT selects the sender. log writes the message and does not send it. smtp uses the configured SMTP server. brevo sends POST https://api.brevo.com/v3/smtp/email. An unset transport is log. Sending failure does not roll back the account. A duplicate email does not send another message. Existing accounts are not emailed. When TURNSTILE_SECRET_KEY is set, turnstileToken is checked with Cloudflare Siteverify before the account is created. A missing or invalid token is 400 CAPTCHA_FAILED. A Siteverify failure is 503 CAPTCHA_UNAVAILABLE with Retry-After 1. When that secret is unset, the field is ignored. Sign-in does not use this check.",
    security: "none",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "Display name, email, and password (8 to 128 characters). turnstileToken is required only when TURNSTILE_SECRET_KEY is set.",
      schema: signUpEmailRequestSchema,
      schemaName: "SignUpEmailRequest"
    },
    responses: {
      "200": { description: "Account created. Better Auth JSON that includes the user." },
      "400": {
        description:
          "Better Auth validation failure, such as `PASSWORD_TOO_SHORT`, `PASSWORD_TOO_LONG`, or `INVALID_EMAIL`. `CAPTCHA_FAILED` when Turnstile is configured and the token is missing or rejected."
      },
      "422": { description: "The email is already registered. Better Auth `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`." },
      "429": { description: "Too many sign-up attempts from this client address." },
      "503": {
        description: "Turnstile is configured and Siteverify failed. Code `CAPTCHA_UNAVAILABLE`. Retry-After is 1."
      }
    }
  },
  {
    operationId: "signInEmail",
    method: "post",
    path: "/api/auth/sign-in/email",
    tags: ["Auth"],
    summary: "Sign in with email and password",
    description:
      "Better Auth email/password sign-in. Passwords are 8 to 128 characters. Rate limited to 10 requests per 60 seconds per client address. Sets the session cookie. The response body is Better Auth JSON.",
    security: "none",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "Email and password (8 to 128 characters).",
      schema: signInEmailRequestSchema,
      schemaName: "SignInEmailRequest"
    },
    responses: {
      "200": { description: "Signed in. Better Auth JSON and a session cookie." },
      "400": { description: "Better Auth validation failure, such as `INVALID_EMAIL` or `PASSWORD_TOO_LONG`." },
      "401": { description: "Unknown user or wrong password. Better Auth `INVALID_EMAIL_OR_PASSWORD`." },
      "429": { description: "Too many sign-in attempts from this client address." }
    }
  },
  {
    operationId: "createApiKey",
    method: "post",
    path: "/api/auth/api-key/create",
    tags: ["Auth"],
    summary: "Create an API key",
    description:
      "Requires a browser session that already belongs to an organization. The new key belongs to that session's active organization. Any member of the organization can create one. An organization id or creating user in the body is ignored. Do not send `Authorization`. A request that also sends it is 401 with message `API key management requires a browser session.` A session with no organization is 403 `ORGANIZATION_SETUP_REQUIRED`. Several memberships and no active organization is 409 `ORGANIZATION_SELECTION_REQUIRED`. Cookie writes need `Origin` or `Referer` to be `WEB_ORIGIN` or `PUBLIC_BASE_URL`. A missing or different origin is 403 `FORBIDDEN` before Better Auth runs. The secret is returned once in `key`. The plugin stores only a hash. Keys use the `ftrv_` prefix. `expiresIn` is optional and is a lifetime in seconds: omit it for 90 days, or send 2592000, 7776000, 31536000, or null. null does not expire. Any other value is rejected. A key that already exists keeps its stored expiry. The plugin's own per-key rate limit is off. Factrove limits requests that authenticate with a key. A suspended organization is 403 `ACCESS_SUSPENDED`; when access cannot be checked it is 503 `ACCESS_CHECK_UNAVAILABLE`.",
    security: "session",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: `A name is required, ${API_KEY_NAME_MIN_LENGTH} to ${API_KEY_NAME_MAX_LENGTH} characters. expiresIn is optional: omit it for ${API_KEY_DEFAULT_EXPIRES_IN_SECONDS} seconds (90 days), or send ${API_KEY_EXPIRES_IN_30_DAYS}, ${API_KEY_EXPIRES_IN_90_DAYS}, ${API_KEY_EXPIRES_IN_365_DAYS}, or null.`,
      schema: createApiKeyRequestSchema,
      schemaName: "CreateApiKeyRequest"
    },
    responses: {
      "200": {
        description: "The new key, including `key` once.",
        schema: createApiKeyResponseSchema,
        schemaName: "CreateApiKeyResponse"
      },
      "400": {
        description:
          "Empty or missing name is Better Auth `NAME_REQUIRED` (`API Key name is required.`). A name longer than 32 characters is `INVALID_NAME_LENGTH`. expiresIn other than 2592000, 7776000, 31536000, or null is rejected."
      },
      "401": { description: "No browser session, or Authorization was also sent." },
      "403": {
        description:
          "Cookie write whose Origin or Referer is not WEB_ORIGIN or PUBLIC_BASE_URL. Code `FORBIDDEN`. A suspended organization is 403 `ACCESS_SUSPENDED`.",
        schemaName: "ApiError"
      },
      "503": {
        description: "Organization access could not be checked. Code `ACCESS_CHECK_UNAVAILABLE`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "listApiKeys",
    method: "get",
    path: "/api/auth/api-key/list",
    tags: ["Auth"],
    summary: "List API keys for the session",
    description:
      "Requires a browser session that already belongs to an organization. Returns the active organization's keys. Any member can list them. An organization id in the query is ignored. A session with no organization is 403 `ORGANIZATION_SETUP_REQUIRED`. Returns names, starting characters, and expiresAt, not the secret. expiresAt is null when the key does not expire. Better Auth JSON `{ apiKeys, total }`.",
    security: "session",
    responses: {
      "200": {
        description: "Keys for the active organization, without `key`.",
        schema: listApiKeysResponseSchema,
        schemaName: "ListApiKeysResponse"
      },
      "401": { description: "No browser session, or Authorization was also sent." }
    }
  },
  {
    operationId: "deleteApiKey",
    method: "post",
    path: "/api/auth/api-key/delete",
    tags: ["Auth"],
    summary: "Revoke an API key",
    description:
      "Requires a browser session. Do not send `Authorization`. Deletes a key owned by the active organization. Any member of that organization can delete it. A key owned by another organization is 404. Cookie writes need `Origin` or `Referer` to be `WEB_ORIGIN` or `PUBLIC_BASE_URL`. A missing or different origin is 403 `FORBIDDEN`. After delete, that key fails closed on product routes.",
    security: "session",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The key id to delete.",
      schema: deleteApiKeyRequestSchema,
      schemaName: "DeleteApiKeyRequest"
    },
    responses: {
      "200": {
        description: "The key was deleted.",
        schema: deleteApiKeyResponseSchema,
        schemaName: "DeleteApiKeyResponse"
      },
      "401": { description: "No browser session, or Authorization was also sent." },
      "403": {
        description:
          "Cookie write whose Origin or Referer is not WEB_ORIGIN or PUBLIC_BASE_URL. Code `FORBIDDEN`.",
        schemaName: "ApiError"
      },
      "404": { description: "The key id is unknown to this session." }
    }
  },
  {
    operationId: "uploadArtifact",
    method: "post",
    path: "/api/v1/artifacts",
    tags: ["Artifacts"],
    summary: "Upload an HTML or Markdown file",
    description:
      "Accepts one non-empty `.html`, `.htm`, `.md`, or `.markdown` file as multipart field `file`, optional `accessType` (`private` default, or `org_shared`), optional `type` (`general` default, or `tech_spec`), optional `name`, and optional `folderId`. Omit `folderId` and the artifact is stored at the root. A private artifact can be filed only in the creator's private folder. An org_shared artifact can be filed in an org_shared folder in that organization or in the creator's private folder. An unknown or unreadable folder is `404 FOLDER_NOT_FOUND`. A readable folder the placement rules reject is `400 INVALID_REQUEST`. Filing an artifact changes no object key. The extension chooses the stored format. `.html` and `.htm` store `text/html`. `.md` and `.markdown` store `text/markdown`. The multipart part Content-Type is ignored. There is no `format` field. `type` is the purpose, not the file format. An unknown `type` is `400 INVALID_REQUEST` with message `type must be tech_spec or general.` and stores no row. `name` is one line of 1 to 120 characters. When `name` is omitted, the stored name is the file name without `.html`, `.htm`, `.md`, or `.markdown` when that stem is one line of 1 to 120 characters. An empty stem, a stem longer than 120 characters, or a stem that is not one line stores null, and the upload still succeeds. An invalid submitted `name` is `400 INVALID_REQUEST` and stores no row. An empty file, invalid UTF-8, or a NUL byte is `400 INVALID_REQUEST`. Maximum size is 10 MiB. Each request creates a new artifact. The object is written first, then the row. A storage failure leaves no row. Cookie-authenticated writes also require Origin or Referer to be WEB_ORIGIN or PUBLIC_BASE_URL.",
    security: "sessionOrApiKey",
    requestBody: {
      contentType: "multipart/form-data",
      required: true,
      description: "One file, an optional access type, an optional artifact type, an optional library name, and an optional folder id.",
      schema: uploadFormSchema,
      schemaName: "UploadForm"
    },
    responses: {
      "201": {
        description: "The new artifact.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": {
        description: `Invalid multipart body, access type, artifact type, name, or UTF-8. An unknown type is \`400 INVALID_REQUEST\` with message \`type must be tech_spec or general.\` An invalid name is NFC-normalized, then rejected when it contains U+0000–U+001F, U+007F–U+009F, U+2028, or U+2029 before trimming, or when the trimmed value is not 1 to 120 Unicode code points. That response is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_NAME_MESSAGE}\` Other failures use \`INVALID_REQUEST\` or \`ORGANIZATION_REQUIRED\`.`,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "413": { description: "The file is larger than 10 MiB. Code `FILE_TOO_LARGE`.", schemaName: "ApiError" },
      "415": { description: "The file is not `.html`, `.htm`, `.md`, or `.markdown`. Code `UNSUPPORTED_FILE_TYPE`.", schemaName: "ApiError" },
      "503": {
        description: "Object storage failed. Code `STORAGE_UNAVAILABLE`. No artifact row is stored.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "replaceArtifactContent",
    method: "put",
    path: "/api/v1/artifacts/{id}/content",
    tags: ["Artifacts"],
    summary: "Replace an artifact's stored content",
    description:
      "Owner only. Multipart field `file` uses the same validation as create: one non-empty `.html`, `.htm`, `.md`, or `.markdown` file, at most 10 MiB, valid UTF-8, and no NUL byte. `folderId` is rejected and the stored folder is left unchanged. The extension may switch the stored format between HTML and Markdown. `mimeType` is updated in the same conditional write as the new object key, size, and content revision. Optional `name` is set in that same update. Omit `name` and that update does not change the column, so the current name stays. Optional `type` is set in that same update. Omit `type` and the current type stays. An invalid `name` or an unknown `type` is `400 INVALID_REQUEST` and leaves the current content in place. `accessType` is rejected. The id, current access, and any share token stay the same. The new object is written first, then the row points at it. Another replace of the same revision is `409 CONTENT_CONFLICT` and does not change the name or the stored format. An acknowledged or successfully reconciled update returns 200 even if a later replace has landed since. The 200 shows the artifact's current state, which may already include a later replace. A content commit that throws can still land later, and that landing sets the name when this request included one. If the client sees 500 it should GET the artifact before retrying. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [artifactIdParam],
    requestBody: {
      contentType: "multipart/form-data",
      required: true,
      description: "One HTML or Markdown file, an optional library name, and an optional artifact type. Do not send accessType.",
      schema: replaceFormSchema,
      schemaName: "ReplaceForm"
    },
    responses: {
      "200": {
        description: "The same artifact id with the new size and upload time. The 200 shows the artifact's current state, which may already include a later replace.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": {
        description: `Invalid multipart body, accessType on replace, name, or UTF-8. An invalid name uses the same NFC, trim, and control-character rule as upload and is code \`INVALID_REQUEST\` with message \`${ARTIFACT_NAME_MESSAGE}\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": {
        description: "Unknown artifact, or the caller is not the owner. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Another replace finished first. Code `CONTENT_CONFLICT`.",
        schemaName: "ApiError"
      },
      "413": { description: "The file is larger than 10 MiB. Code `FILE_TOO_LARGE`.", schemaName: "ApiError" },
      "415": { description: "The file is not `.html`, `.htm`, `.md`, or `.markdown`. Code `UNSUPPORTED_FILE_TYPE`.", schemaName: "ApiError" },
      "500": {
        description:
          "The replace commit threw after the object was written. The new bytes, and the name when this request sent one, may already be live. GET the artifact before retrying. Code `INTERNAL_ERROR`.",
        schemaName: "ApiError"
      },
      "503": {
        description: "Object storage failed before the row was updated. Code `STORAGE_UNAVAILABLE`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "shareArtifactWithOrganization",
    method: "patch",
    path: "/api/v1/artifacts/{id}",
    tags: ["Artifacts"],
    summary: "Share a private artifact with the confirmed organization",
    description:
      "Owner only. JSON body `{ \"accessType\": \"org_shared\", \"organizationId\": \"<current organization id>\" }` switches a private artifact to `org_shared` and sets `organizationId` to that id. A folder that still fits that organization and access keeps `folderId`. A folder that does not, including one left behind when a session share moves the artifact to another organization, is cleared to null in the same transaction. An org_shared artifact that stays in the creator's private folder is still listed in that folder for the creator. Another member sees `folderId` null and finds the artifact at the organization root. The id must be the caller's current membership. The only explicit row lock is the artifact. The organization foreign-key check takes an implicit KEY SHARE lock on the organization row. The update does not lock the user, the session, or membership rows. It re-checks membership and, for a session, that the session is still present and unexpired, in the conditional UPDATE. That statement is the linearization point. A different current organization at that snapshot is `409 ORGANIZATION_CHANGED` and does not write. A membership removal, organization deletion, active-organization change, or session revocation that commits before the statement reads its rows returns 409, 400, or `401 UNAUTHENTICATED` with no write. An authorization change that commits after that snapshot can land before the transaction commits and does not cancel the share. A deadlock, serialization failure, or lock timeout retries once and then returns `409 ORGANIZATION_CHANGED` with no write. About 16 seconds is the budget for those two attempts, not a deadline for this endpoint. The update matches the id, the creator, and `accessType` private, so concurrent requests leave one organization-shared row. An artifact that is already `org_shared` returns 200 and does not change its organization, share token, or share password, for any confirmed organizationId and whether or not the caller has a current organization. This route does not create or remove a public share, and it does not change an organization-shared artifact back to private. Cookie-authenticated writes need Origin or Referer to be WEB_ORIGIN or PUBLIC_BASE_URL.",
    security: "owner",
    pathParameters: [artifactIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "Share the artifact with the organization the caller confirmed. That id must be the current membership.",
      schema: shareWithOrganizationRequestSchema,
      schemaName: "ShareWithOrganizationRequest"
    },
    responses: {
      "200": {
        description: "The artifact is org_shared. A repeat request for an artifact that is already org_shared returns it without writing, for any confirmed organizationId.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": {
        description: `This route shares a private artifact with the confirmed organization. A JSON array, and a JSON object with any other shape, including accessType private or a missing organizationId, is \`400 INVALID_REQUEST\` with message \`${SHARE_WITH_ORGANIZATION_REQUEST_MESSAGE}\` Malformed JSON, null, and JSON primitives are \`400 INVALID_REQUEST\` with message \`The request is invalid.\` A body whose media type is not application/json is \`400 INVALID_REQUEST\` with message \`Send JSON with Content-Type application/json.\` A private artifact and no current organization is \`400 ORGANIZATION_REQUIRED\` and the row stays private. An id that is not a UUID is also \`400 INVALID_REQUEST\`.`,
        schemaName: "ApiError"
      },
      "401": {
        description: "Missing credentials, or a session that was revoked or expired before the conditional update read it. Code `UNAUTHENTICATED`. The artifact is not written. A revocation that commits after that snapshot does not cancel a share the statement already accepted.",
        schemaName: "ApiError"
      },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": {
        description: "Unknown artifact, or the caller is not the owner. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "The artifact is still private and organizationId is not the caller's current membership when the conditional update reads, or a deadlock, serialization failure, or lock timeout persisted after one retry. Code `ORGANIZATION_CHANGED`. The artifact is not written. An authorization change that commits after that snapshot does not produce this response and does not undo the share. About 16 seconds is the budget for the two attempts, not an endpoint deadline.",
        schemaName: "ApiError"
      },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "renameArtifact",
    method: "patch",
    path: "/api/v1/artifacts/{id}/name",
    tags: ["Artifacts"],
    summary: "Rename an artifact",
    description:
      "Owner only. Changes the library name and leaves the HTML object, content revision, folder, access, organization, and share columns unchanged. The creator is the only caller who can rename. Organization role is not consulted, so an organization admin who did not create the artifact cannot rename it. A missing id and a caller who is not the creator, including a member who can read an org_shared artifact, return the same 404 as an unknown id. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [artifactIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The new library name. This route does not change access or content, and it cannot clear a name.",
      schema: renameArtifactRequestSchema,
      schemaName: "RenameArtifactRequest"
    },
    responses: {
      "200": {
        description: "The same artifact with the new name.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": {
        description: `The rename body must be { "name": "<library name>" } and nothing else. An invalid name is NFC-normalized, then rejected when it contains U+0000–U+001F, U+007F–U+009F, U+2028, or U+2029 before trimming, or when the trimmed value is not 1 to 120 Unicode code points. That response is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_NAME_MESSAGE}\` A JSON array or any other object shape is \`400 INVALID_REQUEST\` with message \`${RENAME_ARTIFACT_REQUEST_MESSAGE}\` Malformed JSON, null, and JSON primitives are \`400 INVALID_REQUEST\` with message \`The request is invalid.\` A body whose media type is not application/json is \`400 INVALID_REQUEST\` with message \`Send JSON with Content-Type application/json.\` A path id that fails UUID validation is also \`400 INVALID_REQUEST\`. A body larger than 102,400 bytes is \`413 FILE_TOO_LARGE\` with message \`The request is too large.\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": {
        description:
          "Unknown artifact, or the caller is not the owner. An organization admin or another member who can read the artifact gets this same body. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "updateArtifactType",
    method: "patch",
    path: "/api/v1/artifacts/{id}/type",
    tags: ["Artifacts"],
    summary: "Change an artifact's type",
    description:
      "Owner only. Changes the artifact type and leaves the HTML object, content revision, name, folder, access, organization, and share columns unchanged. tech_spec is HTML a coding agent should retrieve as context: specs, design docs, and implementation plans. general is the default and is usually not that context, such as a document for a QA or marketing person. The creator is the only caller who can change the type. Organization role is not consulted, so an organization admin who did not create the artifact cannot change it. A missing id and a caller who is not the creator, including a member who can read an org_shared artifact, return the same 404 as an unknown id. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [artifactIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The artifact type. This route does not change name, access, or content.",
      schema: updateArtifactTypeRequestSchema,
      schemaName: "UpdateArtifactTypeRequest"
    },
    responses: {
      "200": {
        description: "The same artifact with the new type.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": {
        description: `The body must be { "type": "tech_spec" } or { "type": "general" } and nothing else. An unknown type is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_TYPE_MESSAGE}\` Any other object shape is \`400 INVALID_REQUEST\` with message \`${UPDATE_ARTIFACT_TYPE_REQUEST_MESSAGE}\` Malformed JSON, null, and JSON primitives are \`400 INVALID_REQUEST\` with message \`The request is invalid.\` A body whose media type is not application/json is \`400 INVALID_REQUEST\` with message \`Send JSON with Content-Type application/json.\` A path id that fails UUID validation is also \`400 INVALID_REQUEST\`. A body larger than 102,400 bytes is \`413 FILE_TOO_LARGE\` with message \`The request is too large.\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": {
        description:
          "Unknown artifact, or the caller is not the owner. An organization admin or another member who can read the artifact gets this same body. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "deleteArtifact",
    method: "delete",
    path: "/api/v1/artifacts/{id}",
    tags: ["Artifacts"],
    summary: "Delete an artifact",
    description:
      "Deletes the artifact row and its current object. An unclaimed row can be deleted by its creator, acting in that artifact's organization, while they are still a member. That write claims the row, makes it private, and clears the share token, share token hash, and password hash. A claim is final: nothing clears it. The object for that revision is removed only after the claim. A missing object still deletes the row. A storage error keeps the claim and returns `503 STORAGE_UNAVAILABLE`, including when the follow-up read of the row fails. Retry DELETE. An owner of the artifact's organization, or the creator acting in that organization, finishes a claimed row with the same DELETE. The caller's active organization is the session's or the API key's, and that check is in the statement that deletes the row. A former creator whose active organization is different, and any other caller, gets the same `404 ARTIFACT_NOT_FOUND` as an unknown id. The row is not reopened. If the caller was allowed to delete the row and it is already gone, this request is `204`. A caller who is not an owner of that organization and is not the row's creator gets `404`, including when the row disappears during the request. A replace that commits before the claim is tried again, up to eight times, and then `409 CONTENT_CONFLICT`. Owners list claimed rows with `GET /api/v1/artifacts?state=deletion_pending`. Older objects left behind by a failed content replace are not swept. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [artifactIdParam],
    responses: {
      "204": {
        description: "The artifact row and its current object are gone. The same response is returned when another delete already removed the row. The response has no body."
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": {
        description:
          "Unknown artifact, a caller who cannot delete it, or a caller whose active organization is not the artifact's. An owner can finish a claimed row in that organization. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Concurrent content replaces prevented deletion after eight attempts. Code `CONTENT_CONFLICT`. Retry DELETE.",
        schemaName: "ApiError"
      },
      "500": {
        description:
          "The row delete failed after the current object was removed. Retry the delete. A missing object is treated as already removed. Code `INTERNAL_ERROR`.",
        schemaName: "ApiError"
      },
      "503": {
        description:
          "Object storage failed before the row was deleted. Code `STORAGE_UNAVAILABLE`. The row is kept. The object may already be gone, so retry DELETE.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "listArtifacts",
    method: "get",
    path: "/api/v1/artifacts",
    tags: ["Artifacts"],
    summary: "List artifacts for the caller",
    description:
      "`view=mine` (default) is artifacts the caller created. A session lists those artifacts in every organization. An API key lists only the ones that already belong to the key's organization. `view=org` is org_shared artifacts in the caller's current organization, including other creators. For an API key that organization is the key's. Claimed rows are omitted from both views. `state=deletion_pending` lists claimed artifacts in the caller's active organization and ignores `view` and `folder`. Only an owner of that organization can call it. A member is `403 FORBIDDEN`. Optional `type` is `tech_spec` or `general` and keeps only that type. Omit `type` to return every type. Optional `folder` is a folder id or `root`. Omit `folder` and the list stays flat, with every matching artifact. `folder=root` keeps artifacts whose visible folder is the root. `folder=<id>` keeps artifacts visibly filed in that folder and is `404 FOLDER_NOT_FOUND` when the caller cannot read it. `folderId` on each item is null when the caller cannot read that folder. The creator of the artifact always receives the stored id. An org_shared artifact left in the creator's private folder is in that folder for the creator and at the organization root for other members. An unknown type is `400 INVALID_REQUEST` with message `type must be tech_spec or general.` An unknown `state` is `400 INVALID_REQUEST` with message `state must be deletion_pending.` A caller with no organization is `403 ORGANIZATION_SETUP_REQUIRED`. Several memberships and no active organization is `409 ORGANIZATION_SELECTION_REQUIRED`. Sorted by createdAt descending, then id descending. The whole list is returned.",
    security: "sessionOrApiKey",
    queryParameters: [
      {
        name: "view",
        required: false,
        description: "`mine` or `org`. Defaults to `mine`.",
        schema: artifactViewSchema
      },
      {
        name: "state",
        required: false,
        description: "`deletion_pending` lists claimed artifacts for an owner of the caller's active organization. Omit it for the normal library list.",
        schema: artifactListStateSchema
      },
      {
        name: "type",
        required: false,
        description: "`tech_spec` or `general`. Omit it to return every type.",
        schema: artifactTypeSchema
      },
      {
        name: "folder",
        required: false,
        description: "A folder UUID, compared without regard to letter case, or `root` for artifacts whose visible folder is the root. Omit it for a flat list.",
        schema: artifactFolderQuerySchema
      }
    ],
    responses: {
      "200": {
        description: "Matching artifacts.",
        schema: artifactListEnvelopeSchema,
        schemaName: "ArtifactListEnvelope"
      },
      "400": { description: "Invalid view, type, or state. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. `state=deletion_pending` for a caller who is not an owner is `FORBIDDEN`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "getArtifact",
    method: "get",
    path: "/api/v1/artifacts/{id}",
    tags: ["Artifacts"],
    summary: "Get artifact metadata",
    description:
      "Owner and, for org_shared artifacts, organization members can read this. `folderId` is the stored folder for the creator. It is null when another caller cannot read that folder, including an org_shared artifact that remains in the creator's private folder. Missing credentials, an invalid key, and anyone who cannot read the artifact get the same 404 as an unknown id. This route does not return 401. An authenticated caller with no organization gets `403 ORGANIZATION_SETUP_REQUIRED` before the artifact is loaded. A session-authenticated response may append `?access=` on `contentUrl` so the sandboxed iframe can load the viewer HTML without cookies. Stored Markdown also adds `format=html` so that URL is rendered HTML. The grant is tied to that session and the current content revision. API-key responses omit that grant.",
    security: "sessionOrApiKey",
    pathParameters: [artifactIdParam],
    responses: {
      "200": {
        description: "Artifact metadata, including whether a public share is active.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": { description: "The id is not a UUID. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "404": {
        description: "Unknown or unreadable artifact, including missing or invalid credentials. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "getArtifactContent",
    method: "get",
    path: "/api/v1/artifacts/{id}/content",
    tags: ["Artifacts"],
    summary: "Download artifact content",
    description:
      "Omitted `format` returns the stored bytes: `text/html` for an HTML artifact and `text/markdown` for a Markdown artifact. For stored HTML, `format=html` is those bytes and `format=markdown` converts them on a worker. That conversion is not saved. For stored Markdown, `format=markdown` is the stored bytes and `format=html` is sanitized HTML rendered on a worker for the viewer. `Accept` does not choose the format. Optional `presentation=viewer` rewrites links in stored HTML for the viewer iframe and leaves a download without that query unchanged. Rendered Markdown already rewrites links and ignores `presentation`. Optional `access` is a short-lived HMAC grant. It authenticates stored HTML, rendered HTML of a Markdown artifact, and stored Markdown. It does not authenticate HTML-to-Markdown conversion. A present Authorization or x-api-key header disables the grant. Missing credentials without a valid grant are the same 404 as an unknown id.",
    security: "sessionOrApiKeyOrContentGrant",
    pathParameters: [artifactIdParam],
    queryParameters: [
      {
        name: "format",
        required: false,
        description: "`html` or `markdown`. Omitted means the stored bytes.",
        schema: contentFormatSchema
      },
      {
        name: "access",
        required: false,
        description: "Viewer content grant. At most five minutes. Authenticates stored HTML, rendered HTML of stored Markdown, and stored Markdown. HTML-to-Markdown conversion ignores it. Ignored when a credential header is present. A valid grant returns 200 with no cookie or bearer key.",
        schema: z.string().min(1)
      },
      {
        name: "presentation",
        required: false,
        description: "`viewer` rewrites links in stored HTML for the sandboxed iframe. Omit it to receive the stored bytes. Ignored for Markdown bytes and for rendered Markdown. HTML nested too deeply, or with too many elements, is `422 CONTENT_TOO_COMPLEX` and is not served with popup tokens.",
        schema: z.literal("viewer")
      }
    ],
    responses: {
      "200": {
        description: "HTML (`text/html`) or Markdown (`text/markdown`) bytes with charset=utf-8.",
        contentTypes: ["text/html", "text/markdown"]
      },
      "400": { description: "Invalid format or UTF-8. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "404": {
        description: "Unknown or unreadable artifact, including missing credentials without a valid `access` grant. Code `ARTIFACT_NOT_FOUND`.",
        schemaName: "ApiError"
      },
      "413": {
        description: "Stored HTML exceeds the Markdown input limit. Code `CONTENT_TOO_LARGE`.",
        schemaName: "ApiError"
      },
      "422": { description: "Conversion, Markdown render, or viewer HTML rewrite limits exceeded. Code `CONTENT_TOO_COMPLEX`.", schemaName: "ApiError" },
      "503": {
        description:
          "Object storage failed (`STORAGE_UNAVAILABLE`), the HTML-to-Markdown pool is full (`CONVERSION_UNAVAILABLE`), the Markdown render pool is full (`RENDER_UNAVAILABLE`), or the viewer HTML rewrite pool is full (`RENDER_UNAVAILABLE`). None of these set Retry-After.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "moveArtifact",
    method: "patch",
    path: "/api/v1/artifacts/{id}/folder",
    tags: ["Artifacts"],
    summary: "Move an artifact into a folder or to the root",
    description:
      "Creator only, and only within the artifact's organization. JSON body `{ \"folderId\": \"<folder id>\" }` files the artifact in that folder. `{ \"folderId\": null }` moves it to the root. A private artifact can live only in the creator's private folder or at the root. An org_shared artifact can live in an org_shared folder in that organization, in the creator's private folder, or at the root. This changes `artifact.folder_id` only. The object key, bytes, name, type, access, and share are left unchanged. An unknown folder, or a folder the creator cannot read, is `404 FOLDER_NOT_FOUND`. A readable folder the placement rules reject is `400 INVALID_REQUEST`. A caller who is not the creator gets `404 ARTIFACT_NOT_FOUND`. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [artifactIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The destination folder, or null for the root.",
      schema: moveArtifactRequestSchema,
      schemaName: "MoveArtifactRequest"
    },
    responses: {
      "200": {
        description: "The artifact with its visible folderId. The creator receives the stored id.",
        schema: artifactEnvelopeSchema,
        schemaName: "ArtifactEnvelope"
      },
      "400": {
        description: `The body must be { "folderId": "<folder id>" } or { "folderId": null } and nothing else. A readable folder the placement rules reject is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_FOLDER_MESSAGE}\` A JSON array or any other object shape is \`400 INVALID_REQUEST\` with message \`${MOVE_ARTIFACT_REQUEST_MESSAGE}\` Malformed JSON, null, and JSON primitives are \`400 INVALID_REQUEST\` with message \`The request is invalid.\` A body whose media type is not application/json is \`400 INVALID_REQUEST\` with message \`Send JSON with Content-Type application/json.\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": {
        description: "Unknown artifact, a caller who is not the creator (`ARTIFACT_NOT_FOUND`), or an unknown or unreadable folder (`FOLDER_NOT_FOUND`).",
        schemaName: "ApiError"
      },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "createFolder",
    method: "post",
    path: "/api/v1/folders",
    tags: ["Folders"],
    summary: "Create a folder",
    description:
      "Creates a private or org_shared folder in the caller's current organization. `accessType` defaults to `private`. `parentId` null or omitted is the root of that access scope. A folder nests only under a parent in the same organization with the same access type. A folder at the root is depth 1. Depth greater than 5 is `400 INVALID_REQUEST`. The 201st folder in an organization is `400 FOLDER_LIMIT`. Private and org_shared folders count together. Sibling names are unique case-insensitively in that scope. A private name and an org_shared name may match. A duplicate is `409 FOLDER_NAME_TAKEN`. The name is one line of 1 to 120 characters. The response is the whole folder list's shape for one folder. Cookie-authenticated writes need an allowed Origin.",
    security: "sessionOrApiKey",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "Folder name, optional access type, and optional parent.",
      schema: createFolderRequestSchema,
      schemaName: "CreateFolderRequest"
    },
    responses: {
      "201": {
        description: "The new folder.",
        schema: folderEnvelopeSchema,
        schemaName: "FolderEnvelope"
      },
      "400": {
        description: `Invalid name, access type, parent, depth, or the organization folder cap. Depth and a parent in a different organization or access scope are \`400 INVALID_REQUEST\`. The 201st folder is \`400 FOLDER_LIMIT\`. An invalid name is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_NAME_MESSAGE}\` A JSON array or any other object shape is \`400 INVALID_REQUEST\` with message \`${CREATE_FOLDER_REQUEST_MESSAGE}\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": { description: "The parent folder is unknown or not readable. Code `FOLDER_NOT_FOUND`.", schemaName: "ApiError" },
      "409": { description: "A sibling in the same access scope already has that name, ignoring case. Code `FOLDER_NAME_TAKEN`.", schemaName: "ApiError" },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "listFolders",
    method: "get",
    path: "/api/v1/folders",
    tags: ["Folders"],
    summary: "List folders for the caller",
    description:
      "`view=mine` (default) is folders the caller created. A session lists those folders in every organization. An API key lists only folders in the key's organization. `view=org` is org_shared folders in the caller's current organization, including other creators. The list is not paginated. Sorted by createdAt descending, then id descending.",
    security: "sessionOrApiKey",
    queryParameters: [
      {
        name: "view",
        required: false,
        description: "`mine` or `org`. Defaults to `mine`.",
        schema: artifactViewSchema
      }
    ],
    responses: {
      "200": {
        description: "Matching folders.",
        schema: folderListEnvelopeSchema,
        schemaName: "FolderListEnvelope"
      },
      "400": { description: "Invalid view. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "Authenticated, with no organization membership. Code `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "renameFolder",
    method: "patch",
    path: "/api/v1/folders/{id}/name",
    tags: ["Folders"],
    summary: "Rename a folder",
    description:
      "Creator only. Changes the name and leaves the parent, access, and organization unchanged. A sibling in the same scope with that name, ignoring case, is `409 FOLDER_NAME_TAKEN`. A caller who is not the creator gets the same `404 FOLDER_NOT_FOUND` as an unknown id. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [folderIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The new folder name.",
      schema: renameFolderRequestSchema,
      schemaName: "RenameFolderRequest"
    },
    responses: {
      "200": {
        description: "The folder with the new name.",
        schema: folderEnvelopeSchema,
        schemaName: "FolderEnvelope"
      },
      "400": {
        description: `The body must be { "name": "<folder name>" } and nothing else. An invalid name is \`400 INVALID_REQUEST\` with message \`${ARTIFACT_NAME_MESSAGE}\` Any other object shape is \`400 INVALID_REQUEST\` with message \`${RENAME_FOLDER_REQUEST_MESSAGE}\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": { description: "Unknown folder, or the caller is not the creator. Code `FOLDER_NOT_FOUND`.", schemaName: "ApiError" },
      "409": { description: "A sibling in the same access scope already has that name, ignoring case. Code `FOLDER_NAME_TAKEN`.", schemaName: "ApiError" },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "moveFolder",
    method: "patch",
    path: "/api/v1/folders/{id}/parent",
    tags: ["Folders"],
    summary: "Move a folder under a parent or to the root",
    description:
      "Creator only. `{ \"parentId\": \"<folder id>\" }` nests the folder under that parent. `{ \"parentId\": null }` moves it to the root of its access scope. The parent must be in the same organization and have the same access type. A move that would make the folder contain itself, or that would nest any folder in the subtree deeper than 5, is `400 INVALID_REQUEST`. A name collision with a sibling at the destination is `409 FOLDER_NAME_TAKEN`. Artifacts filed in the folder stay filed in it. Object keys are not changed. A caller who is not the creator gets `404 FOLDER_NOT_FOUND`. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [folderIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The new parent, or null for the root.",
      schema: moveFolderRequestSchema,
      schemaName: "MoveFolderRequest"
    },
    responses: {
      "200": {
        description: "The folder with its new parentId.",
        schema: folderEnvelopeSchema,
        schemaName: "FolderEnvelope"
      },
      "400": {
        description: `The body must be { "parentId": "<folder id>" } or { "parentId": null }. A cycle or a depth greater than 5 is \`400 INVALID_REQUEST\`. A parent in another organization or with a different access type is \`400 INVALID_REQUEST\`. Any other object shape is \`400 INVALID_REQUEST\` with message \`${MOVE_FOLDER_REQUEST_MESSAGE}\``,
        schemaName: "ApiError"
      },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": { description: "Unknown folder, a caller who is not the creator, or an unknown or unreadable parent. Code `FOLDER_NOT_FOUND`.", schemaName: "ApiError" },
      "409": { description: "A sibling under the destination already has that name, ignoring case. Code `FOLDER_NAME_TAKEN`.", schemaName: "ApiError" },
      "413": {
        description: "The JSON body is larger than 102,400 bytes. Code `FILE_TOO_LARGE` with message `The request is too large.`",
        schemaName: "ApiError"
      },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "deleteFolder",
    method: "delete",
    path: "/api/v1/folders/{id}",
    tags: ["Folders"],
    summary: "Delete an empty folder",
    description:
      "Creator only. Deletes the folder when it has no child folders and no artifacts. A folder that still contains either is `409 FOLDER_NOT_EMPTY`. Nothing is cascaded and no artifact is moved to the root. A caller who is not the creator gets the same `404 FOLDER_NOT_FOUND` as an unknown id. Cookie-authenticated writes need an allowed Origin.",
    security: "owner",
    pathParameters: [folderIdParam],
    responses: {
      "204": { description: "The empty folder is gone. The response has no body." },
      "401": { description: "Missing credentials. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": { description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from a disallowed origin is `FORBIDDEN`.", schemaName: "ApiError" },
      "404": { description: "Unknown folder, or the caller is not the creator. Code `FOLDER_NOT_FOUND`.", schemaName: "ApiError" },
      "409": { description: "The folder still contains a child folder or an artifact. Code `FOLDER_NOT_EMPTY`.", schemaName: "ApiError" },
      "500": apiErrorResponse
    }
  },
  {
    operationId: "getArtifactShare",
    method: "get",
    path: "/api/v1/artifacts/{id}/share",
    tags: ["Shares"],
    summary: "Read the owner share state",
    description:
      "Only the creator can read the share. Other members who can read an org_shared artifact get the same 404 as a missing id. When the stored token cannot be decrypted with the current key, the response is `{ shared: false, shareUrl: null }`.",
    security: "owner",
    pathParameters: [artifactIdParam],
    responses: {
      "200": {
        description: "Whether the artifact is shared, the public URL when it is, and password state.",
        schema: shareEnvelopeSchema,
        schemaName: "ShareEnvelope"
      },
      ...ownerShareReadErrors
    }
  },
  {
    operationId: "createArtifactShare",
    method: "post",
    path: "/api/v1/artifacts/{id}/share",
    tags: ["Shares"],
    summary: "Create or update a public share",
    description:
      "Creates a public link, or returns the existing one while the current key can still read the token. The folder is left unchanged. An optional JSON body `{ password }` sets or replaces the link password. Omitting the password keeps the current one. Passwords are 10 to 128 NFC characters, at least four distinct characters, not all whitespace, and not on the bundled common-password list. Repeating the request without a password returns the same link. Cookie writes require an allowed Origin.",
    security: "owner",
    pathParameters: [artifactIdParam],
    requestBody: {
      contentType: "application/json",
      required: false,
      description: "Optional `{ password }`. No body keeps the current password.",
      schema: createShareRequestSchema,
      schemaName: "CreateShareRequest"
    },
    responses: {
      "200": {
        description: "The public link and whether it is password protected.",
        schema: shareEnvelopeSchema,
        schemaName: "ShareEnvelope"
      },
      ...ownerShareWriteErrors,
      "403": {
        description: "No organization membership is `ORGANIZATION_SETUP_REQUIRED`. A cookie write from an origin that is not allowed is `FORBIDDEN`. A suspended organization is 403 `ACCESS_SUSPENDED`, and 503 `ACCESS_CHECK_UNAVAILABLE` when access cannot be checked. The organization's limit can block the action with `LIMIT_REACHED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "revokeArtifactShare",
    method: "delete",
    path: "/api/v1/artifacts/{id}/share",
    tags: ["Shares"],
    summary: "Revoke the public share",
    description: "Clears the share token and the password. The folder is left unchanged. The previous URL becomes the same 404 as a missing artifact.",
    security: "owner",
    pathParameters: [artifactIdParam],
    responses: {
      "200": {
        description: "`shared` is false and `shareUrl` is null.",
        schema: shareEnvelopeSchema,
        schemaName: "ShareEnvelope"
      },
      ...ownerShareWriteErrors
    }
  },
  {
    operationId: "removeArtifactSharePassword",
    method: "delete",
    path: "/api/v1/artifacts/{id}/share/password",
    tags: ["Shares"],
    summary: "Remove the password from a shared link",
    description:
      "When the artifact is shared, the share URL stays the same, `passwordProtected` becomes false, and existing unlock grants become invalid. When the artifact is not shared, the response is `{ shared: false, shareUrl: null, passwordProtected: false }`.",
    security: "owner",
    pathParameters: [artifactIdParam],
    responses: {
      "200": {
        description:
          "The current share state. A shared artifact stays shared without a password. An unshared artifact stays unshared.",
        schema: shareEnvelopeSchema,
        schemaName: "ShareEnvelope"
      },
      ...ownerShareWriteErrors
    }
  },
  {
    operationId: "getPublicArtifact",
    method: "get",
    path: "/api/v1/public/artifacts/{id}/{token}",
    tags: ["Public"],
    summary: "Read a public share",
    description:
      "No session. The response omits creator, organization, access type, and the share URL. An inactive, unknown, or revoked token is `404 ARTIFACT_NOT_FOUND` and does not say whether the artifact exists. A password-protected share without a valid `X-Factrove-Share-Grant` is `401 PASSWORD_REQUIRED`. The view allowance is charged per visitor address before the link lookup and password check, so a 401 or 404 still consumes it. IPv6 addresses share a /64. A charge grants two companion content loads for 30 seconds. View units are limited to 60 per 60 seconds per client address, in memory on each API process. A content request without a remaining companion charges another view unit before its own lookup. That 429 does not include Retry-After. Responses send Referrer-Policy: no-referrer and X-Robots-Tag: noindex.",
    security: "none",
    pathParameters: [artifactIdParam, shareTokenParam],
    headerParameters: [
      {
        name: SHARE_GRANT_HEADER,
        required: false,
        description:
          "Unlock grant from POST /unlock. Never a cookie and never part of a URL. The HTTP header is `X-Factrove-Share-Grant`."
      }
    ],
    responses: {
      "200": {
        description: "Public artifact metadata. `contentUrl` may include a short-lived `ticket` query after a grant.",
        schema: publicArtifactEnvelopeSchema,
        schemaName: "PublicArtifactEnvelope"
      },
      "401": {
        description: "The link needs a password and the grant is missing or invalid. Code `PASSWORD_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "The link is not active. Code `ARTIFACT_NOT_FOUND`.", schemaName: "ApiError" },
      "403": {
        description: "The link's organization is suspended: `ACCESS_SUSPENDED` with the organization's notice, or `This link isn't available right now.`, and no artifact data.",
        schemaName: "ApiError"
      },
      "429": {
        description:
          "The visitor view allowance is already spent, including when the response would have been 401 or 404. Code `RATE_LIMITED`. No Retry-After. Charged per address before lookup. IPv6 addresses share a /64.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "unlockPublicArtifact",
    method: "post",
    path: "/api/v1/public/artifacts/{id}/{token}/unlock",
    tags: ["Public"],
    summary: "Unlock a password-protected share",
    description:
      "No session. JSON `{ password }`. A matching password returns `{ grant: { token, expiresAt } }` valid for 15 minutes. A link with no password returns `{ grant: null }`. A wrong password is `401 PASSWORD_INCORRECT`. An inactive link is `404 ARTIFACT_NOT_FOUND`. A missing or non-JSON body is `400 INVALID_REQUEST` before any password throttle is charged. Client failures allow 10 per 10 minutes. Share failures allow 30 per 10 minutes, charged only after a wrong password. An exhausted share is `429 RATE_LIMITED` with `Retry-After` and no hash verification. A saturated Argon2 gate, or a share whose remaining slots are all in flight, is `503 UNLOCK_UNAVAILABLE` with `Retry-After`. This route ignores a leftover session cookie and does not apply the cookie origin guard.",
    security: "none",
    pathParameters: [artifactIdParam, shareTokenParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The link password.",
      schema: publicUnlockRequestSchema,
      schemaName: "PublicUnlockRequest"
    },
    responses: {
      "200": {
        description: "A grant for a protected link, or null when the link has no password.",
        schema: publicUnlockEnvelopeSchema,
        schemaName: "PublicUnlockEnvelope"
      },
      "400": { description: "Missing or non-JSON body. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": {
        description: "Wrong password. Code `PASSWORD_INCORRECT`.",
        schemaName: "ApiError"
      },
      "404": { description: "The link is not active. Code `ARTIFACT_NOT_FOUND`.", schemaName: "ApiError" },
      "403": {
        description: "The link's organization is suspended: `ACCESS_SUSPENDED` with the organization's notice, or `This link isn't available right now.`, and no artifact data.",
        schemaName: "ApiError"
      },
      "429": {
        description:
          "Too many password attempts for this client or this share. Code `RATE_LIMITED`. Every password-throttle 429 sends Retry-After. Counters are in memory on each API process.",
        schemaName: "ApiError",
        headers: [retryAfterHeader]
      },
      "503": {
        description: "Password verification is busy, or organization access could not be checked. Codes `UNLOCK_UNAVAILABLE` and `ACCESS_CHECK_UNAVAILABLE`. `UNLOCK_UNAVAILABLE` includes Retry-After.",
        schemaName: "ApiError",
        headers: [retryAfterHeader]
      }
    }
  },
  {
    operationId: "getPublicArtifactContent",
    method: "get",
    path: "/api/v1/public/artifacts/{id}/{token}/content",
    tags: ["Public"],
    summary: "Download public share content",
    description:
      "No session. Omitted `format` returns the stored bytes. `format=html` returns stored HTML, or sanitized HTML rendered from stored Markdown. `format=markdown` returns stored Markdown. It does not convert stored HTML. Optional `presentation=viewer` rewrites links in stored HTML for the viewer iframe. Rendered Markdown already rewrites links and ignores `presentation`. A password-protected link needs a `ticket` query minted on a granted detail response. The ticket lasts 60 seconds and is honored at most 3 times per API process. Content on a protected link without a valid ticket is `401 PASSWORD_REQUIRED`. A Markdown artifact's public `contentUrl` includes `format=html` so the share page can frame rendered HTML. Reverse proxies should not log `?ticket=`.",
    security: "none",
    pathParameters: [artifactIdParam, shareTokenParam],
    queryParameters: [
      {
        name: "ticket",
        required: false,
        description: "Short-lived content ticket for a password-protected link. Not used on an open link.",
        schema: z.string().min(1)
      },
      {
        name: "format",
        required: false,
        description: "`html` or `markdown`. Omitted means the stored bytes. `markdown` is stored Markdown only.",
        schema: contentFormatSchema
      },
      {
        name: "presentation",
        required: false,
        description: "`viewer` rewrites links in stored HTML for the sandboxed iframe. Omit it to receive the stored bytes. Ignored for stored Markdown and for rendered Markdown. HTML nested too deeply, or with too many elements, is `422 CONTENT_TOO_COMPLEX` and is not served with popup tokens.",
        schema: z.literal("viewer")
      }
    ],
    responses: {
      "200": {
        description: "Stored HTML, rendered Markdown as HTML, or stored Markdown bytes.",
        contentTypes: ["text/html", "text/markdown"]
      },
      "401": {
        description: "Protected content without a valid ticket. Code `PASSWORD_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "The link is not active. Code `ARTIFACT_NOT_FOUND`.", schemaName: "ApiError" },
      "403": {
        description: "The link's organization is suspended: `ACCESS_SUSPENDED` with the organization's notice, or `This link isn't available right now.`, and no artifact data.",
        schemaName: "ApiError"
      },
      "429": {
        description:
          "The visitor view allowance is already spent, including when the link is missing or the ticket check would fail. Code `RATE_LIMITED`. No Retry-After. Charged per address before lookup, unless a companion grant from a recent detail remains. IPv6 addresses share a /64.",
        schemaName: "ApiError"
      },
      "400": {
        description: "Invalid format, or `format=markdown` on a public HTML artifact. Code `INVALID_REQUEST`.",
        schemaName: "ApiError"
      },
      "422": { description: "Markdown render or viewer HTML rewrite limits exceeded. Code `CONTENT_TOO_COMPLEX`.", schemaName: "ApiError" },
      "503": {
        description: "Object storage failed (`STORAGE_UNAVAILABLE`), the Markdown render pool is full (`RENDER_UNAVAILABLE`), or the viewer HTML rewrite pool is full (`RENDER_UNAVAILABLE`). None of these set Retry-After.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "listOrganizationMembers",
    method: "get",
    path: "/api/v1/organization/members",
    tags: ["Organization"],
    summary: "List members and pending invitations",
    description:
      "Session cookie only. An API key is rejected. The organization is the caller's current membership, never a client-supplied id. Any member can call it. `caller` is that membership. Each member has id, name, email, and role. Results are ordered by joined date ascending, then id ascending. `limit` defaults to " +
      String(INVITATION_LIST_DEFAULT_LIMIT) +
      " and is at most " +
      String(INVITATION_LIST_MAX_LIMIT) +
      ". `cursor` is the id of the last member from the previous page. An unknown cursor in this organization is `400 INVALID_REQUEST`. `invitations` lists pending invitations that have not reached `expiresAt`, newest first, at most " +
      String(INVITATION_LIST_MAX_LIMIT) +
      ". An owner receives that list. A member who is not an owner receives an empty list. The secret and its hash are omitted. A session with no organization is `403 ORGANIZATION_SETUP_REQUIRED`.",
    security: "session",
    queryParameters: [
      {
        name: "limit",
        required: false,
        description: `Page size from 1 to ${INVITATION_LIST_MAX_LIMIT}. Default ${INVITATION_LIST_DEFAULT_LIMIT}.`,
        schema: z.string()
      },
      {
        name: "cursor",
        required: false,
        description: "Member id of the last item on the previous page.",
        schema: z.string().min(1).max(200)
      }
    ],
    responses: {
      "200": {
        description: "One page of members, plus pending invitations for an owner. `nextCursor` is null on the last page.",
        schema: organizationMemberListSchema,
        schemaName: "OrganizationMemberList"
      },
      "400": { description: "The limit or cursor is not valid. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller has no organization. Code `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Several memberships and no active organization. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "previewMemberRemoval",
    method: "get",
    path: "/api/v1/organization/members/{id}/removal-preview",
    tags: ["Organization"],
    summary: "Preview removing a member",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. The organization is the caller's membership, never a client-supplied id. The response is the member's name, artifact counts (total, private, shared with the organization, and how many have a public link), and `version`, a fingerprint of those artifact ids together with each artifact's access and whether it has a public link. The counts and the fingerprint come from the same read. It does not write. The delete sends that `version` back. An unknown id and an id from another organization are `404 MEMBER_NOT_FOUND`. Removing yourself, or a member whose role is owner, is `403 FORBIDDEN`. A session with no organization is `403 ORGANIZATION_SETUP_REQUIRED`.",
    security: "session",
    pathParameters: [memberIdParam],
    responses: {
      "200": {
        description: "The member can be removed. Counts are the artifacts that member created in this organization.",
        schema: memberRemovalPreviewSchema,
        schemaName: "MemberRemovalPreview"
      },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, the target is an owner, the caller is the target, or the caller has no organization. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "No member with that id in this organization. Code `MEMBER_NOT_FOUND`.", schemaName: "ApiError" },
      "409": {
        description: "Several memberships and no active organization. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "removeOrganizationMember",
    method: "delete",
    path: "/api/v1/organization/members/{id}",
    tags: ["Organization"],
    summary: "Remove a member",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. The organization and the caller's role are read from the caller's membership inside the transaction, never from the request. `artifacts` is required. `version` is required and is the fingerprint from the removal preview. A different artifact set is `409 MEMBER_CHANGED`. `transfer` moves that member's artifacts in this organization to `recipientMemberId`, who must be a current member of the same organization and not the member being removed. The recipient may be the acting owner. `privateArtifacts` is `keep_private` or `share_with_org`. Private artifacts stay private for the recipient, or all of them become shared with the organization. Artifacts that are already shared stay shared. Public links and passwords stay in place, and the new holder can revoke them. `delete` makes the artifacts private for the acting owner, clears their share token, share token hash, and password hash, and claims them in that same write. A claim is final. After commit, each claimed object is deleted and then its row. A claim that was already on a row is not replaced. A transfer leaves that row claimed, makes it private, clears its share, and links this removal's audit. The removed member's API keys for this organization stop working in that same transaction. A storage failure, or a follow-up read that fails, leaves the claim and includes `failedToDelete` and `supportEmail`, which is `EMAIL_FROM_ADDRESS`, on both delete and transfer. An owner finishes a claimed row with `DELETE /api/v1/artifacts/{id}`. Owners list them with `GET /api/v1/artifacts?state=deletion_pending`. No address is hardcoded. The membership delete, the artifact change, and an audit row commit together. Email is sent after that commit. A send failure does not undo the removal. An unknown member is `404 MEMBER_NOT_FOUND`. A member or recipient who was already removed from this organization is `409 MEMBER_CHANGED`. A recipient in another organization, the member being removed, or a missing `artifacts` choice is `400 INVALID_REQUEST`. Removing yourself or an owner is `403 FORBIDDEN`. Cookie writes require an allowed Origin.",
    security: "session",
    pathParameters: [memberIdParam],
    requestBody: {
      contentType: "application/json",
      required: true,
      description: REMOVE_MEMBER_REQUEST_MESSAGE,
      schema: removeMemberRequestSchema,
      schemaName: "RemoveMemberRequest"
    },
    responses: {
      "200": {
        description: "The member was removed. `artifacts.action` is `transfer` or `delete`. A delete reports `failedToDelete` and `supportEmail`. A transfer reports them when a claimed artifact could not be finished.",
        schema: memberRemovalResultSchema,
        schemaName: "MemberRemovalResult"
      },
      "400": { description: `Wrong JSON shape, or the recipient is not a current member of this organization. Code \`INVALID_REQUEST\`. ${REMOVE_MEMBER_REQUEST_MESSAGE}`, schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, the target is an owner, the caller is the target, the caller has no organization, or the cookie origin is not allowed. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "No member with that id in this organization. Code `MEMBER_NOT_FOUND`.", schemaName: "ApiError" },
      "409": {
        description: "The member or recipient was removed before this request committed, the artifact set changed after the preview, or a deletion claim appeared on that set. Codes `MEMBER_CHANGED` and `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "listOrganizationInvitations",
    method: "get",
    path: "/api/v1/organization/invitations",
    tags: ["Organization"],
    summary: "List invitations for the current organization",
    description:
      "Session cookie only. An API key is rejected. The organization is the caller's current membership, never a client-supplied id. Only an owner can call it. A member is `403 FORBIDDEN`. A session with no organization is `403 ORGANIZATION_SETUP_REQUIRED`. Each item has id, email, role, status, expiresAt, lastSentAt, and createdAt. The secret and its hash are omitted. Results are ordered by createdAt descending, then id descending. `limit` defaults to " +
      String(INVITATION_LIST_DEFAULT_LIMIT) +
      " and is at most " +
      String(INVITATION_LIST_MAX_LIMIT) +
      ". `cursor` is the id of the last item from the previous page. An unknown cursor in this organization, including an id from another organization, is `400 INVALID_REQUEST`.",
    security: "session",
    queryParameters: [
      {
        name: "limit",
        required: false,
        description: `Page size from 1 to ${INVITATION_LIST_MAX_LIMIT}. Default ${INVITATION_LIST_DEFAULT_LIMIT}.`,
        schema: z.string()
      },
      {
        name: "cursor",
        required: false,
        description: "Invitation id of the last item on the previous page.",
        schema: z.string().min(1).max(200)
      }
    ],
    responses: {
      "200": {
        description: "One page of invitations. `nextCursor` is null on the last page.",
        schema: invitationListSchema,
        schemaName: "InvitationList"
      },
      "400": { description: "The limit or cursor is not valid. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, or has no organization. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Several memberships and no active organization. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "createOrganizationInvitation",
    method: "post",
    path: "/api/v1/organization/invitations",
    tags: ["Organization"],
    summary: "Invite an email address to the current organization",
    description:
      "Session cookie only. An API key is rejected. The body is `{ \"email\" }` and nothing else. The address is trimmed, stored in lower case, and keeps a plus tag. The organization is the caller's current membership. Only an owner can call it. The role is `member`. The secret expires 7 days after the database clock and is not returned. `delivery` is `queued` after the row commits and the message is accepted by the send queue. It does not mean the provider delivered it. The same 201 is returned whether or not the address has an account or belongs to another organization. An address that is already a member of this organization is `409 ALREADY_MEMBER`. A pending invitation for the same address is `409 INVITATION_PENDING`; resend that row. A queue rejection is `503 EMAIL_UNAVAILABLE` and the invitation stays pending. Cookie writes require an allowed Origin. Send and resend are limited, in each API process, to 10 per minute per owner, 10 per minute per organization, and 3 per hour per organization and email. A persisted `lastSentAt` also requires 60 seconds between sends to the same organization and email. Those 429 responses include Retry-After.",
    security: "session",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: INVITATION_EMAIL_MESSAGE,
      schema: createInvitationRequestSchema,
      schemaName: "CreateInvitationRequest"
    },
    responses: {
      "201": {
        description: "The invitation was stored and the email was queued.",
        schema: invitationEnvelopeSchema,
        schemaName: "InvitationEnvelope"
      },
      "400": { description: `Wrong JSON shape or email. Code \`INVALID_REQUEST\`. ${INVITATION_EMAIL_MESSAGE}`, schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, the cookie origin is not allowed, or the organization's limit blocks the action. Codes `FORBIDDEN`, `ORGANIZATION_SETUP_REQUIRED`, and `LIMIT_REACHED`.",
        schemaName: "ApiError"
      },
      "409": {
        description: "Already a member of this organization, a pending invitation exists, or several memberships have no active organization. Codes `ALREADY_MEMBER`, `INVITATION_PENDING`, and `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      },
      "429": { description: "An invitation send limit or the 60 second cooldown. Code `RATE_LIMITED`. Includes Retry-After.", schemaName: "ApiError" },
      "503": {
        description: "The invitation was stored and the email could not be queued. Code `EMAIL_UNAVAILABLE`. Includes Retry-After. Resend to try again.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "resendOrganizationInvitation",
    method: "post",
    path: "/api/v1/organization/invitations/{id}/resend",
    tags: ["Organization"],
    summary: "Resend an invitation and rotate its secret",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. An unknown id and an id from another organization are both `404 INVITATION_NOT_FOUND`. A pending or expired invitation gets a new secret, a new 7 day expiry from the database clock, and `lastSentAt` is set. An accepted or canceled invitation is `409 INVITATION_CLOSED`. The response reports `delivery: queued` and does not include the secret. The send limits and the 60 second cooldown match create. The email is queued after that commit. A queue rejection is `503 EMAIL_UNAVAILABLE` with Retry-After. The invitation stays, including a secret rotated by this request, and resend tries again. A later provider failure does not roll the secret back and is not reported as delivered. Cookie writes require an allowed Origin.",
    security: "session",
    pathParameters: [invitationIdParam],
    responses: {
      "200": {
        description: "The secret was rotated and the email was queued.",
        schema: invitationEnvelopeSchema,
        schemaName: "InvitationEnvelope"
      },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, the cookie origin is not allowed, or the organization's limit blocks the action. Codes `FORBIDDEN`, `ORGANIZATION_SETUP_REQUIRED`, and `LIMIT_REACHED`.",
        schemaName: "ApiError"
      },
      "404": { description: "No invitation with that id in this organization. Code `INVITATION_NOT_FOUND`.", schemaName: "ApiError" },
      "409": { description: "The invitation was accepted or canceled. Code `INVITATION_CLOSED`.", schemaName: "ApiError" },
      "429": { description: "An invitation send limit or the 60 second cooldown. Code `RATE_LIMITED`. Includes Retry-After.", schemaName: "ApiError" },
      "503": {
        description: "The secret was rotated and the email could not be queued. Code `EMAIL_UNAVAILABLE`. Includes Retry-After.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "revokeOrganizationInvitation",
    method: "delete",
    path: "/api/v1/organization/invitations/{id}",
    tags: ["Organization"],
    summary: "Revoke a pending invitation",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. A pending invitation becomes canceled and its secret hash is cleared. Revoking a canceled invitation again is 204. An unknown id, an id from another organization, an accepted invitation, and an expired invitation are `404 INVITATION_NOT_FOUND`. Cookie writes require an allowed Origin.",
    security: "session",
    pathParameters: [invitationIdParam],
    responses: {
      "204": { description: "The invitation is canceled." },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, or the cookie origin is not allowed.",
        schemaName: "ApiError"
      },
      "404": { description: "No pending or canceled invitation with that id in this organization. Code `INVITATION_NOT_FOUND`.", schemaName: "ApiError" }
    }
  },
  {
    operationId: "previewInvitation",
    method: "post",
    path: "/api/v1/invitations/preview",
    tags: ["Organization"],
    summary: "Preview an invitation link",
    description:
      "No session. The body is `{ \"token\" }`. A pending token that is still before its expiry returns the organization name, the inviter name, the invited email, and the expiry. An unknown, expired, revoked, or consumed token is `404 INVITATION_INVALID`. The response does not say whether that email has an account or a membership. This route does not write. It is limited to 30 requests per minute per client address in each API process. A 429 includes Retry-After. A cookie from an origin that is not allowed is `403 FORBIDDEN` before the token is read. A request with no cookie is not an origin check.",
    security: "none",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: INVITATION_TOKEN_REQUEST_MESSAGE,
      schema: invitationTokenRequestSchema,
      schemaName: "InvitationTokenRequest"
    },
    responses: {
      "200": {
        description: "The invitation is still pending.",
        schema: invitationPreviewSchema,
        schemaName: "InvitationPreview"
      },
      "400": { description: `Wrong JSON shape. Code \`INVALID_REQUEST\`. ${INVITATION_TOKEN_REQUEST_MESSAGE}`, schemaName: "ApiError" },
      "403": { description: "A session cookie was sent from an origin that is not allowed. Code `FORBIDDEN`.", schemaName: "ApiError" },
      "404": { description: "The token is not a live invitation. Code `INVITATION_INVALID`.", schemaName: "ApiError" },
      "429": { description: "Too many previews from this client address. Code `RATE_LIMITED`. Includes Retry-After.", schemaName: "ApiError" }
    }
  },
  {
    operationId: "acceptInvitation",
    method: "post",
    path: "/api/v1/invitations/accept",
    tags: ["Organization"],
    summary: "Accept an invitation",
    description:
      "Session cookie only, including a user who has no organization. An API key is rejected. The body is `{ \"token\" }`. The account email must match the invitation and must already be verified. Otherwise the invitation stays pending and the response is `403 EMAIL_VERIFICATION_REQUIRED` or `403 INVITATION_EMAIL_MISMATCH`. A user who already has a membership gets `409 ORGANIZATION_EXISTS` and the invitation stays pending. The server does not leave the existing organization. An unknown, expired, revoked, or consumed token is `404 INVITATION_INVALID`. The role granted is `member`. The membership insert, the invitation consume, and the session's active organization are one transaction. The lock order starts with the accepting user, matching organization creation. Cookie writes require an allowed Origin. Limited to 10 requests per minute per client address and session in each API process. A 429 includes Retry-After.",
    security: "session",
    requestBody: {
      contentType: "application/json",
      required: true,
      description: INVITATION_TOKEN_REQUEST_MESSAGE,
      schema: invitationTokenRequestSchema,
      schemaName: "InvitationTokenRequest"
    },
    responses: {
      "200": {
        description: "The user joined the organization and that organization is active on the session.",
        schema: createOrganizationResponseSchema,
        schemaName: "CreateOrganizationResponse"
      },
      "400": { description: `Wrong JSON shape. Code \`INVALID_REQUEST\`. ${INVITATION_TOKEN_REQUEST_MESSAGE}`, schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The email does not match, the email is not verified, the cookie origin is not allowed, the inviting organization is suspended, or the organization's limit blocks the action. Codes `INVITATION_EMAIL_MISMATCH`, `EMAIL_VERIFICATION_REQUIRED`, `FORBIDDEN`, `ACCESS_SUSPENDED`, and `LIMIT_REACHED`.",
        schemaName: "ApiError"
      },
      "404": { description: "The token is not a live invitation. Code `INVITATION_INVALID`.", schemaName: "ApiError" },
      "409": { description: "The user already belongs to an organization. Code `ORGANIZATION_EXISTS`. The invitation stays pending.", schemaName: "ApiError" },
      "429": { description: "Too many accept attempts for this client address and session. Code `RATE_LIMITED`. Includes Retry-After.", schemaName: "ApiError" }
    }
  },
  {
    operationId: "getBillingSubscription",
    method: "get",
    path: "/api/v1/billing/subscription",
    tags: ["Billing"],
    summary: "Return the current organization's subscription",
    description:
      "Session cookie only. An API key is rejected. Any member of the current organization can call it. The organization is the caller's membership, never a client-supplied id. `subscription` is null when the organization has none. `plan` and `interval` come from the server, not an enum. `status` is trialing, active, past_due, paused, or canceled. `currentPeriodEnd` is null when there is no period end. `cancelAtPeriodEnd` reports whether the current period ends with cancellation. `source` is provider or grant. A session with no organization is `403 ORGANIZATION_SETUP_REQUIRED`. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    responses: {
      "200": {
        description: "The current organization's subscription, or null.",
        schema: billingSubscriptionResponseSchema,
        schemaName: "BillingSubscriptionResponse"
      },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "Authenticated, with no organization membership, or the organization is suspended. Codes `ORGANIZATION_SETUP_REQUIRED` and `ACCESS_SUSPENDED`.",
        schemaName: "ApiError"
      },
      "404": { description: "Billing is not configured on this server. Code `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "listOfferedPlans",
    method: "get",
    path: "/api/v1/billing/plans",
    tags: ["Billing"],
    summary: "List plans the server offers",
    description:
      "Session cookie only. An API key is rejected. Any member of the current organization can call it. Each plan has `key`, `interval`, `includedSeats`, `allowsExtraSeats`, `price`, and a nullable `extraSeatPrice`, in minor units. A session with no organization is `403 ORGANIZATION_SETUP_REQUIRED`. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    responses: {
      "200": {
        description: "Plans the server offers.",
        schema: offeredPlansResponseSchema,
        schemaName: "OfferedPlansResponse"
      },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "Authenticated, with no organization membership, or the organization is suspended. Codes `ORGANIZATION_SETUP_REQUIRED` and `ACCESS_SUSPENDED`.",
        schemaName: "ApiError"
      },
      "404": { description: "Billing is not configured on this server. Code `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "getCheckoutConfig",
    method: "get",
    path: "/api/v1/billing/checkout-config",
    tags: ["Billing"],
    summary: "Return client-side checkout configuration",
    description:
      "Session cookie only. An API key is rejected. Any member of the current organization can call it. Returns `environment` and a public `clientToken` for the pay page, never a server secret. A session with no organization is `403 ORGANIZATION_SETUP_REQUIRED`. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    responses: {
      "200": {
        description: "Client-side checkout configuration.",
        schema: checkoutConfigResponseSchema,
        schemaName: "CheckoutConfigResponse"
      },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "Authenticated, with no organization membership, or the organization is suspended. Codes `ORGANIZATION_SETUP_REQUIRED` and `ACCESS_SUSPENDED`.",
        schemaName: "ApiError"
      },
      "404": { description: "Billing is not configured on this server. Code `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "Authenticated, with several memberships and no active organization that matches one of them. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "createCheckoutSession",
    method: "post",
    path: "/api/v1/billing/checkout-sessions",
    tags: ["Billing"],
    summary: "Create a checkout session",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. The body is `{ \"plan\", \"interval\", \"extraSeats\" }` and nothing else. `plan` is a server plan key. `extraSeats` is 0 to 1000. A checkout session returns a redirect URL and does not create a subscription yet. An organization that already has an active subscription is `409 SUBSCRIPTION_EXISTS`. Cookie writes require an allowed Origin. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The plan key, interval, and extraSeats for the checkout.",
      schema: createCheckoutSessionRequestSchema,
      schemaName: "CreateCheckoutSessionRequest"
    },
    responses: {
      "201": {
        description: "A redirect URL for the checkout session.",
        schema: billingRedirectResponseSchema,
        schemaName: "BillingRedirectResponse"
      },
      "400": { description: "Wrong JSON shape. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, or the cookie origin is not allowed. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "Billing is not configured on this server. Code `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "The organization already has an active subscription, or several memberships have no active organization. Codes `SUBSCRIPTION_EXISTS` and `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "createPortalSession",
    method: "post",
    path: "/api/v1/billing/portal-sessions",
    tags: ["Billing"],
    summary: "Create a billing portal session",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. No body. Returns a redirect URL for the billing portal. An organization with no active subscription is `404 SUBSCRIPTION_NOT_FOUND`. Cookie writes require an allowed Origin. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    responses: {
      "201": {
        description: "A redirect URL for the billing portal.",
        schema: billingRedirectResponseSchema,
        schemaName: "BillingRedirectResponse"
      },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, or the cookie origin is not allowed. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "No active subscription, or billing is not configured. Codes `SUBSCRIPTION_NOT_FOUND` and `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "Several memberships and no active organization. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "previewPlanChange",
    method: "post",
    path: "/api/v1/billing/plan-change-previews",
    tags: ["Billing"],
    summary: "Preview a subscription plan change",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. The body is `{ \"plan\", \"interval\", \"extraSeats\" }` and nothing else. Returns `amountDueNow` in minor units, `currency`, and `nextBilledAt`, which is null when there is no next billing date. This route does not write. Cookie writes require an allowed Origin. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The plan key, interval, and extraSeats to preview.",
      schema: planChangePreviewRequestSchema,
      schemaName: "PlanChangePreviewRequest"
    },
    responses: {
      "200": {
        description: "The previewed plan change.",
        schema: planChangePreviewResponseSchema,
        schemaName: "PlanChangePreviewResponse"
      },
      "400": { description: "Wrong JSON shape. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, or the cookie origin is not allowed. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "No active subscription, or billing is not configured. Codes `SUBSCRIPTION_NOT_FOUND` and `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "Several memberships and no active organization. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  },
  {
    operationId: "changeSubscription",
    method: "put",
    path: "/api/v1/billing/subscription",
    tags: ["Billing"],
    summary: "Change the current organization's subscription",
    description:
      "Session cookie only. An API key is rejected. Only an owner of the current organization can call it. The body is `{ \"plan\", \"interval\", \"extraSeats\" }` and nothing else. Returns 202 with `status: pending`; a later server event updates the subscription row. Cookie writes require an allowed Origin. This route is unpublished and is not part of the public OpenAPI reference.",
    security: "session",
    published: false,
    requestBody: {
      contentType: "application/json",
      required: true,
      description: "The plan key, interval, and extraSeats to apply.",
      schema: changeSubscriptionRequestSchema,
      schemaName: "ChangeSubscriptionRequest"
    },
    responses: {
      "202": {
        description: "The change is pending.",
        schema: changeSubscriptionResponseSchema,
        schemaName: "ChangeSubscriptionResponse"
      },
      "400": { description: "Wrong JSON shape. Code `INVALID_REQUEST`.", schemaName: "ApiError" },
      "401": { description: "No session, or the caller sent an API key. Code `UNAUTHENTICATED`.", schemaName: "ApiError" },
      "403": {
        description: "The caller is not an owner, has no organization, or the cookie origin is not allowed. Codes `FORBIDDEN` and `ORGANIZATION_SETUP_REQUIRED`.",
        schemaName: "ApiError"
      },
      "404": { description: "No active subscription, or billing is not configured. Codes `SUBSCRIPTION_NOT_FOUND` and `BILLING_NOT_CONFIGURED`.", schemaName: "ApiError" },
      "409": {
        description: "Several memberships and no active organization. Code `ORGANIZATION_SELECTION_REQUIRED`.",
        schemaName: "ApiError"
      }
    }
  }
];
