import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
  accessTypeSchema,
  artifactDtoSchema,
  artifactTypeSchema,
  projectDtoSchema,
  ARTIFACT_TYPE_MESSAGE,
  DEFAULT_ARTIFACT_TYPE,
  artifactNameFromFilename,
  ARTIFACT_NAME_MESSAGE,
  createShareRequestSchema,
  normalizeArtifactName,
  ORGANIZATION_CHANGED_MESSAGE,
  RENAME_ARTIFACT_REQUEST_MESSAGE,
  UPDATE_ARTIFACT_ACCESS_REQUEST_MESSAGE,
  UPDATE_ARTIFACT_TYPE_REQUEST_MESSAGE,
  renameArtifactRequestSchema,
  updateArtifactTypeRequestSchema,
  updateArtifactProjectRequestSchema,
  updateArtifactAccessRequestSchema,
  UPDATE_ARTIFACT_PROJECT_REQUEST_MESSAGE,
  PROJECT_NOT_FOUND_MESSAGE,
  publicArtifactSchema,
  publicUnlockRequestSchema,
  shareStateSchema,
  type AccessType,
  type ArtifactDto,
  type ArtifactType,
  type ArtifactView,
  type ContentFormat,
  type CreateShareRequest,
  type PublicArtifact,
  type PublicUnlockEnvelope,
  type ShareState,
  type UpdateArtifactAccessRequest,
  type UpdateArtifactProjectRequest,
  type StoredMimeType,
} from "@factrove/contracts";
import { Prisma } from "@prisma/client";
import {
  ArtifactMembershipError,
  ArtifactProjectNotFoundError,
  ArtifactsRepository,
  PrismaService,
  type ArtifactRecord,
} from "../database/index.js";
import { ENTITLEMENTS, type Entitlements } from "../entitlements/entitlements.js";
import { ArtifactPdfError, renderArtifactPdf } from "../rendering/artifact-pdf.js";
import { convertHtmlToMarkdown } from "../rendering/convert-html-to-markdown.js";
import { HtmlConversionError, readBoundedHtml } from "../rendering/html-to-markdown.js";
import { ActorService, type Actor, type ActorWithOrganization, type HeaderSource } from "../auth/actor.service.js";
import {
  artifactContentUrl,
  contentGrantAllows,
  grantedContentUrl,
  type ContentGrantIssuer,
} from "../auth/content-grant.js";
import { MarkdownRenderError } from "../rendering/markdown-document.js";
import { renderMarkdown } from "../rendering/render-markdown.js";
import {
  artifactObjectKey,
  immutableContentKey,
  isStoredMimeType,
  mimeTypeForFilename,
  publicFilename,
  rejectArtifactUpload,
  storedFormatOf,
  storedObjectKey,
} from "../rendering/html-policy.js";
import { argon2VerifyGate } from "../sharing/argon2-gate.js";
import { PasswordAttemptLimiter } from "../sharing/password-attempt-limit.js";
import { browserOrigins } from "../sharing/public-origin.js";
import { PublicViewLimiter } from "../sharing/public-view-limit.js";
import {
  deriveShareGrantKey,
  mintShareGrant,
  mintShareTicket,
  readShareTicket,
  shareGrantAllows,
  ShareTicketLedger,
  type ShareGrantScope,
} from "../sharing/share-grant.js";
import {
  artifactShareUrl,
  artifactViewerUrl,
  createShareToken,
  hashShareToken,
  isShareToken,
  publicContentUrl,
  ticketedContentUrl,
  withQuery,
} from "../sharing/share-link.js";
import { hashSharePassword, sharePasswordFingerprint, verifySharePassword } from "../sharing/share-password.js";
import { decryptShareToken, deriveShareTokenKey, encryptShareToken } from "../sharing/share-token-cipher.js";
import { decideContentPublish } from "./replace-content.js";
import { BLOB_STORE, BlobNotFoundError, BlobStoreUnavailableError, type BlobStore } from "../storage/index.js";
import { API_CONFIG, type ApiConfig } from "./api-config.js";
import { ApiErrorException } from "./api-error.js";

// A replace can commit between the object delete and the conditional row delete.
// Each attempt reads the row that won and removes that object. Eight is enough for
// a burst of replaces without spinning if they never stop.
const DELETE_REPLACE_ATTEMPTS = 8;

const IDENTITY_FIELDS = [
  "creatorUserId",
  "creator_user_id",
  "organizationId",
  "organization_id",
  "userId",
  "user_id",
] as const;

@Injectable()
export class ArtifactsService {
  private readonly logger = new Logger(ArtifactsService.name);

  constructor(
    @Inject(ArtifactsRepository) private readonly artifacts: ArtifactsRepository,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(PublicViewLimiter) private readonly publicViews: PublicViewLimiter,
    @Inject(PasswordAttemptLimiter) private readonly passwordAttempts: PasswordAttemptLimiter,
    @Inject(ShareTicketLedger) private readonly tickets: ShareTicketLedger,
    @Inject(ENTITLEMENTS) private readonly entitlements: Entitlements,
  ) {}

  async upload(request: HeaderSource, file: unknown, body: unknown): Promise<ArtifactDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const fields = formFields(body);
    assertNoIdentityFields(fields);
    const accessType = readAccessType(fields);
    const artifactType = readSubmittedType(fields) ?? DEFAULT_ARTIFACT_TYPE;
    const upload = readUpload(file);
    if (!upload) {
      throw new ApiErrorException(400, "INVALID_REQUEST", "Send exactly one file.");
    }

    const violation = rejectArtifactUpload(upload.filename, upload.bytes);
    if (violation) {
      throw new ApiErrorException(violation.status, violation.code, violation.message);
    }
    const mimeType = requiredMimeType(upload.filename);
    const submittedName = readSubmittedName(fields);
    const projectId = readSubmittedProjectId(fields);
    const name = submittedName === undefined ? artifactNameFromFilename(upload.filename) : submittedName;

    const id = randomUUID();
    const objectKey = immutableContentKey(id, randomUUID(), mimeType);
    try {
      await this.blobs.put({
        objectKey,
        body: upload.bytes,
        contentType: mimeType,
      });
    } catch (error) {
      await this.deleteStoredQuietly(objectKey);
      throw error;
    }

