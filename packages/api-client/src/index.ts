import {
  apiErrorSchema,
  artifactEnvelopeSchema,
  artifactListEnvelopeSchema,
  billingPayTransactionResponseSchema,
  billingRedirectResponseSchema,
  billingSubscriptionResponseSchema,
  changeSubscriptionResponseSchema,
  checkoutConfigResponseSchema,
  contentMediaTypes,
  contextEnvelopeSchema,
  createOrganizationResponseSchema,
  onboardingStatusSchema,
  entitlementsSchema,
  invitationEnvelopeSchema,
  invitationListSchema,
  invitationPreviewSchema,
  memberRemovalPreviewSchema,
  memberRemovalResultSchema,
  offeredPlansResponseSchema,
  organizationMemberListSchema,
  organizationSettingsPreviewSchema,
  organizationSettingsSchema,
  updateOrganizationSettingsResponseSchema,
  planChangePreviewResponseSchema,
  projectEnvelopeSchema,
  projectListEnvelopeSchema,
  publicArtifactEnvelopeSchema,
  publicUnlockEnvelopeSchema,
  SHARE_GRANT_HEADER,
  shareEnvelopeSchema,
  type AccessType,
  type ArtifactType,
  type ArtifactEnvelope,
  type ArtifactListEnvelope,
  type BillingChangeRequest,
  type BillingPayTransactionResponse,
  type BillingRedirectResponse,
  type BillingSubscriptionResponse,
  type ChangeSubscriptionResponse,
  type CheckoutConfigResponse,
  type ContentFormat,
  type ContentMediaType,
  type ContextEnvelope,
  type CreateOrganizationResponse,
  type OnboardingStatus,
  type CreateProjectRequest,
  type EntitlementsResponse,
  type InvitationEnvelope,
  type InvitationList,
  type InvitationPreview,
  type MemberRemovalPreview,
  type MemberRemovalResult,
  type OfferedPlansResponse,
  type OrganizationMemberList,
  type OrganizationSettings,
  type OrganizationSettingsPreview,
  type UpdateOrganizationSettingsRequest,
  type UpdateOrganizationSettingsResponse,
  type PlanChangePreviewResponse,
  type ProjectEnvelope,
  type ProjectListEnvelope,
  type RemoveMemberRequest,
  type UpdateProjectRequest,
  type PublicArtifactEnvelope,
  type PublicUnlockEnvelope,
  type ShareEnvelope
} from "@factrove/contracts";

const API_PREFIX = "/api/v1";

export class FactroveApiError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options: { status: number | null; code: string; retryAfterSeconds?: number }) {
    super(message);
    this.name = "FactroveApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface FactroveClientOptions {
  /** API origin, such as http://localhost:3001. A trailing /api/v1 is accepted. */
  baseUrl: string;
  fetch?: typeof fetch;
  /** Sent as Authorization: Bearer. Never written to logs by this client. */
  apiKey?: string;
  /** Cookie header forwarded by the web server for a browser session. */
  cookie?: string;
}

export interface UploadArtifactInput {
  file: Blob;
  filename: string;
  accessType?: AccessType;
  type?: ArtifactType;
  name?: string;
  projectId?: string;
}

export interface ReplaceArtifactContentInput {
  file: Blob;
  filename: string;
  type?: ArtifactType;
  name?: string;
}

export interface ArtifactContent {
  format: ContentFormat;
  mediaType: ContentMediaType;
  content: string;
}

