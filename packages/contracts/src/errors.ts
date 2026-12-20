export const apiErrorCatalog = [
  {
    status: [400, 404],
    code: "INVALID_REQUEST",
    description:
      "The request is missing a required field, has the wrong shape, or failed validation. Typical causes are a missing file, an invalid access type, view, format, folder, or artifact id, or invalid UTF-8. A folder nested deeper than 5 levels, a folder move that would contain itself, and an artifact placed in a folder the placement rules reject use this code. Unmatched non-public product routes also return 404 INVALID_REQUEST with message Not found."
  },
  {
    status: 400,
    code: "ORGANIZATION_REQUIRED",
    description:
      "The caller asked to share with an organization but has no current organization membership. Upload with accessType org_shared and PATCH /api/v1/artifacts/{id} for a private artifact both use this code."
  },
  {
    status: 403,
    code: "ORGANIZATION_SETUP_REQUIRED",
    description:
      "The caller is authenticated and has no organization membership. Product routes and API key create, list, and delete return this until POST /api/v1/onboarding/organization creates the first organization. POST /api/v1/invitations/accept is the authenticated exception: a session with no membership can accept an invitation. Health, public shares, get-session, and sign-out do not return this code."
  },
  {
    status: 409,
    code: "ORGANIZATION_SELECTION_REQUIRED",
    description:
      "The caller is authenticated, has more than one organization membership, and the session has no active organization that matches one of them. An API key has no active organization and uses the same rule."
  },
  {
    status: 409,
    code: "ORGANIZATION_EXISTS",
    description:
      "The signed-in user already has a membership. POST /api/v1/onboarding/organization creates no second organization. POST /api/v1/invitations/accept leaves the invitation pending and does not remove the existing membership."
  },
  {
    status: 409,
    code: "ORGANIZATION_CHANGED",
    description:
      "PATCH /api/v1/artifacts/{id} for a private artifact named an organizationId that is not the caller's current membership when the conditional UPDATE reads, or a deadlock, serialization failure, or lock timeout persisted after one retry. The artifact is not written. That UPDATE is the linearization point: an authorization change that commits after its snapshot can land before commit and does not cancel the share. About 16 seconds is the budget for the two attempts, not an endpoint deadline. An artifact that is already org_shared returns 200 instead."
  },
  {
    status: 401,
    code: "UNAUTHENTICATED",
    description:
      "The product route needs a session cookie or Authorization: Bearer API key, and neither was accepted. PATCH /api/v1/artifacts/{id} also returns this when the session was revoked or expired before the conditional update read it, and does not write. A revocation that commits after that snapshot does not cancel the share."
  },
  {
    status: 401,
    code: "PASSWORD_REQUIRED",
    description: "The public share is password protected and the request did not present a valid unlock grant or content ticket."
  },
  {
    status: 401,
    code: "PASSWORD_INCORRECT",
    description: "The password sent to the public unlock route did not match."
  },
  {
    status: 403,
    code: "FORBIDDEN",
    description:
      "A cookie-authenticated write used an Origin or Referer that is not WEB_ORIGIN or PUBLIC_BASE_URL, the caller is not an owner of the current organization for an invitation or member-removal route, the caller tried to remove themselves, or the target member is an owner."
  },
  {
    status: 403,
    code: "ACCESS_SUSPENDED",
    description:
      "Access to this organization is suspended. The message is Access to this organization is suspended."
  },
  {
    status: 403,
    code: "LIMIT_REACHED",
    description:
      "The organization reached a limit. The message names that limit. The members limit is named members."
  },
  {
    status: 404,
    code: "ARTIFACT_NOT_FOUND",
    description:
      "The artifact id is unknown, the caller cannot read it, or the public share token is not active. Rename and delete also use this body when the caller is not the creator, including an organization admin or another member who can read an org_shared artifact. Those cases share this body."
  },
  {
    status: 404,
    code: "FOLDER_NOT_FOUND",
    description:
      "The folder id is unknown, or the caller cannot read that folder. Rename, move, and delete use this same body when the caller is not the creator, including a member who can read an org_shared folder."
  },
  {
    status: 409,
    code: "FOLDER_NOT_EMPTY",
    description:
      "DELETE /api/v1/folders/{id} refuses a folder that still contains a child folder or an artifact. Nothing is deleted and no artifact is moved to the root."
  },
  {
    status: 409,
    code: "FOLDER_NAME_TAKEN",
    description:
      "A sibling folder in the same access scope already uses that name. The comparison is case-insensitive. A private folder and an org_shared folder may share a name, and the same name may exist under a different parent."
  },
  {
    status: 400,
    code: "FOLDER_LIMIT",
    description:
      "The organization already has 200 folders. Private folders and org_shared folders count together. The new folder is not stored."
  },
  {
    status: 409,
    code: "CONTENT_CONFLICT",
    description:
      "Another replace of the same artifact revision finished first. Upload again to replace the current content. Delete returns this code when concurrent replaces prevent deletion after eight attempts. Retry DELETE."
  },
  {
    status: 413,
    code: "FILE_TOO_LARGE",
    description:
      "The upload is larger than the 10 MiB limit. A JSON body larger than 102,400 bytes uses the same code with message The request is too large. A raw body larger than 1,048,576 bytes uses that same message."
  },
  {
    status: 413,
    code: "CONTENT_TOO_LARGE",
    description: "Stored content is larger than the HTML-to-Markdown conversion limit or the Markdown render limit."
  },
  {
    status: 415,
    code: "UNSUPPORTED_FILE_TYPE",
    description:
      "The upload is not a .html, .htm, .md, or .markdown file. A path that keeps the raw body also uses this code when Content-Encoding is not identity."
  },
  {
    status: 422,
    code: "CONTENT_TOO_COMPLEX",
    description: "HTML-to-Markdown conversion or stored-Markdown rendering exceeded its time, memory, or output limit."
  },
  {
    status: 429,
    code: "RATE_LIMITED",
    description:
      "Too many public views from one client address, too many password attempts, too many invitation sends, previews, or accepts, or too many requests for one API key. Password-attempt, invitation, and API-key 429 responses include Retry-After. Public-view 429 responses do not. Invitation send and resend limits are 10 per minute for the owner, 10 per minute for the organization, and 3 per hour for one organization and email, plus a 60 second cooldown stored on the invitation. Preview is 30 per minute per client address. Accept is 10 per minute per client address and session. An API key allows API_KEY_RATE_LIMIT_PER_MINUTE calls per minute, 600 when that variable is unset, on each API process. /mcp counts one call when the key is accepted and one more for each further JSON-RPC message. Those extra messages are not charged when the bucket cannot cover them, and that response is 429 with Retry-After. A batch with more messages than the per-minute limit is 400 INVALID_REQUEST and has no Retry-After. Browser sessions are not counted. Those counters live in each API process."
  },
  {
    status: 500,
    code: "INTERNAL_ERROR",
    description: "An unexpected persistence or service failure."
  },
  {
    status: 503,
    code: "ACCESS_CHECK_UNAVAILABLE",
    description:
      "Organization access could not be checked. Try again."
  },
  {
    status: 503,
    code: "STORAGE_UNAVAILABLE",
    description:
      "Object storage failed. A failed upload leaves no artifact row. A failed artifact delete keeps the row. The object may already be gone, so retry DELETE."
  },
  {
    status: 503,
    code: "CONVERSION_UNAVAILABLE",
    description: "The Markdown conversion worker pool is full. This response does not include Retry-After."
  },
  {
    status: 503,
    code: "RENDER_UNAVAILABLE",
    description: "The stored-Markdown render worker pool is full. This response does not include Retry-After."
  },
  {
    status: 503,
    code: "UNLOCK_UNAVAILABLE",
    description: "Password verification is busy because the process-wide Argon2 gate is saturated or every remaining share check slot is in flight. Includes Retry-After."
  },
  {
    status: 404,
    code: "INVITATION_NOT_FOUND",
    description:
      "No invitation with that id belongs to the caller's organization. An id from another organization uses the same response."
  },
  {
    status: 404,
    code: "INVITATION_INVALID",
    description:
      "The invitation token is unknown, expired, revoked, or already used. Those cases share one response. The token is not included."
  },
  {
    status: 403,
    code: "INVITATION_EMAIL_MISMATCH",
    description:
      "The signed-in account's email does not match the invitation. The invitation stays pending."
  },
  {
    status: 403,
    code: "EMAIL_VERIFICATION_REQUIRED",
    description:
      "The signed-in account has not confirmed its email. The invitation stays pending."
  },
  {
    status: 409,
    code: "ALREADY_MEMBER",
    description:
      "That email already belongs to a member of this organization. The response does not say whether the address has an account or a membership in any other organization."
  },
  {
    status: 409,
    code: "INVITATION_PENDING",
    description:
      "A pending invitation for this email already exists in the organization. Resend that invitation instead of creating another."
  },
  {
    status: 409,
    code: "INVITATION_CLOSED",
    description: "The invitation was accepted or canceled. Send a new invitation."
  },
  {
    status: 503,
    code: "EMAIL_UNAVAILABLE",
    description:
      "The invitation was stored, and the email could not be queued. Resend to try again. Retry-After is set. The provider error is not included."
  },
  {
    status: 404,
    code: "MEMBER_NOT_FOUND",
    description:
      "No member with that id belongs to the caller's organization. An id from another organization uses the same response. The response does not say whether the id exists elsewhere."
  },
  {
    status: 409,
    code: "MEMBER_CHANGED",
    description:
      "The member or the chosen recipient changed before the removal could commit. A second removal of the same member, or a recipient who was already removed from this organization, uses this code. Refresh and try again."
  }
] as const;

export type ApiErrorCode = (typeof apiErrorCatalog)[number]["code"];