    try {
      if (!actor.membershipId) {
        throw new ArtifactMembershipError();
      }
      const record = await this.artifacts.create({
        id,
        creatorUserId: actor.user.id,
        organizationId: actor.organization.id,
        accessType,
        type: artifactType,
        projectId: projectId ?? null,
        mimeType,
        sizeBytes: upload.bytes.byteLength,
        name,
        objectKey,
        uploadedAt: new Date(),
        membership: {
          memberId: actor.membershipId,
          sessionId: actor.sessionId,
          apiKeyId: actor.apiKey?.id ?? null,
        },
      });
      return this.toDto(record, null, actor.organization.id);
    } catch (error) {
      await this.deleteOrphan(id, objectKey);
      if (error instanceof ArtifactProjectNotFoundError) {
        throw projectNotFound();
      }
      if (error instanceof ArtifactMembershipError) {
        throw new ApiErrorException(403, "FORBIDDEN", "You are no longer a member of this organization.");
      }
      throw error;
    }
  }

  async replaceContent(request: HeaderSource, id: string, file: unknown, body: unknown): Promise<ArtifactDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const record = await this.requireOwner(request, id);
    const fields = formFields(body);
    assertNoIdentityFields(fields);
    if (Object.hasOwn(fields, "accessType")) {
      throw new ApiErrorException(400, "INVALID_REQUEST", "accessType cannot be changed when replacing content.");
    }
    const upload = readUpload(file);
    if (!upload) {
      throw new ApiErrorException(400, "INVALID_REQUEST", "Send exactly one file.");
    }
    const violation = rejectArtifactUpload(upload.filename, upload.bytes);
    if (violation) {
      throw new ApiErrorException(violation.status, violation.code, violation.message);
    }
    const mimeType = requiredMimeType(upload.filename);
    const name = readSubmittedName(fields);
    const artifactType = readSubmittedType(fields);

    const replaced = await this.publishReplacement(record, upload.bytes, mimeType, name, artifactType);
    return this.toDto(replaced, null, actor.organization.id);
  }

  // Owner only. private -> org_shared in the organization the caller confirmed, or org_shared -> private.
  // Sharing: already org_shared is a 200 with no write, before the current organization is compared.
  // A private row re-checks membership and the session in the update statement. A session that
  // was revoked or expired before that write is 401 and does not write.
  async updateAccess(request: HeaderSource, id: string, readBody: () => unknown): Promise<ArtifactDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const record = await this.artifacts.findById(id);
    if (!record || record.deletionClaim || !this.ownsInKeyOrganization(actor, record)) {
      throw artifactNotFound();
    }
    await this.actors.ensureOrganizationAccessById(record.organizationId);
    const confirmed = readUpdateAccessBody(readBody());
    const issuer = this.grantIssuer(request, actor);
    if (confirmed.accessType === "private") {
      return this.makePrivate(actor, record.id, issuer);
    }
    if (record.accessType === "org_shared") {
      return this.toDto(record, issuer, actor.organization.id);
    }
    if (confirmed.organizationId !== actor.organization.id) {
      throw new ApiErrorException(409, "ORGANIZATION_CHANGED", ORGANIZATION_CHANGED_MESSAGE);
    }
    const outcome = await this.artifacts.shareWithOrganization({
      id: record.id,
      creatorUserId: actor.user.id,
      organizationId: confirmed.organizationId,
      sessionId: actor.sessionId,
      apiKeyOrganizationId: actor.via === "api-key" ? actor.organization.id : null,
    });
    if (outcome.outcome === "not-found") {
      throw artifactNotFound();
    }
    if (outcome.outcome === "unauthenticated") {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
    }
    if (outcome.outcome === "organization-required") {
      throw new ApiErrorException(
        400,
        "ORGANIZATION_REQUIRED",
        "Organization sharing requires membership in an organization.",
      );
    }
    if (outcome.outcome === "organization-changed") {
      throw new ApiErrorException(409, "ORGANIZATION_CHANGED", ORGANIZATION_CHANGED_MESSAGE);
    }
    if (outcome.outcome === "already") {
      if (outcome.record.organizationId !== record.organizationId) {
        throw new ApiErrorException(409, "ORGANIZATION_CHANGED", ORGANIZATION_CHANGED_MESSAGE);
      }
      return this.toDto(outcome.record, issuer, actor.organization.id);
    }
    return this.toDto(outcome.record, issuer, actor.organization.id);
  }

  // The repository reads the row again under lock, so nothing read above decides the write.
  private async makePrivate(actor: ActorWithOrganization, id: string, issuer: ContentGrantIssuer | null): Promise<ArtifactDto> {
    const outcome = await this.artifacts.makePrivate({
      id,
      creatorUserId: actor.user.id,
      sessionId: actor.sessionId,
      apiKeyOrganizationId: actor.via === "api-key" ? actor.organization.id : null,
    });
    if (outcome.outcome === "not-found") {
      throw artifactNotFound();
    }
    if (outcome.outcome === "unauthenticated") {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
    }
    if (outcome.outcome === "conflict") {
      throw new ApiErrorException(409, "ORGANIZATION_CHANGED", ORGANIZATION_CHANGED_MESSAGE);
    }
    return this.toDto(outcome.record, issuer, actor.organization.id);
  }

  // Owner only. The name changes. Content, access, organization, and share columns do not.
  async rename(request: HeaderSource, id: string, readBody: () => unknown): Promise<ArtifactDto> {
    const record = await this.requireOwner(request, id);
    const name = readRenameName(readBody());
    const updated = await this.artifacts.rename(record.id, name, ownerOf(record));
    if (!updated) {
      throw artifactNotFound();
    }
    const actor = await this.actors.resolve(request);
    return this.toDto(updated, this.grantIssuer(request, actor), actor?.organization?.id ?? null);
  }

  // Owner only. The type changes. Content, name, access, organization, and share columns do not.
  // The write must match the creator and the organization that were read and checked.
  // A re-home that lands first is 404 and leaves the type unchanged.
  async updateType(request: HeaderSource, id: string, readBody: () => unknown): Promise<ArtifactDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const record = await this.requireOwner(request, id);
    const type = readUpdateType(readBody());
    const updated = await this.artifacts.updateType({
      id: record.id,
      type,
      creatorUserId: record.creatorUserId,
      organizationId: record.organizationId,
    });
    if (!updated) {
      throw artifactNotFound();
    }
    return this.toDto(updated, this.grantIssuer(request, actor), actor.organization.id);
  }

  // Owner only. Links, changes, or clears the project in the caller's active
  // organization. The artifact must be in that organization too, and the project
  // lookup is scoped to the same organization so another organization's id is 404.
  async updateProject(request: HeaderSource, id: string, readBody: () => unknown): Promise<ArtifactDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const record = await this.requireOwner(request, id);
    if (record.organizationId !== actor.organization.id) {
      throw artifactNotFound();
    }
    const projectId = readUpdateArtifactProjectBody(readBody());
    let updated: ArtifactRecord | null;
    try {
      updated = await this.artifacts.updateProject({
        id: record.id,
        creatorUserId: record.creatorUserId,
        organizationId: record.organizationId,
        projectId,
        membershipId: actor.membershipId,
        sessionId: actor.sessionId,
        apiKeyId: actor.apiKey?.id ?? null,
      });
    } catch (error) {
      if (error instanceof ArtifactProjectNotFoundError) {
        throw projectNotFound();
      }
      throw error;
    }
    if (!updated) {
      throw artifactNotFound();
    }
    return this.toDto(updated, this.grantIssuer(request, actor), actor.organization.id);
  }

  // Claims the row, or resumes a claim that is already there, then deletes
  // that revision's object and the row. A claim is never cleared.
  attachDeletionAudit(db: Prisma.TransactionClient, ids: readonly string[], auditId: string): Promise<void> {
    return this.artifacts.attachDeletionAudit(db, ids, auditId);
  }

  claimArtifactsForRemoval(
    db: Prisma.TransactionClient,
    input: {
      ids: readonly string[];
      token: string;
      fromUserId: string;
      toUserId: string;
      organizationId: string;
      auditId: string;
    },
  ): Promise<number> {
    return this.artifacts.claimArtifactsForRemoval(db, input);
  }

  claimOrganizationForPurge(organizationId: string): Promise<string[]> {
    return this.artifacts.claimOrganizationForPurge(organizationId, randomUUID());
  }

  async deleteArtifact(request: HeaderSource, id: string, audit?: { auditId: string }): Promise<void> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const caller = { userId: actor.user.id, organizationId: actor.organization.id };
    // Eligibility is decided before any later absence can become success.
    // A row in another organization, or one this caller cannot delete, is 404.
    const allowed = await this.artifacts.callerMayDelete(id, caller);
    if (!allowed) {
      throw artifactNotFound();
    }
    const outcome = await this.completeDeletion(id, audit?.auditId, actor);
    if (outcome === "deleted") {
      return;
    }
    const presence = await this.rowPresence(id);
    if (presence === "gone") {
      return;
    }
    if (outcome === "missing" && presence === "present") {
      throw artifactNotFound();
    }
    if (outcome === "conflict" && presence === "present") {
      throw new ApiErrorException(
        409,
        "CONTENT_CONFLICT",
        "Another replace finished first. Delete again to remove the current artifact.",
      );
    }
    if (outcome === "failed") {
      throw new ApiErrorException(503, "STORAGE_UNAVAILABLE", "Object storage is unavailable.");
    }
    throw new Error("Unable to reconcile artifact deletion.");
  }

  // Resumes a claimed deletion, or claims the row when the caller is the creator
  // in their active organization. "deleted" means the row is gone, including when
  // another finisher removed it first. "failed" leaves the claim in place.
  // "missing" means this caller cannot delete the row.
  async completeDeletion(
    id: string,
    auditId: string | undefined,
    actor: ActorWithOrganization | null,
  ): Promise<"deleted" | "failed" | "missing" | "conflict"> {
    let record = await this.artifacts.findById(id);
    if (!record) {
      if (auditId) {
        await this.artifacts.noteDeleted(auditId, id);
      }
      return "deleted";
    }
    const caller = actor === null ? null : { userId: actor.user.id, organizationId: actor.organization.id };
    for (let attempt = 0; attempt < DELETE_REPLACE_ATTEMPTS; attempt += 1) {
      let claim = await this.artifacts.readDeletionClaim(record.id);
      if (!claim) {
        if (!caller) {
          return this.deletedIfGone(id, auditId, "missing");
        }
        const token = randomUUID();
        const claimed = await this.artifacts.claimDeletion({
          id: record.id,
          token,
          creatorUserId: caller.userId,
          organizationId: caller.organizationId,
          contentRevision: record.contentRevision,
          objectKey: record.objectKey,
          ...(auditId === undefined ? {} : { auditId }),
        });
        claim = await this.artifacts.readDeletionClaim(record.id);
        if (!claimed && !claim) {
          const current = await this.artifacts.findById(record.id);
          if (!current) {
            if (auditId) {
              await this.artifacts.noteDeleted(auditId, id);
            }
            return "deleted";
          }
          if (current.contentRevision !== record.contentRevision || current.objectKey !== record.objectKey) {
            record = current;
            continue;
          }
          return this.deletedIfGone(id, auditId, "missing");
        }
      }
      if (!claim) {
        const current = await this.artifacts.findById(record.id);
        if (!current) {
          if (auditId) {
            await this.artifacts.noteDeleted(auditId, id);
          }
          return "deleted";
        }
        return this.deletedIfGone(id, auditId, "missing");
      }
      if (caller && !(await this.artifacts.callerMayFinishDeletion(record.id, claim.token, caller))) {
        const current = await this.artifacts.findById(record.id);
        if (!current) {
          if (auditId) {
            await this.artifacts.noteDeleted(auditId, id);
          }
          return "deleted";
        }
        return this.deletedIfGone(id, auditId, "missing");
      }
      const objectKey = storedObjectKey(record.id, claim.objectKey);
      try {
        await this.blobs.delete(objectKey);
      } catch (error) {
        if (!(error instanceof BlobNotFoundError)) {
          return this.deletedIfGone(id, auditId, "failed");
        }
      }
      const removed = await this.artifacts.finishDeletion({
        id: record.id,
        token: claim.token,
        contentRevision: claim.contentRevision,
        objectKey: claim.objectKey,
        caller,
        ...(auditId === undefined ? {} : { alsoAuditId: auditId }),
      });
      if (removed) {
        return "deleted";
      }
      const current = await this.artifacts.findById(record.id);
      if (!current) {
        if (auditId) {
          await this.artifacts.noteDeleted(auditId, id);
        }
        return "deleted";
      }
      if (!current.deletionClaim && (current.contentRevision !== record.contentRevision || current.objectKey !== record.objectKey)) {
        record = current;
        continue;
      }
      if (caller && !(await this.artifacts.callerMayFinishDeletion(current.id, claim.token, caller))) {
        return this.deletedIfGone(id, auditId, "missing");
      }
      record = current;
    }
    return this.deletedIfGone(id, auditId, "conflict");
  }

  // Confirmed absence is success. A read that fails does not say the row is gone.
  private async deletedIfGone(
    id: string,
    auditId: string | undefined,
    otherwise: "failed" | "missing" | "conflict",
  ): Promise<"deleted" | "failed" | "missing" | "conflict"> {
    const presence = await this.rowPresence(id);
    if (presence === "gone") {
      if (auditId) {
        await this.artifacts.noteDeleted(auditId, id);
      }
      return "deleted";
    }
    if (presence === "unknown" && otherwise === "failed") {
      return "failed";
    }
    return otherwise;
  }

  private async rowPresence(id: string): Promise<"present" | "gone" | "unknown"> {
    try {
      const current = await this.artifacts.findById(id);
      return current ? "present" : "gone";
    } catch {
      return "unknown";
    }
  }

  async list(
    request: HeaderSource,
    view: ArtifactView,
    type?: ArtifactType,
    state?: "deletion_pending",
    projectId?: string,
  ): Promise<ArtifactDto[]> {
    const actor = await this.actors.requireCurrentOrganization(request);
    if (state === "deletion_pending") {
      await this.requireDeletionListOwner(actor);
      let records: ArtifactRecord[];
      try {
        records = await this.artifacts.listPendingDeletions(actor.organization.id, type, projectId);
      } catch (error) {
        if (error instanceof ArtifactProjectNotFoundError) {
          throw projectNotFound();
        }
        throw error;
      }
      return records.map((record) => this.toDto(record, null, actor.organization.id));
    }
    let records: ArtifactRecord[];
    try {
      records = await this.artifacts.list({
        view,
        ...(type === undefined ? {} : { type }),
        ...(projectId === undefined ? {} : { projectId }),
        userId: actor.user.id,
        organizationId: actor.organization.id,
        mineOrganizationId: actor.via === "api-key" ? actor.organization.id : undefined,
      });
    } catch (error) {
      if (error instanceof ArtifactProjectNotFoundError) {
        throw projectNotFound();
      }
      throw error;
    }
    const otherOrganizationIds = [
      ...new Set(records.map((record) => record.organizationId)),
    ].filter((id) => id !== actor.organization.id);
    const suspendedOrganizations = new Set<string>();
    if (otherOrganizationIds.length > 0) {
      const statuses = await Promise.all(
        otherOrganizationIds.map((id) => this.actors.organizationAccess(id)),
      );
      otherOrganizationIds.forEach((id, index) => {
        if (statuses[index]?.status === "suspended") {
          suspendedOrganizations.add(id);
        }
      });
    }
    return records
      .filter((record) => !suspendedOrganizations.has(record.organizationId))
      .map((record) => this.toDto(record, null, actor.organization.id));
  }

  async shareState(request: HeaderSource, id: string): Promise<ShareState> {
    return this.toShareState(await this.requireOwner(request, id));
  }

  async createShare(request: HeaderSource, id: string, readBody: () => unknown): Promise<ShareState> {
    const owned = await this.requireOwner(request, id);
    const input = readCreateShareInput(readBody());
    if (input.password !== undefined) {
      await this.entitlements.assert(owned.organizationId, "share.password");
    }
    const passwordHash = input.password === undefined ? undefined : await hashSharePassword(input.password);
    return this.toShareState(await this.ensureShare(request, owned, passwordHash));
  }

  async removeSharePassword(request: HeaderSource, id: string): Promise<ShareState> {
    const record = await this.requireOwner(request, id);
    if (!this.readShareToken(record) || !record.shareTokenHash || !record.sharePasswordHash) {
      return this.toShareState(record);
    }
    const updated = await this.artifacts.clearSharePassword(record.id, record.shareTokenHash, ownerOf(record));
    if (updated) {
      return this.toShareState(updated);
    }
    const current = await this.artifacts.findOwned(record.id, ownerOf(record));
    if (!current) {
      throw artifactNotFound();
    }
    return this.toShareState(current);
  }

  private async ensureShare(
    request: HeaderSource,
    record: ArtifactRecord,
    passwordHash?: string,
  ): Promise<ArtifactRecord> {
    if (this.readShareToken(record) && record.shareTokenHash) {
      if (passwordHash === undefined) {
        return record;
      }
      const updated = await this.artifacts.setSharePassword(record.id, record.shareTokenHash, passwordHash, ownerOf(record));
      if (!updated) {
        throw artifactNotFound();
      }
      return updated;
    }
    if (record.shareTokenHash) {
      await this.artifacts.clearShare(record.id, ownerOf(record));
    }
    const token = createShareToken();
    let saved: ArtifactRecord | null;
    try {
      saved = await this.artifacts.saveShare(
        record.id,
        encryptShareToken(token, this.shareKey(), record.id),
        hashShareToken(token),
        passwordHash ?? null,
        ownerOf(record),
      );
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown";
      this.logger.error(`Could not store a public share (${code}).`);
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    if (!saved?.shareToken) {
      const current = await this.artifacts.findOwned(record.id, ownerOf(record));
      if (!current) {
        throw artifactNotFound();
      }
      if (current.shareToken && current.shareTokenHash) {
        if (passwordHash === undefined) {
          return current;
        }
        const updated = await this.artifacts.setSharePassword(current.id, current.shareTokenHash, passwordHash, ownerOf(current));
        if (!updated) {
          throw artifactNotFound();
        }
        return updated;
      }
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    return saved;
  }

  async revokeShare(request: HeaderSource, id: string): Promise<ShareState> {
    const record = await this.requireOwner(request, id);
    if (!record.shareTokenHash) {
      return { shared: false, shareUrl: null, passwordProtected: false };
    }
    const cleared = await this.artifacts.clearShare(record.id, ownerOf(record));
    if (!cleared) {
      throw artifactNotFound();
    }
    return this.toShareState(cleared);
  }

  async openPublic(id: string, token: string, clientIp: string | null, grant: unknown): Promise<PublicArtifact> {
    this.chargePublicView(clientIp, "view");
    const record = await this.findPublic(id, token);
    const notice = await this.actors.publicShareNotice(record.organizationId);
    if (notice !== null) {
      throw new ApiErrorException(403, "ACCESS_SUSPENDED", notice);
    }
    const scope = this.grantScope(record);
    if (scope && !shareGrantAllows(grant, scope, this.grantKey())) {
      throw passwordRequired();
    }
    const mimeType = requiredStoredMimeType(record.mimeType);
    const contentUrl = viewerContentUrl(
      scope
        ? ticketedContentUrl(this.config.apiPublicOrigin, record.id, token, mintShareTicket(scope, this.grantKey()))
        : publicContentUrl(this.config.apiPublicOrigin, record.id, token),
      mimeType,
    );
    return publicArtifactSchema.parse({
      id: record.id,
      filename: publicFilename(record.id, mimeType),
      name: record.name,
      mimeType,
      storedFormat: storedFormatOf(mimeType),
      sizeBytes: record.sizeBytes,
      uploadedAt: record.uploadedAt.toISOString(),
      contentUrl,
      passwordProtected: scope !== null,
    });
  }

  async openPublicContent(
    id: string,
    token: string,
    clientIp: string | null,
    ticket: unknown,
    format: ContentFormat | undefined,
  ): Promise<OpenedArtifactContent> {
    this.chargePublicView(clientIp, "content");
    const record = await this.findPublic(id, token);
    const notice = await this.actors.publicShareNotice(record.organizationId);
    if (notice !== null) {
      throw new ApiErrorException(403, "ACCESS_SUSPENDED", notice);
    }
    const scope = this.grantScope(record);
    if (scope) {
      const redeemable = readShareTicket(ticket, scope, this.grantKey());
      if (!redeemable || !this.tickets.redeem(redeemable.nonce, redeemable.expiresAtMs)) {
        throw passwordRequired();
      }
    }
    if (record.mimeType === "text/html" && format === "markdown") {
      throw new ApiErrorException(400, "INVALID_REQUEST", "Public links do not convert HTML to Markdown.");
    }
    return this.loadContent(record, format);
  }

  // Invalid bodies are rejected before any bucket is touched. The client failure budget is
  // reserved before lookup and refunded after a match or an infrastructure error. An in-flight
  // share check is reserved before Argon2 so concurrent wrongs cannot overshoot the confirmed
  // cap; a match or server error releases it, and a wrong password converts it to a confirmed
  // failure. Exhausted confirmed failures are 429 with no hash work. When the cap still has
  // room but every remaining slot is in flight, unlock is 503 like a saturated gate and still
  // spends the per-IP verify budget. Every verify spends that budget; a saturated gate keeps
  // the charge. Recent confirmed failures add a short delay before verify, not a rejection.
  // The process-wide gate is held only around Argon2.
  async unlockPublic(
    id: string,
    token: string,
    clientIp: string | null,
    readBody: () => unknown,
  ): Promise<PublicUnlockEnvelope> {
    const password = readUnlockPassword(readBody());
    const clientCharge = this.passwordAttempts.reserveClient(clientIp);
    if (!clientCharge) {
      throw tooManyPasswordAttempts(this.passwordAttempts.clientRetryAfterSeconds(clientIp));
    }
    let record: ArtifactRecord & { uploadedAt: Date };
    try {
      record = await this.findPublic(id, token);
    } catch (error) {
      if (!(error instanceof ApiErrorException && error.status === 404)) {
        this.passwordAttempts.refundClient(clientCharge);
      }
      throw error;
    }
    let notice: string | null;
    try {
      notice = await this.actors.publicShareNotice(record.organizationId);
    } catch (error) {
      this.passwordAttempts.refundClient(clientCharge);
      throw error;
    }
    if (notice !== null) {
      this.passwordAttempts.refundClient(clientCharge);
      throw new ApiErrorException(403, "ACCESS_SUSPENDED", notice);
    }
    const scope = this.grantScope(record);
    if (!scope || !record.sharePasswordHash || !record.shareTokenHash) {
      this.passwordAttempts.refundClient(clientCharge);
      return { grant: null };
    }
    const shareTokenHash = record.shareTokenHash;
    const delayMs = this.passwordAttempts.shareDelayMs(shareTokenHash);
    const admission = this.passwordAttempts.beginShareCheck(shareTokenHash);
    if (admission === "locked") {
      this.passwordAttempts.refundClient(clientCharge);
      throw tooManyPasswordAttempts(this.passwordAttempts.shareRetryAfterSeconds(shareTokenHash));
    }
    if (admission === "busy") {
      if (!this.passwordAttempts.reserveVerify(clientIp)) {
        this.passwordAttempts.refundClient(clientCharge);
        throw tooManyPasswordAttempts(this.passwordAttempts.verifyRetryAfterSeconds(clientIp));
      }
      this.passwordAttempts.refundClient(clientCharge);
      throw unlockBusy();
    }
    if (!this.passwordAttempts.reserveVerify(clientIp)) {
      this.passwordAttempts.releaseShareCheck(shareTokenHash);
      this.passwordAttempts.refundClient(clientCharge);
      throw tooManyPasswordAttempts(this.passwordAttempts.verifyRetryAfterSeconds(clientIp));
    }
    try {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (!this.passwordAttempts.tryBeginVerify(clientIp)) {
        throw tooManyPasswordAttempts(1);
      }
      try {
        if (!argon2VerifyGate.tryAcquire()) {
          throw unlockBusy();
        }
        try {
          if (!(await verifySharePassword(password, record.sharePasswordHash))) {
            throw new ApiErrorException(401, "PASSWORD_INCORRECT", "That password is not right.");
          }
          this.passwordAttempts.releaseShareCheck(shareTokenHash);
          this.passwordAttempts.refundClient(clientCharge);
          const grant = mintShareGrant(scope, this.grantKey());
          return { grant: { token: grant.token, expiresAt: grant.expiresAt.toISOString() } };
        } finally {
          argon2VerifyGate.release();
        }
      } finally {
        this.passwordAttempts.endVerify(clientIp);
      }
    } catch (error) {
      if (error instanceof ApiErrorException && error.status === 401) {
        this.passwordAttempts.confirmShareFailure(shareTokenHash);
      } else {
        this.passwordAttempts.releaseShareCheck(shareTokenHash);
        this.passwordAttempts.refundClient(clientCharge);
      }
      throw error;
    }
  }

  framingOrigins(): readonly string[] {
    return browserOrigins(this.config.webOrigin, this.config.publicBaseUrl);
  }

  async getById(request: HeaderSource, id: string): Promise<ArtifactDto> {
    const actor = await this.actors.resolve(request);
    const record = await this.requireReadable(request, id, undefined, undefined);
    return this.toDto(record, this.grantIssuer(request, actor), actor?.organization?.id ?? null);
  }

  async openContent(
    request: HeaderSource,
    id: string,
    format: ContentFormat | undefined,
    accessToken: unknown,
  ): Promise<OpenedArtifactContent> {
    const record = await this.requireReadable(request, id, accessToken, format);
    return this.loadContent(record, format);
  }

  async exportPdf(request: HeaderSource, id: string): Promise<ExportedArtifactPdf> {
    const record = await this.requireReadable(request, id, undefined, undefined);
    if (record.mimeType !== "text/html" && record.mimeType !== "text/markdown") {
      throw new ApiErrorException(415, "UNSUPPORTED_FILE_TYPE", "Only HTML and Markdown artifacts can be exported as PDF.");
    }
    const pointer = this.contentPointer(record);
    try {
      const stored = await this.blobs.get(pointer.objectKey);
      const bytes = await readBoundedHtml(stored.body);
      const source = decodeUtf8(bytes);
      const markdown = record.mimeType === "text/html" ? await convertHtmlToMarkdown(source) : source;
      const pdf = await renderArtifactPdf(record.name ?? "", markdown);
      return { pdf, filename: pdfDownloadFilename(record.name) };
    } catch (error) {
      if (error instanceof BlobNotFoundError) {
        throw artifactNotFound();
      }
      if (error instanceof BlobStoreUnavailableError || error instanceof ApiErrorException) {
        throw error;
      }
      const conversion = markdownConversionError(error);
      if (conversion) {
        throw conversion;
      }
      const pdfError = artifactPdfError(error);
      if (pdfError) {
        throw pdfError;
      }
      this.logger.error("Could not export artifact as PDF");
      this.logger.error(error instanceof Error ? error.message : "Unknown export error");
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
  }

  private async loadContent(record: ArtifactRecord, format: ContentFormat | undefined): Promise<OpenedArtifactContent> {
    const mimeType = requiredStoredMimeType(record.mimeType);
    const native = storedFormatOf(mimeType);
    const requested = format ?? native;
    if (requested === native) {
      return this.openStored(record, mimeType);
    }
    if (mimeType === "text/html") {
      return this.convertStoredHtml(record);
    }
    return this.renderStoredMarkdown(record);
  }

  private async openStored(record: ArtifactRecord, mimeType: StoredMimeType): Promise<OpenedArtifactContent> {
    const pointer = this.contentPointer(record);
    let stored: { body: AsyncIterable<Uint8Array> };
    try {
      stored = await this.blobs.get(pointer.objectKey);
    } catch (error) {
      if (error instanceof BlobNotFoundError) {
        throw artifactNotFound();
      }
      throw error;
    }
    if (mimeType === "text/markdown") {
      return { delivery: "stored-markdown", sizeBytes: pointer.sizeBytes, body: stored.body };
    }
    return { delivery: "stored-html", sizeBytes: pointer.sizeBytes, body: stored.body };
  }

  private async convertStoredHtml(record: ArtifactRecord): Promise<OpenedArtifactContent> {
    const pointer = this.contentPointer(record);
    let stored: { body: AsyncIterable<Uint8Array> };
    try {
      stored = await this.blobs.get(pointer.objectKey);
    } catch (error) {
      if (error instanceof BlobNotFoundError) {
        throw artifactNotFound();
      }
      throw error;
    }
    try {
      const bytes = await readBoundedHtml(stored.body);
      const markdown = await convertHtmlToMarkdown(decodeUtf8(bytes));
      return { delivery: "converted-markdown", body: Buffer.from(markdown, "utf8") };
    } catch (error) {
      if (error instanceof BlobNotFoundError) {
        throw artifactNotFound();
      }
      if (error instanceof BlobStoreUnavailableError || error instanceof ApiErrorException) {
        throw error;
      }
      const conversion = markdownConversionError(error);
      if (conversion) {
        throw conversion;
      }
      this.logger.error("Could not convert artifact HTML to Markdown");
      this.logger.error(error instanceof Error ? error.message : "Unknown conversion error");
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
  }

  private async renderStoredMarkdown(record: ArtifactRecord): Promise<OpenedArtifactContent> {
    const pointer = this.contentPointer(record);
    let stored: { body: AsyncIterable<Uint8Array> };
    try {
      stored = await this.blobs.get(pointer.objectKey);
    } catch (error) {
      if (error instanceof BlobNotFoundError) {
        throw artifactNotFound();
      }
      throw error;
    }
    try {
      const bytes = await readBoundedHtml(stored.body);
      const html = await renderMarkdown(decodeUtf8(bytes));
      return { delivery: "rendered-html", body: Buffer.from(html, "utf8") };
    } catch (error) {
      if (error instanceof BlobNotFoundError) {
        throw artifactNotFound();
      }
      if (error instanceof BlobStoreUnavailableError || error instanceof ApiErrorException) {
        throw error;
      }
      const rendered = markdownRenderError(error);
      if (rendered) {
        throw rendered;
      }
      this.logger.error("Could not render artifact Markdown");
      this.logger.error(error instanceof Error ? error.message : "Unknown render error");
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
  }

  private async requireReadable(
    request: HeaderSource,
    id: string,
    accessToken: unknown,
    format: ContentFormat | undefined,
  ): Promise<ArtifactRecord> {
    const actor = await this.actors.resolve(request);
    if (actor) {
      this.actors.ensureCurrentOrganization(actor);
      await this.actors.ensureOrganizationAccess(request, actor);
    }
    const record = await this.artifacts.findById(id);
    if (!record || record.deletionClaim) {
      throw artifactNotFound();
    }
    if (await this.grantCanRead(request, accessToken, record, format)) {
      await this.actors.ensureOrganizationAccessById(record.organizationId);
      return record;
    }
    if (!actor || !(await this.canRead(actor, record))) {
      throw artifactNotFound();
    }
    await this.actors.ensureOrganizationAccessById(record.organizationId);
    return record;
  }

  findArtifact(id: string): Promise<ArtifactRecord | null> {
    return this.artifacts.findById(id);
  }

  noteDeleted(auditId: string, artifactId: string): Promise<void> {
    return this.artifacts.noteDeleted(auditId, artifactId);
  }

  private async requireDeletionListOwner(actor: ActorWithOrganization): Promise<void> {
    const membership = await this.prisma.member.findFirst({
      where: { userId: actor.user.id, organizationId: actor.organization.id },
      select: { role: true },
    });
    if (membership?.role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", "Only an owner can list pending deletions.");
    }
  }

  private async requireOwner(request: HeaderSource, id: string): Promise<ArtifactRecord> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const record = await this.artifacts.findById(id);
    if (!record || record.deletionClaim || !this.ownsInKeyOrganization(actor, record)) {
      throw artifactNotFound();
    }
    await this.actors.ensureOrganizationAccessById(record.organizationId);
    return record;
  }

  // A session may use an artifact the person created in any of their organizations.
  // An API key may use one only when that artifact already belongs to the key's organization.
  private ownsInKeyOrganization(actor: ActorWithOrganization, record: ArtifactRecord): boolean {
    if (actor.user.id !== record.creatorUserId) {
      return false;
    }
    return actor.via !== "api-key" || record.organizationId === actor.organization.id;
  }

  private chargePublicView(clientIp: string | null, kind: "view" | "content"): void {
    const allowed = kind === "view" ? this.publicViews.allow(clientIp) : this.publicViews.allowContent(clientIp);
    if (!allowed) {
      throw new ApiErrorException(429, "RATE_LIMITED", "Too many requests. Try again later.");
    }
  }

  private async findPublic(id: string, token: string): Promise<ArtifactRecord & { uploadedAt: Date }> {
    if (!isArtifactId(id) || !isShareToken(token)) {
      throw artifactNotFound();
    }
    const record = await this.artifacts.findShared(id, hashShareToken(token));
    if (
      !record
      || !isStoredMimeType(record.mimeType)
      || record.uploadedAt === null
      || this.readShareToken(record) !== token
    ) {
      throw artifactNotFound();
    }
    return { ...record, uploadedAt: record.uploadedAt };
  }

  private shareKey(): Buffer {
    return deriveShareTokenKey(this.config.shareTokenKey ?? this.config.authSecret);
  }

  private grantKey(): Buffer {
    return deriveShareGrantKey(this.config.shareTokenKey ?? this.config.authSecret);
  }

  private grantScope(record: ArtifactRecord): ShareGrantScope | null {
    if (!record.sharePasswordHash || !record.shareTokenHash) {
      return null;
    }
    return {
      artifactId: record.id,
      shareTokenHash: record.shareTokenHash,
      passwordFingerprint: sharePasswordFingerprint(record.sharePasswordHash),
    };
  }

  private readShareToken(record: ArtifactRecord): string | null {
    if (!record.shareToken || !record.shareTokenHash) {
      return null;
    }
    const token = decryptShareToken(record.shareToken, this.shareKey(), record.id);
    if (!token || !isShareToken(token) || hashShareToken(token) !== record.shareTokenHash) {
      return null;
    }
    return token;
  }

  private toShareState(record: ArtifactRecord): ShareState {
    const token = this.readShareToken(record);
    if (!token) {
      return shareStateSchema.parse({ shared: false, shareUrl: null, passwordProtected: false });
    }
    return shareStateSchema.parse({
      shared: true,
      shareUrl: artifactShareUrl(this.config.publicBaseUrl, record.id, token),
      passwordProtected: record.sharePasswordHash !== null,
      ...(record.sharePasswordHash && record.shareTokenHash && !this.passwordAttempts.shareHasRoom(record.shareTokenHash)
        ? { guessesLockedOut: true }
        : {}),
    });
  }

  private grantIssuer(request: HeaderSource, actor: Actor | null): ContentGrantIssuer | null {
    if (this.actors.hasCredentialHeader(request)) {
      return null;
    }
    if (!actor || actor.via !== "session" || !actor.sessionId) {
      return null;
    }
    return { userId: actor.user.id, sessionId: actor.sessionId };
  }

  private async grantCanRead(
    request: HeaderSource,
    accessToken: unknown,
    record: ArtifactRecord,
    format: ContentFormat | undefined,
  ): Promise<boolean> {
    if (this.actors.hasCredentialHeader(request) || !grantCoversFormat(record.mimeType, format)) {
      return false;
    }
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      return false;
    }
    const issuer = contentGrantAllows(accessToken, record.id, record.contentRevision, this.config.authSecret);
    if (!issuer || !(await this.sessionIsLive(issuer.userId, issuer.sessionId))) {
      return false;
    }
    return this.canRead({
      user: { id: issuer.userId, name: "" },
      organization: null,
      organizationStatus: "setup-required",
      via: "session",
      sessionId: issuer.sessionId,
      apiKey: null,
      membershipId: null,
    }, record);
  }

  private async sessionIsLive(userId: string, sessionId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id
      FROM "session"
      WHERE id = ${sessionId}
        AND "userId" = ${userId}
        AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      LIMIT 1
    `);
    return rows.length === 1;
  }

  private async canRead(actor: Actor, record: ArtifactRecord): Promise<boolean> {
    if (actor.via === "api-key" && record.organizationId !== actor.organization?.id) {
      return false;
    }
    if (actor.user.id === record.creatorUserId) {
      return true;
    }
    if (record.accessType !== "org_shared") {
      return false;
    }
    const membership = await this.prisma.member.findFirst({
      where: { userId: actor.user.id, organizationId: record.organizationId },
      select: { id: true },
    });
    return membership !== null;
  }

  private toDto(record: ArtifactRecord, issuer: ContentGrantIssuer | null, activeOrganizationId: string | null): ArtifactDto {
    if (record.uploadedAt === null || !isStoredMimeType(record.mimeType)) {
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    if (record.accessType !== "private" && record.accessType !== "org_shared") {
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    const artifactType = artifactTypeSchema.safeParse(record.type);
    if (!artifactType.success) {
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    const mimeType = record.mimeType;
    const baseContentUrl = issuer
      ? grantedContentUrl(this.config.apiPublicOrigin, {
        artifactId: record.id,
        userId: issuer.userId,
        sessionId: issuer.sessionId,
        contentRevision: record.contentRevision,
      }, this.config.authSecret)
      : artifactContentUrl(this.config.apiPublicOrigin, record.id);

    return artifactDtoSchema.parse({
      id: record.id,
      creatorUserId: record.creatorUserId,
      organizationId: record.organizationId,
      projectId: activeOrganizationId !== null && record.organizationId === activeOrganizationId ? record.projectId : null,
      accessType: record.accessType,
      type: artifactType.data,
      filename: publicFilename(record.id, mimeType),
      name: record.name,
      mimeType,
      storedFormat: storedFormatOf(mimeType),
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
      uploadedAt: record.uploadedAt.toISOString(),
      viewerUrl: artifactViewerUrl(this.config.publicBaseUrl, record.id),
      ...this.shareFlags(record),
      contentUrl: viewerContentUrl(baseContentUrl, mimeType),
    });
  }

  private shareFlags(record: ArtifactRecord): { shared: boolean; passwordProtected: boolean } {
    const shared = this.readShareToken(record) !== null;
    return { shared, passwordProtected: shared && record.sharePasswordHash !== null };
  }

  // Writes a new object, then points the row at it only if the revision is unchanged.
  // A name or type sent with this request is set in that same update. Omitting one leaves that column.
  // A lost storage acknowledgement deletes that object when it can and leaves the row alone.
  // A commit that returns false lost the revision. The response is 409 and the name was not written.
  // A commit that returns true is this request's write. The response is 200 even if a later
  // replace has moved the pointer since.
  // A commit that throws has an unknown outcome. The new object stays, because the
  // transaction can still land after a read of the previous key. When that read already
  // shows this request's object, the name landed with it and the response is 200.
  private async publishReplacement(
    record: ArtifactRecord,
    bytes: Uint8Array,
    mimeType: StoredMimeType,
    name?: string,
    type?: ArtifactType,
  ): Promise<ArtifactRecord> {
    const previousKey = storedObjectKey(record.id, record.objectKey);
    const newKey = immutableContentKey(record.id, randomUUID(), mimeType);
    const uploadedAt = new Date();
    try {
      await this.blobs.put({
        objectKey: newKey,
        body: bytes,
        contentType: mimeType,
      });
    } catch (error) {
      await this.deleteStoredQuietly(newKey);
      throw error;
    }

    let committed: ArtifactRecord | boolean | null = false;
    try {
      committed = await this.artifacts.commitContent({
        id: record.id,
        expectedRevision: record.contentRevision,
        objectKey: newKey,
        mimeType,
        sizeBytes: bytes.byteLength,
        uploadedAt,
        creatorUserId: record.creatorUserId,
        organizationId: record.organizationId,
        ...(name === undefined ? {} : { name }),
        ...(type === undefined ? {} : { type }),
      });
    } catch (error) {
      const visible = await this.visibleObjectKey(record.id);
      if (visible === newKey && previousKey !== newKey) {
        await this.deleteStoredQuietly(previousKey);
        const landed = await this.artifacts.findOwned(record.id, ownerOf(record));
        if (landed?.objectKey === newKey) {
          return landed;
        }
      }
      throw error;
    }

    const written = committed && typeof committed === "object" ? committed : null;
    const current = written ?? await this.artifacts.findOwned(record.id, ownerOf(record));
    if (committed && current) {
      if (previousKey !== newKey && current.objectKey !== previousKey) {
        await this.deleteStoredQuietly(previousKey);
      }
      return current;
    }

    const decision = decideContentPublish({
      newKey,
      previousKey,
      visibleKey: current?.objectKey ?? null,
    });
    if (decision.outcome === "published" && current && current.objectKey === newKey) {
      if (decision.deleteKey) {
        await this.deleteStoredQuietly(decision.deleteKey);
      }
      return current;
    }
    if (decision.deleteKey) {
      await this.deleteStoredQuietly(decision.deleteKey);
    }
    if (!current) {
      throw artifactNotFound();
    }
    throw contentConflict();
  }

  private contentPointer(record: ArtifactRecord): { objectKey: string; sizeBytes: number } {
    const objectKey = storedObjectKey(record.id, record.objectKey);
    const legacy = artifactObjectKey(record.id);
    if (objectKey !== legacy && !objectKey.startsWith(`${record.id}/`)) {
      throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    return { objectKey, sizeBytes: record.sizeBytes };
  }

  private async visibleObjectKey(id: string): Promise<string | null | undefined> {
    try {
      const row = await this.artifacts.findById(id);
      return row?.objectKey ?? null;
    } catch (error) {
      this.logger.error("Could not read an artifact after a content replace");
      this.logger.error(error instanceof Error ? error.message : "Unknown error");
      return undefined;
    }
  }

  // A failed delete leaves the object in the bucket. Those objects are not swept.
  private async deleteStoredQuietly(objectKey: string): Promise<void> {
    try {
      await this.blobs.delete(objectKey);
    } catch (error) {
      this.logger.error("Could not remove an object after a failed content replace");
      this.logger.error(error instanceof Error ? error.message : "Unknown error");
    }
  }

  private async deleteOrphan(id: string, objectKey: string): Promise<void> {
    try {
      const existing = await this.artifacts.findById(id);
      if (existing) {
        return;
      }
    } catch (error) {
      this.logger.error("Could not confirm whether a failed upload inserted an artifact row");
      this.logger.error(error instanceof Error ? error.message : "Unknown error");
      return;
    }

    try {
      await this.blobs.delete(objectKey);
    } catch (error) {
      this.logger.error("Could not remove an object after a failed upload");
      this.logger.error(error instanceof Error ? error.message : "Unknown error");
    }
  }
}

export type OpenedArtifactContent =
  | { delivery: "stored-html"; sizeBytes: number; body: AsyncIterable<Uint8Array> }
  | { delivery: "rendered-html"; body: Buffer }
  | { delivery: "stored-markdown"; sizeBytes: number; body: AsyncIterable<Uint8Array> }
  | { delivery: "converted-markdown"; body: Buffer };

export type ExportedArtifactPdf = { pdf: Buffer; filename: string };

function grantCoversFormat(mimeType: string, format: ContentFormat | undefined): boolean {
  if (mimeType === "text/html") {
    return format === undefined || format === "html";
  }
  if (mimeType === "text/markdown") {
    return format === undefined || format === "html" || format === "markdown";
  }
  return false;
}

function viewerContentUrl(url: string, mimeType: StoredMimeType): string {
  if (mimeType !== "text/markdown") {
    return url;
  }
  return withQuery(url, "format", "html");
}

function requiredMimeType(filename: string): StoredMimeType {
  const mimeType = mimeTypeForFilename(filename);
  if (!mimeType) {
    throw new ApiErrorException(415, "UNSUPPORTED_FILE_TYPE", "Only .html, .htm, .md, and .markdown files are supported.");
  }
  return mimeType;
}

function requiredStoredMimeType(mimeType: string): StoredMimeType {
  if (!isStoredMimeType(mimeType)) {
    throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
  }
  return mimeType;
}

function markdownRenderError(error: unknown): ApiErrorException | undefined {
  if (!(error instanceof MarkdownRenderError)) {
    return undefined;
  }
  if (error.limit === "input") {
    return new ApiErrorException(413, "CONTENT_TOO_LARGE", error.message);
  }
  if (error.limit === "busy") {
    return new ApiErrorException(503, "RENDER_UNAVAILABLE", error.message);
  }
  if (error.limit === "time" || error.limit === "memory" || error.limit === "output" || error.limit === "complex") {
    return new ApiErrorException(422, "CONTENT_TOO_COMPLEX", error.message);
  }
  return undefined;
}

function ownerOf(record: ArtifactRecord): { creatorUserId: string; organizationId: string } {
  return { creatorUserId: record.creatorUserId, organizationId: record.organizationId };
}

function artifactNotFound(): ApiErrorException {
  return new ApiErrorException(404, "ARTIFACT_NOT_FOUND", "Artifact was not found.");
}

function projectNotFound(): ApiErrorException {
  return new ApiErrorException(404, "PROJECT_NOT_FOUND", PROJECT_NOT_FOUND_MESSAGE);
}

function contentConflict(): ApiErrorException {
  return new ApiErrorException(
    409,
    "CONTENT_CONFLICT",
    "Another replace finished first. Upload again to replace the current content.",
  );
}

function passwordRequired(): ApiErrorException {
  return new ApiErrorException(401, "PASSWORD_REQUIRED", "This link needs a password.");
}

function tooManyPasswordAttempts(retryAfterSeconds = 1): ApiErrorException {
  return new ApiErrorException(
    429,
    "RATE_LIMITED",
    "Too many password attempts. Try again later.",
    Math.max(1, retryAfterSeconds),
  );
}

function unlockBusy(): ApiErrorException {
  return new ApiErrorException(503, "UNLOCK_UNAVAILABLE", "Password verification is busy. Try again.", 1);
}

function readRenameName(body: unknown): string {
  const parsed = renameArtifactRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "name") {
      throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", RENAME_ARTIFACT_REQUEST_MESSAGE);
  }
  const name = normalizeArtifactName(parsed.data.name);
  if (name === null) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
  }
  return name;
}

function readUpdateType(body: unknown): ArtifactType {
  const parsed = updateArtifactTypeRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "type") {
      throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_TYPE_MESSAGE);
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", UPDATE_ARTIFACT_TYPE_REQUEST_MESSAGE);
  }
  return parsed.data.type;
}

function readUpdateAccessBody(body: unknown): UpdateArtifactAccessRequest {
  const parsed = updateArtifactAccessRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", UPDATE_ARTIFACT_ACCESS_REQUEST_MESSAGE);
  }
  return parsed.data;
}

function readUpdateArtifactProjectBody(body: unknown): UpdateArtifactProjectRequest["projectId"] {
  const parsed = updateArtifactProjectRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", UPDATE_ARTIFACT_PROJECT_REQUEST_MESSAGE);
  }
  return parsed.data.projectId;
}

function readCreateShareInput(body: unknown): CreateShareRequest {
  if (body === undefined) {
    return {};
  }
  const parsed = createShareRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const message = issue?.path[0] === "password" && issue.code !== "invalid_type"
      ? `The password is invalid. ${issue.message}`
      : "Send an optional password string.";
    throw new ApiErrorException(400, "INVALID_REQUEST", message);
  }
  return parsed.data;
}

function readUnlockPassword(body: unknown): string {
  const parsed = publicUnlockRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "Send the password as a string.");
  }
  return parsed.data.password;
}

function isArtifactId(value: string): boolean {
  return artifactDtoSchema.shape.id.safeParse(value).success;
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiErrorException(400, "INVALID_REQUEST", "Artifact HTML is not valid UTF-8.");
  }
}

function artifactPdfError(error: unknown): ApiErrorException | undefined {
  if (!(error instanceof ArtifactPdfError) || error.limit === undefined) {
    return undefined;
  }
  if (error.limit === "input") {
    return new ApiErrorException(413, "CONTENT_TOO_LARGE", error.message);
  }
  if (error.limit === "busy") {
    return new ApiErrorException(503, "RENDER_UNAVAILABLE", error.message);
  }
  if (error.limit === "time" || error.limit === "memory" || error.limit === "output" || error.limit === "pages") {
    return new ApiErrorException(422, "CONTENT_TOO_COMPLEX", error.message);
  }
  return undefined;
}

function pdfDownloadFilename(name: string | null): string {
  const stem = (name ?? "")
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^[._-]+|[._-]+$/g, "");
  return `${stem.length === 0 ? "artifact" : stem}.pdf`;
}

function markdownConversionError(error: unknown): ApiErrorException | undefined {
  if (!(error instanceof HtmlConversionError) || error.limit === undefined) {
    return undefined;
  }
  if (error.limit === "input") {
    return new ApiErrorException(413, "CONTENT_TOO_LARGE", "HTML exceeds the Markdown conversion limit.");
  }
  if (error.limit === "time") {
    return new ApiErrorException(422, "CONTENT_TOO_COMPLEX", "HTML took too long to convert to Markdown.");
  }
  if (error.limit === "memory") {
    return new ApiErrorException(422, "CONTENT_TOO_COMPLEX", "HTML used too much memory to convert to Markdown.");
  }
  if (error.limit === "output") {
    return new ApiErrorException(422, "CONTENT_TOO_COMPLEX", "Markdown output exceeds the conversion limit.");
  }
  if (error.limit === "busy") {
    return new ApiErrorException(503, "CONVERSION_UNAVAILABLE", "Markdown conversion is busy. Try again.");
  }
  return new ApiErrorException(422, "CONTENT_TOO_COMPLEX", "HTML is too complex to convert to Markdown.");
}

function formFields(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {};
  }
  return body as Record<string, unknown>;
}

function assertNoIdentityFields(body: Record<string, unknown>): void {
  for (const field of IDENTITY_FIELDS) {
    if (Object.hasOwn(body, field)) {
      throw new ApiErrorException(400, "INVALID_REQUEST", "Creator and organization are assigned by the server.");
    }
  }
}

function readSubmittedName(fields: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(fields, "name")) {
    return undefined;
  }
  if (typeof fields.name !== "string") {
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
  }
  const name = normalizeArtifactName(fields.name);
  if (name === null) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
  }
  return name;
}

function readSubmittedProjectId(fields: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(fields, "projectId")) {
    return undefined;
  }
  const parsed = projectDtoSchema.shape.id.safeParse(fields.projectId);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "projectId must be a UUID.");
  }
  return parsed.data;
}

function readSubmittedType(fields: Record<string, unknown>): ArtifactType | undefined {
  if (!Object.hasOwn(fields, "type")) {
    return undefined;
  }
  const parsed = artifactTypeSchema.safeParse(fields.type);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_TYPE_MESSAGE);
  }
  return parsed.data;
}

function readAccessType(body: Record<string, unknown>): AccessType {
  if (!Object.hasOwn(body, "accessType")) {
    return "private";
  }
  const parsed = accessTypeSchema.safeParse(body.accessType);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "accessType must be private or org_shared.");
  }
  return parsed.data;
}

function readUpload(file: unknown): { filename: string; bytes: Uint8Array } | undefined {
  if (typeof file !== "object" || file === null) {
    return undefined;
  }
  const record = file as { originalname?: unknown; buffer?: unknown };
  if (typeof record.originalname !== "string" || !Buffer.isBuffer(record.buffer)) {
    return undefined;
  }
  return {
    // The multipart parser already decoded this filename. Do not percent-decode it again.
    filename: record.originalname,
    bytes: Uint8Array.from(record.buffer),
  };
}