export interface FactroveClient {
  getContext(): Promise<ContextEnvelope>;
  /** Access for the caller's current organization. billing.enabled is false unless the server enables it. */
  getEntitlements(): Promise<EntitlementsResponse>;
  /** The caller's current organization subscription. Session only. */
  getBillingSubscription(): Promise<BillingSubscriptionResponse>;
  /** Plans the server offers. Session only. */
  listOfferedPlans(): Promise<OfferedPlansResponse>;
  /** Client-side checkout configuration. Session only. */
  getCheckoutConfig(): Promise<CheckoutConfigResponse>;
  /** Classifies a pay-page transaction and records payment recovery for the caller's current organization. Session owner only. */
  getPayTransaction(transactionId: string): Promise<BillingPayTransactionResponse>;
  getCheckoutConfirmation(transactionId: string): Promise<BillingPayTransactionResponse>;
  /** Creates a checkout session for the caller's current organization. Session owner only. */
  createCheckoutSession(body: BillingChangeRequest): Promise<BillingRedirectResponse>;
  /** Cancels the organization's open checkout, optionally only the given transaction. Session owner only. */
  cancelCheckoutSession(transactionId?: string): Promise<void>;
  /** Creates a billing portal session. Session owner only. */
  createPortalSession(): Promise<BillingRedirectResponse>;
  /** Previews a subscription plan change. Session owner only. Writes nothing. */
  previewPlanChange(body: BillingChangeRequest): Promise<PlanChangePreviewResponse>;
  /** Applies a subscription plan change. Session owner only. */
  changeSubscription(body: BillingChangeRequest): Promise<ChangeSubscriptionResponse>;
  /** Whether the signed-in user with no organization can create or join one. Session cookie only. */
  getOnboarding(): Promise<OnboardingStatus>;
  /** Joins the instance's one organization. Session cookie only. */
  joinOrganization(): Promise<CreateOrganizationResponse>;
  /** Creates the signed-in user's first organization. Session cookie only. */
  createOrganization(name: string): Promise<CreateOrganizationResponse>;
  /** The current organization's settings. Session only. */
  getOrganizationSettings(): Promise<OrganizationSettings>;
  /** Changes the named settings. Session owner only. */
  updateOrganizationSettings(body: UpdateOrganizationSettingsRequest): Promise<UpdateOrganizationSettingsResponse>;
  /** Lists the API keys a proposed limit would shorten. Session owner only. Writes nothing. */
  previewOrganizationSettings(proposed: { apiKeyMaxExpiresIn: number }): Promise<OrganizationSettingsPreview>;
  /** Lists members. Owners also receive pending invitations. Session only. */
  listOrganizationMembers(input?: { limit?: number; cursor?: string }): Promise<OrganizationMemberList>;
  /** Reads artifact counts before an owner removes a member. Session only. Writes nothing. */
  previewMemberRemoval(memberId: string): Promise<MemberRemovalPreview>;
  /** Removes a member. The body must choose transfer or delete. Session owner only. */
  removeOrganizationMember(memberId: string, body: RemoveMemberRequest): Promise<MemberRemovalResult>;
  /** Lists invitations for the caller's current organization. Session owner only. */
  listOrganizationInvitations(input?: { limit?: number; cursor?: string }): Promise<InvitationList>;
  /** Invites an email address. The response says queued, not delivered. */
  createOrganizationInvitation(email: string): Promise<InvitationEnvelope>;
  /** Rotates the secret and queues another email. */
  resendOrganizationInvitation(id: string): Promise<InvitationEnvelope>;
  /** Revokes a pending invitation. The response is empty. */
  revokeOrganizationInvitation(id: string): Promise<void>;
  /** Reads a live invitation without a session. */
  previewInvitation(token: string): Promise<InvitationPreview>;
  /** Accepts an invitation for the signed-in account. */
  acceptInvitation(token: string): Promise<CreateOrganizationResponse>;
  uploadArtifact(input: UploadArtifactInput): Promise<ArtifactEnvelope>;
  /** Replaces the current HTML for an existing artifact. Does not change access or the share token. An omitted type keeps the current type. */
  replaceArtifactContent(id: string, input: ReplaceArtifactContentInput): Promise<ArtifactEnvelope>;
  /** Shares a private artifact with the confirmed current organization. Does not change a public share. */
  shareArtifactWithOrganization(id: string, organizationId: string): Promise<ArtifactEnvelope>;
  /** Makes an organization-shared artifact private. A public link stays until it is revoked. */
  makeArtifactPrivate(id: string): Promise<ArtifactEnvelope>;
  /** Sets the library name. Does not change content, access, or the share. */
  renameArtifact(id: string, name: string): Promise<ArtifactEnvelope>;
  /** Sets the artifact type. Does not change content, name, access, or the share. */
  updateArtifactType(id: string, type: ArtifactType): Promise<ArtifactEnvelope>;
  /** Deletes the artifact and its stored HTML. The response is empty. */
  deleteArtifact(id: string): Promise<void>;
  listArtifacts(input?: { view?: "mine" | "org"; type?: ArtifactType; state?: "deletion_pending"; projectId?: string }): Promise<ArtifactListEnvelope>;
  getArtifact(id: string): Promise<ArtifactEnvelope>;
  getArtifactContent(id: string, input?: { format?: ContentFormat }): Promise<ArtifactContent>;
  exportArtifactPdf(id: string): Promise<{ pdf: Uint8Array; filename: string | null }>;
  getArtifactShare(id: string): Promise<ShareEnvelope>;
  /** password sets or replaces the link password. Omit it to keep the current one. */
  createArtifactShare(id: string, input?: { password?: string }): Promise<ShareEnvelope>;
  revokeArtifactShare(id: string): Promise<ShareEnvelope>;
  removeArtifactSharePassword(id: string): Promise<ShareEnvelope>;
  /** grant is sent in the x-factrove-share-grant header, never in the URL. */
  getPublicArtifact(id: string, token: string, input?: { grant?: string }): Promise<PublicArtifactEnvelope>;
  unlockPublicArtifact(id: string, token: string, password: string): Promise<PublicUnlockEnvelope>;
}

/** Project and artifact-project operations, implemented by createFactroveClient. */
export interface FactroveProjectsClient extends FactroveClient {
  /** Creates a project in the caller's active organization. */
  createProject(input: CreateProjectRequest): Promise<ProjectEnvelope>;
  /** Lists projects in the caller's active organization. */
  listProjects(): Promise<ProjectListEnvelope>;
  /** Reads one project in the caller's active organization. */
  getProject(id: string): Promise<ProjectEnvelope>;
  /** Updates or renames a project. Creator only. */
  updateProject(id: string, input: UpdateProjectRequest): Promise<ProjectEnvelope>;
  /** Deletes a project and unlinks its artifacts. Creator only. */
  deleteProject(id: string): Promise<void>;
  /** Links, changes, or clears an artifact's project. Creator only; null unlinks. */
  updateArtifactProject(id: string, projectId: string | null): Promise<ArtifactEnvelope>;
}

function normalizeBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError("baseUrl must be an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("baseUrl must use HTTP or HTTPS");
  }
  parsed.search = "";
  parsed.hash = "";
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith(API_PREFIX)) pathname = pathname.slice(0, -API_PREFIX.length);
  return `${parsed.origin}${pathname}`.replace(/\/$/, "");
}

function parseErrorPayload(payload: unknown, status: number, headers?: Headers): FactroveApiError {
  const parsed = apiErrorSchema.safeParse(payload);
  const retryAfterSeconds = readRetryAfterSeconds(headers);
  if (parsed.success) {
    return new FactroveApiError(parsed.data.error.message, {
      status,
      code: parsed.data.error.code,
      retryAfterSeconds
    });
  }
  return new FactroveApiError(`Request failed with HTTP ${status}`, {
    status,
    code: "INVALID_RESPONSE",
    retryAfterSeconds
  });
}

function readRetryAfterSeconds(headers?: Headers): number | undefined {
  const raw = headers?.get("retry-after");
  if (!raw) {
    return undefined;
  }
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (header === null) {
    return null;
  }
  const match = /(?:^|;)\s*filename="([^"]*)"/i.exec(header);
  return match?.[1] ?? null;
}

export function createFactroveClient(options: FactroveClientOptions): FactroveProjectsClient {
  const root = `${normalizeBaseUrl(options.baseUrl)}${API_PREFIX}`;
  const requestFetch = options.fetch ?? globalThis.fetch;

  function withAuth(init: RequestInit): RequestInit {
    if (!options.apiKey && !options.cookie) {
      return init;
    }
    const headers = new Headers(init.headers);
    if (options.apiKey) {
      headers.set("authorization", `Bearer ${options.apiKey}`);
    }
    if (options.cookie) {
      headers.set("cookie", options.cookie);
    }
    return { ...init, headers };
  }

  async function send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await requestFetch(`${root}${path}`, withAuth(init));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Network request failed";
      throw new FactroveApiError(message, { status: null, code: "NETWORK_ERROR" });
    }
  }

  async function request<T>(path: string, init: RequestInit, schema: { parse(value: unknown): T }): Promise<T> {
    const response = await send(path, init);

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (!response.ok) throw parseErrorPayload(null, response.status, response.headers);
      throw new FactroveApiError("The API returned an invalid JSON response", {
        status: response.status,
        code: "INVALID_RESPONSE"
      });
    }

    if (!response.ok) throw parseErrorPayload(payload, response.status, response.headers);
    try {
      return schema.parse(payload);
    } catch {
      throw new FactroveApiError("The API response did not match the expected format", {
        status: response.status,
        code: "INVALID_RESPONSE"
      });
    }
  }

  async function requestEmpty(path: string, init: RequestInit): Promise<void> {
    const response = await send(path, init);
    if (response.status === 204) {
      await response.arrayBuffer().catch(() => undefined);
      return;
    }
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) throw parseErrorPayload(payload, response.status, response.headers);
    throw new FactroveApiError("The API returned an invalid response", {
      status: response.status,
      code: "INVALID_RESPONSE"
    });
  }

  async function requestText(path: string, mediaType: ContentMediaType | readonly ContentMediaType[]): Promise<{
    mediaType: ContentMediaType;
    content: string;
  }> {
    const response = await send(path, { method: "GET" });
    if (!response.ok) {
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      throw parseErrorPayload(payload, response.status, response.headers);
    }
    const received = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const allowed = Array.isArray(mediaType) ? mediaType : [mediaType];
    if (!allowed.includes(received as ContentMediaType)) {
      throw new FactroveApiError("The API returned an unexpected content type", {
        status: response.status,
        code: "INVALID_RESPONSE"
      });
    }
    try {
      const bytes = await response.arrayBuffer();
      return {
        mediaType: received as ContentMediaType,
        content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
      };
    } catch {
      throw new FactroveApiError("The API returned an invalid content response", {
        status: response.status,
        code: "INVALID_RESPONSE"
      });
    }
  }

  return {
    getContext: () => request("/context", { method: "GET" }, contextEnvelopeSchema),
    getEntitlements: () => request("/entitlements", { method: "GET" }, entitlementsSchema),
    getBillingSubscription: () => request(
      "/billing/subscription?extensions=v2",
      { method: "GET" },
      billingSubscriptionResponseSchema,
    ),
    listOfferedPlans: () => request("/billing/plans?display=1", { method: "GET" }, offeredPlansResponseSchema),
    getCheckoutConfig: () => request("/billing/checkout-config", { method: "GET" }, checkoutConfigResponseSchema),
    getPayTransaction: (transactionId: string) =>
      request(
        `/billing/pay-transactions/${encodeURIComponent(transactionId)}?extensions=v2`,
        { method: "POST" },
        billingPayTransactionResponseSchema
      ),
    getCheckoutConfirmation: (transactionId: string) =>
      request(
        `/billing/checkout-confirmations/${encodeURIComponent(transactionId)}`,
        { method: "GET" },
        billingPayTransactionResponseSchema
      ),
    createCheckoutSession: (body) =>
      request(
        "/billing/checkout-sessions",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        },
        billingRedirectResponseSchema
      ),
    cancelCheckoutSession: (transactionId?: string) => {
      const params = new URLSearchParams();
      if (transactionId !== undefined) params.set("transactionId", transactionId);
      const query = params.size > 0 ? `?${params.toString()}` : "";
      return requestEmpty(`/billing/checkout-sessions${query}`, { method: "DELETE" });
    },
    createPortalSession: () =>
      request("/billing/portal-sessions", { method: "POST" }, billingRedirectResponseSchema),
    previewPlanChange: (body) =>
      request(
        "/billing/plan-change-previews?extensions=v3",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        },
        planChangePreviewResponseSchema
      ),
    changeSubscription: (body) =>
      request(
        "/billing/subscription",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        },
        changeSubscriptionResponseSchema
      ),
    getOnboarding: () => request("/onboarding", { method: "GET" }, onboardingStatusSchema),
    joinOrganization: () => request("/onboarding/join", { method: "POST" }, createOrganizationResponseSchema),
    createOrganization: (name) =>
      request(
        "/onboarding/organization",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name })
        },
        createOrganizationResponseSchema
      ),
    listOrganizationMembers: (input?: { limit?: number; cursor?: string }) => {
      const params = new URLSearchParams();
      if (input?.limit !== undefined) params.set("limit", String(input.limit));
      if (input?.cursor !== undefined) params.set("cursor", input.cursor);
      const query = params.size > 0 ? `?${params.toString()}` : "";
      return request(`/organization/members${query}`, { method: "GET" }, organizationMemberListSchema);
    },
    getOrganizationSettings: () =>
      request("/organization/settings", { method: "GET" }, organizationSettingsSchema),

    updateOrganizationSettings: (body) =>
      request(
        "/organization/settings",
        { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
        updateOrganizationSettingsResponseSchema
      ),

    previewOrganizationSettings: (proposed) =>
      request(
        `/organization/settings/preview?apiKeyMaxExpiresIn=${encodeURIComponent(String(proposed.apiKeyMaxExpiresIn))}`,
        { method: "GET" },
        organizationSettingsPreviewSchema
      ),

    previewMemberRemoval: (memberId) =>
      request(
        `/organization/members/${encodeURIComponent(memberId)}/removal-preview`,
        { method: "GET" },
        memberRemovalPreviewSchema
      ),
    removeOrganizationMember: (memberId, body) =>
      request(
        `/organization/members/${encodeURIComponent(memberId)}`,
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        },
        memberRemovalResultSchema
      ),
    listOrganizationInvitations: (input?: { limit?: number; cursor?: string }) => {
      const params = new URLSearchParams();
      if (input?.limit !== undefined) params.set("limit", String(input.limit));
      if (input?.cursor !== undefined) params.set("cursor", input.cursor);
      const query = params.size > 0 ? `?${params.toString()}` : "";
      return request(`/organization/invitations${query}`, { method: "GET" }, invitationListSchema);
    },
    createOrganizationInvitation: (email: string) =>
      request(
        "/organization/invitations",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email })
        },
        invitationEnvelopeSchema
      ),
    resendOrganizationInvitation: (id: string) =>
      request(
        `/organization/invitations/${encodeURIComponent(id)}/resend`,
        { method: "POST" },
        invitationEnvelopeSchema
      ),
    revokeOrganizationInvitation: (id: string) =>
      requestEmpty(`/organization/invitations/${encodeURIComponent(id)}`, { method: "DELETE" }),
    previewInvitation: (token: string) =>
      request(
        "/invitations/preview",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token })
        },
        invitationPreviewSchema
      ),
    acceptInvitation: (token: string) =>
      request(
        "/invitations/accept",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token })
        },
        createOrganizationResponseSchema
      ),
    createProject: (input) =>
      request(
        "/projects",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input)
        },
        projectEnvelopeSchema
      ),
    listProjects: () => request("/projects", { method: "GET" }, projectListEnvelopeSchema),
    getProject: (id) => request(`/projects/${encodeURIComponent(id)}`, { method: "GET" }, projectEnvelopeSchema),
    updateProject: (id, input) =>
      request(
        `/projects/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input)
        },
        projectEnvelopeSchema
      ),
    deleteProject: (id) => requestEmpty(`/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),
    uploadArtifact: ({ file, filename, accessType, type, name, projectId }) => {
      const form = new FormData();
      form.append("file", file, filename);
      if (accessType !== undefined) form.append("accessType", accessType);
      if (type !== undefined) form.append("type", type);
      if (name !== undefined) form.append("name", name);
      if (projectId !== undefined) form.append("projectId", projectId);
      return request("/artifacts", { method: "POST", body: form }, artifactEnvelopeSchema);
    },
    replaceArtifactContent: (id, { file, filename, type, name }) => {
      const form = new FormData();
      form.append("file", file, filename);
      if (type !== undefined) form.append("type", type);
      if (name !== undefined) form.append("name", name);
      return request(`/artifacts/${encodeURIComponent(id)}/content`, { method: "PUT", body: form }, artifactEnvelopeSchema);
    },
    shareArtifactWithOrganization: (id, organizationId) =>
      request(
        `/artifacts/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accessType: "org_shared", organizationId })
        },
        artifactEnvelopeSchema
      ),
    makeArtifactPrivate: (id) =>
      request(
        `/artifacts/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accessType: "private" })
        },
        artifactEnvelopeSchema
      ),
    renameArtifact: (id, name) =>
      request(
        `/artifacts/${encodeURIComponent(id)}/name`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name })
        },
        artifactEnvelopeSchema
      ),
    updateArtifactType: (id, type) =>
      request(
        `/artifacts/${encodeURIComponent(id)}/type`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type })
        },
        artifactEnvelopeSchema
      ),
    updateArtifactProject: (id, projectId) =>
      request(
        `/artifacts/${encodeURIComponent(id)}/project`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId })
        },
        artifactEnvelopeSchema
      ),
    deleteArtifact: (id) => requestEmpty(`/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    listArtifacts: ({ view = "mine", type, state, projectId } = {}) => {
      const query = new URLSearchParams();
      if (state === undefined) {
        query.set("view", view);
      } else {
        query.set("state", state);
      }
      if (type !== undefined) query.set("type", type);
      if (projectId !== undefined) query.set("projectId", projectId);
      return request(`/artifacts?${query.toString()}`, { method: "GET" }, artifactListEnvelopeSchema);
    },
    getArtifact: (id) => request(`/artifacts/${encodeURIComponent(id)}`, { method: "GET" }, artifactEnvelopeSchema),
    getArtifactShare: (id) =>
      request(`/artifacts/${encodeURIComponent(id)}/share`, { method: "GET" }, shareEnvelopeSchema),
    createArtifactShare: (id, input) =>
      request(
        `/artifacts/${encodeURIComponent(id)}/share`,
        input?.password === undefined
          ? { method: "POST" }
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ password: input.password })
            },
        shareEnvelopeSchema
      ),
    revokeArtifactShare: (id) =>
      request(`/artifacts/${encodeURIComponent(id)}/share`, { method: "DELETE" }, shareEnvelopeSchema),
    removeArtifactSharePassword: (id) =>
      request(`/artifacts/${encodeURIComponent(id)}/share/password`, { method: "DELETE" }, shareEnvelopeSchema),
    getPublicArtifact: (id, token, input) =>
      request(
        `/public/artifacts/${encodeURIComponent(id)}/${encodeURIComponent(token)}`,
        input?.grant ? { method: "GET", headers: { [SHARE_GRANT_HEADER]: input.grant } } : { method: "GET" },
        publicArtifactEnvelopeSchema
      ),
    unlockPublicArtifact: (id, token, password) =>
      request(
        `/public/artifacts/${encodeURIComponent(id)}/${encodeURIComponent(token)}/unlock`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password })
        },
        publicUnlockEnvelopeSchema
      ),
    getArtifactContent: (id, input) => {
      const format = input?.format;
      if (format === undefined) {
        return requestText(`/artifacts/${encodeURIComponent(id)}/content`, ["text/html", "text/markdown"]).then(
          (body) => ({
            format: body.mediaType === "text/markdown" ? "markdown" : "html",
            mediaType: body.mediaType,
            content: body.content
          })
        );
      }
      const mediaType = contentMediaTypes[format];
      const query = `?format=${format}`;
      return requestText(`/artifacts/${encodeURIComponent(id)}/content${query}`, mediaType).then((body) => ({
        format,
        mediaType: body.mediaType,
        content: body.content
      }));
    },
    exportArtifactPdf: async (id) => {
      const response = await send(`/artifacts/${encodeURIComponent(id)}/export.pdf`, { method: "GET" });
      if (!response.ok) {
        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        throw parseErrorPayload(payload, response.status, response.headers);
      }
      const received = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (received !== "application/pdf") {
        throw new FactroveApiError("The API returned an unexpected content type", {
          status: response.status,
          code: "INVALID_RESPONSE"
        });
      }
      let pdf: Uint8Array;
      try {
        pdf = new Uint8Array(await response.arrayBuffer());
      } catch {
        throw new FactroveApiError("The API returned an invalid content response", {
          status: response.status,
          code: "INVALID_RESPONSE"
        });
      }
      return {
        pdf,
        filename: parseContentDispositionFilename(response.headers.get("content-disposition"))
      };
    }
  };
}
