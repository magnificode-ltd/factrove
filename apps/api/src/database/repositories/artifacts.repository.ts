import { Inject, Injectable } from "@nestjs/common";
import type { ArtifactType } from "@factrove/contracts";
import { Prisma, type Artifact } from "@prisma/client";
import type {
  ArtifactRecord,
  CreateArtifactInput,
  ListArtifactsInput,
  UpdateArtifactInput,
} from "../types/artifact-record.js";
import { PrismaService } from "../prisma.service.js";
import { lockActorMembership } from "./actor-membership.js";
import {
  attachArtifactDeletionAudit,
  callerMayDeleteArtifact,
  callerMayFinishDeletion,
  claimArtifactDeletion,
  claimOrganizationArtifactsForPurge,
  claimArtifactsForRemoval as claimArtifactRowsForRemoval,
  finishArtifactDeletion,
  noteArtifactDeleted,
  readArtifactDeletionClaim,
  type DeletionCaller,
  type DeletionClaim,
} from "./deletion-claim.js";

export class ArtifactMembershipError extends Error {
  override readonly name = "ArtifactMembershipError";
}

export class ArtifactProjectNotFoundError extends Error {
  override readonly name = "ArtifactProjectNotFoundError";
}

function artifactProjectConstraintError(error: unknown): ArtifactProjectNotFoundError | undefined {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return undefined;
  }
  const metaCode = typeof error.meta?.code === "string" ? error.meta.code : "";
  if (error.message.includes("cannot link project")
    || ((error.code === "P2003" || error.code === "P2010" || metaCode === "23503") && error.message.includes("project"))) {
    return new ArtifactProjectNotFoundError();
  }
  return undefined;
}

export type ArtifactOwner = {
  creatorUserId: string;
  organizationId: string;
};

const ARTIFACT_RETURNING = Prisma.sql`
  RETURNING
    id::text AS id,
    creator_user_id AS "creatorUserId",
    organization_id AS "organizationId",
    project_id::text AS "projectId",
    access_type::text AS "accessType",
    type::text AS type,
    name,
    mime_type AS "mimeType",
    size_bytes AS "sizeBytes",
    object_key AS "objectKey",
    content_revision AS "contentRevision",
    created_at AS "createdAt",
    updated_at AS "updatedAt",
    uploaded_at AS "uploadedAt",
    share_token AS "shareToken",
    share_token_hash AS "shareTokenHash",
    share_password_hash AS "sharePasswordHash",
    deletion_claim AS "deletionClaim"
`;

function memberStillInOrganization(creatorUserId: string, organizationId: string): Prisma.Sql {
  return Prisma.sql`
    EXISTS (
      SELECT 1
      FROM member
      WHERE "userId" = ${creatorUserId}
        AND "organizationId" = ${organizationId}
    )
  `;
}

function toArtifactRecord(row: Artifact): ArtifactRecord {
  return {
    id: row.id,
    creatorUserId: row.creatorUserId,
    organizationId: row.organizationId,
    projectId: row.projectId,
    accessType: row.accessType,
    type: row.type,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    objectKey: row.objectKey,
    contentRevision: row.contentRevision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    uploadedAt: row.uploadedAt,
    shareToken: row.shareToken,
    shareTokenHash: row.shareTokenHash,
    sharePasswordHash: row.sharePasswordHash,
    deletionClaim: row.deletionClaim,
  };
}

@Injectable()
export class ArtifactsRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async create(input: CreateArtifactInput): Promise<ArtifactRecord> {
    return this.prisma.$transaction(async (tx) => {
      if (input.membership) {
        await lockActorMembership(tx, {
          organizationId: input.organizationId,
          userId: input.creatorUserId,
          membership: input.membership,
        }, ArtifactMembershipError);
      }
      if (input.projectId !== undefined && input.projectId !== null) {
        const project = await tx.project.findFirst({
          where: { id: input.projectId, organizationId: input.organizationId },
          select: { id: true },
        });
        if (!project) {
          throw new ArtifactProjectNotFoundError();
        }
      }
      let row: Artifact;
      try {
        row = await tx.artifact.create({
          data: {
            id: input.id,
            creatorUserId: input.creatorUserId,
            organizationId: input.organizationId,
            projectId: input.projectId ?? null,
            accessType: input.accessType,
            type: input.type ?? "general",
            mimeType: input.mimeType,
            sizeBytes: input.sizeBytes,
            name: input.name ?? null,
            objectKey: input.objectKey ?? `${input.id}.html`,
            uploadedAt: input.uploadedAt ?? null,
          },
        });
      } catch (error) {
        const projectError = artifactProjectConstraintError(error);
        if (projectError) {
          throw projectError;
        }
        throw error;
      }
      return toArtifactRecord(row);
    });
  }

  // Commits one immutable object. Share columns, access, and createdAt stay as they are.
  // The update matches the revision the caller read, so a concurrent replace cannot share this write.
  // mimeType, the object key, the size, and the revision are written together.
  // name and type are set only when the caller passes them. Omitting one leaves that column unchanged.
  async commitContent(input: {
    id: string;
    expectedRevision: number;
    objectKey: string;
    mimeType: string;
    sizeBytes: number;
    uploadedAt: Date;
    creatorUserId?: string;
    organizationId?: string;
    name?: string;
    type?: ArtifactRecord["type"];
  }): Promise<ArtifactRecord | boolean | null> {
    if (input.creatorUserId === undefined || input.organizationId === undefined) {
      const updated = await this.prisma.artifact.updateMany({
        where: { id: input.id, contentRevision: input.expectedRevision },
        data: {
          objectKey: input.objectKey,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          uploadedAt: input.uploadedAt,
          contentRevision: { increment: 1 },
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.type === undefined ? {} : { type: input.type }),
        },
      });
      return updated.count === 1;
    }
    const nameSql = input.name === undefined
      ? Prisma.sql`name = name`
      : Prisma.sql`name = ${input.name}`;
    const typeSql = input.type === undefined
      ? Prisma.sql`type = type`
      : Prisma.sql`type = CAST(${input.type} AS "artifact_type")`;
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      UPDATE artifact
      SET object_key = ${input.objectKey},
          mime_type = ${input.mimeType},
          size_bytes = ${input.sizeBytes},
          uploaded_at = ${input.uploadedAt},
          content_revision = content_revision + 1,
          updated_at = CURRENT_TIMESTAMP,
          ${nameSql},
          ${typeSql}
      WHERE id = ${input.id}::uuid
        AND content_revision = ${input.expectedRevision}
        AND creator_user_id = ${input.creatorUserId}
        AND organization_id = ${input.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(input.creatorUserId, input.organizationId)}
      ${ARTIFACT_RETURNING}
    `;
    return rows[0] ?? null;
  }

  // Switches private -> org_shared for this creator when the confirmed organization is still current.
  // The only explicit row lock is the artifact. The organization foreign-key check takes an
  // implicit KEY SHARE lock on the organization row. User, session, and membership rows are not
  // locked, so a membership delete or a login is not blocked and cannot cycle with this
  // transaction. An organization delete that also needs this artifact can still deadlock on that
  // KEY SHARE. A lock conflict retries once and then reports organization-changed. A foreign-key
  // violation on artifact.organization_id retries once and then classifies the row again. Neither
  // path writes. The authorization check is a later statement, so it sees commits that landed while this
  // transaction waited on the artifact. An artifact that is already org_shared is returned
  // with no write and no organization check. Share columns, content, and createdAt are not written.
  async shareWithOrganization(input: ShareAuthorizationInput): Promise<ShareWithOrganizationOutcome> {
    try {
      return await this.shareWithOrganizationOnce(input);
    } catch (error) {
      if (!isRetriableShareConflict(error)) {
        throw error;
      }
    }
    try {
      return await this.shareWithOrganizationOnce(input);
    } catch (error) {
      if (isShareLockConflict(error)) {
        return { outcome: "organization-changed" };
      }
      if (isArtifactOrganizationForeignKeyViolation(error)) {
        try {
          return await this.classifyRefusedShare(input);
        } catch (classifyError) {
          if (isShareLockConflict(classifyError) || isArtifactOrganizationForeignKeyViolation(classifyError)) {
            return { outcome: "organization-changed" };
          }
          throw classifyError;
        }
      }
      throw error;
    }
  }

  // Read the same refusal the update would return, without writing. Used after the organization
  // foreign key rejects a write, so the caller gets the outcome that is true now.
  private classifyRefusedShare(input: ShareAuthorizationInput): Promise<ShareWithOrganizationOutcome> {
    return this.prisma.$transaction(
      async (tx) => {
        await applyShareTimeouts(tx);
        await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${input.id}::uuid FOR UPDATE`;
        return classifyShareRefusal(tx, input);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: SHARE_TRANSACTION_TIMEOUT_MS,
      },
    );
  }

  private shareWithOrganizationOnce(input: ShareAuthorizationInput): Promise<ShareWithOrganizationOutcome> {
    return this.prisma.$transaction((tx) => shareWithOrganizationInTransaction(tx, input), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: SHARE_TRANSACTION_TIMEOUT_MS,
    });
  }

  // Switches org_shared -> private. The public link and its password are a separate setting and stay.
  // Lock order matches sharing: the artifact's organization, then the artifact. Member removal and
  // organization purge take the organization first, and share, password, revoke, and delete writes
  // take the artifact row, so each of them is ordered entirely before or after this transaction.
  // The session, membership, and access checks are in a later statement than the locks, so they see
  // whatever committed while this request waited, and the returned row has the current share columns.
  // An artifact that is already private is returned with no write.
  async makePrivate(input: MakePrivateInput): Promise<MakePrivateOutcome> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.prisma.$transaction((tx) => makePrivateInTransaction(tx, input), {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: SHARE_TRANSACTION_TIMEOUT_MS,
        });
      } catch (error) {
        if (!isShareLockConflict(error)) {
          throw error;
        }
      }
    }
    return { outcome: "conflict" };
  }

  // Sets the library name only while the creator is still that member of the organization.
  // Content, access, organization, and share columns stay as they are.
  async rename(id: string, name: string, owner?: ArtifactOwner): Promise<ArtifactRecord | null> {
    if (!owner) {
      const updated = await this.prisma.artifact.updateMany({
        where: { id },
        data: { name },
      });
      if (updated.count !== 1) {
        return null;
      }
      return this.findById(id);
    }
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      UPDATE artifact
      SET name = ${name},
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
        AND creator_user_id = ${owner.creatorUserId}
        AND organization_id = ${owner.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(owner.creatorUserId, owner.organizationId)}
      ${ARTIFACT_RETURNING}
    `;
    return rows[0] ?? null;
  }

  // Sets the artifact type only while the creator still matches the row that was read.
  // An API key also requires the organization it read. The row lock is the same one a
  // re-home takes, so a move that commits before this statement leaves the type unchanged.
  async updateType(input: {
    id: string;
    type: ArtifactType;
    creatorUserId: string;
    organizationId?: string;
  }): Promise<ArtifactRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${input.id}::uuid FOR UPDATE`;
      const updated = await tx.artifact.updateMany({
        where: {
          id: input.id,
          creatorUserId: input.creatorUserId,
          deletionClaim: null,
          ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
        },
        data: { type: input.type },
      });
      if (updated.count !== 1) {
        return null;
      }
      const row = await tx.artifact.findUnique({ where: { id: input.id } });
      if (
        !row
        || row.creatorUserId !== input.creatorUserId
        || row.deletionClaim !== null
        || (input.organizationId !== undefined && row.organizationId !== input.organizationId)
      ) {
        return null;
      }
      return toArtifactRecord(row);
    });
  }

  // Sets, changes, or clears the project only while the creator still matches and
  // the artifact is still in the organization that was checked. The conditional
  // update checks the creator membership in the same statement. A project id in
  // another organization is treated as missing, and the database guard rejects a
  // cross-organization link or clears it when an artifact changes organization.
  async updateProject(input: {
    id: string;
    creatorUserId: string;
    organizationId: string;
    projectId: string | null;
    membershipId: string | null;
    sessionId: string | null;
    apiKeyId: string | null;
  }): Promise<ArtifactRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      if (input.projectId !== null) {
        const project = await tx.project.findFirst({
          where: { id: input.projectId, organizationId: input.organizationId },
          select: { id: true },
        });
        if (!project) {
          throw new ArtifactProjectNotFoundError();
        }
      }
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${input.id}::uuid FOR UPDATE`;
      const projectSql = input.projectId === null
        ? Prisma.sql`project_id = NULL`
        : Prisma.sql`project_id = ${input.projectId}::uuid`;
      let rows: ArtifactRecord[];
      try {
        rows = await tx.$queryRaw<ArtifactRecord[]>`
          UPDATE artifact
          SET ${projectSql},
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ${input.id}::uuid
            AND creator_user_id = ${input.creatorUserId}
            AND organization_id = ${input.organizationId}
            AND deletion_claim IS NULL
            AND ${projectUpdateAuthorizationSql(input)}
          ${ARTIFACT_RETURNING}
        `;
      } catch (error) {
        const projectError = artifactProjectConstraintError(error);
        if (projectError) {
          throw projectError;
        }
        throw error;
      }
      if (rows.length !== 1) {
        if (input.projectId !== null) {
          const project = await tx.project.findFirst({
            where: { id: input.projectId, organizationId: input.organizationId },
            select: { id: true },
          });
          if (!project) {
            throw new ArtifactProjectNotFoundError();
          }
        }
        return null;
      }
      return rows[0] ?? null;
    });
  }

  async update(id: string, input: UpdateArtifactInput): Promise<ArtifactRecord> {
    const row = await this.prisma.artifact.update({
      where: { id },
      data: {
        organizationId: input.organizationId,
        projectId: input.projectId,
        accessType: input.accessType,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        uploadedAt: input.uploadedAt,
      },
    });
    return toArtifactRecord(row);
  }

  async delete(id: string): Promise<ArtifactRecord> {
    const row = await this.prisma.artifact.delete({ where: { id } });
    return toArtifactRecord(row);
  }

  // Removes the row only while the revision and object key read by the caller are still current.
  // A replace that committed a new object returns false and leaves that row in place.
  // An API key also requires the organization it read. The row lock is the same one the
  // share update takes, so a re-home that commits before this statement keeps the row.
  async deleteIfUnchanged(input: {
    id: string;
    creatorUserId: string;
    contentRevision: number;
    objectKey: string;
    organizationId?: string;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${input.id}::uuid FOR UPDATE`;
      const deleted = await tx.artifact.deleteMany({
        where: {
          id: input.id,
          creatorUserId: input.creatorUserId,
          contentRevision: input.contentRevision,
          objectKey: input.objectKey,
          ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
        },
      });
      return deleted.count === 1;
    });
  }

  async findById(id: string): Promise<ArtifactRecord | null> {
    const row = await this.prisma.artifact.findUnique({ where: { id } });
    return row ? toArtifactRecord(row) : null;
  }

  // Stores a new token only while the artifact is unshared. A concurrent share keeps the first token.
  // When a password hash is supplied it is written in the same update, so a failure cannot leave
  // a live unprotected link.
  async saveShare(
    id: string,
    shareToken: string,
    shareTokenHash: string,
    sharePasswordHash: string | null = null,
    owner?: ArtifactOwner,
  ): Promise<ArtifactRecord | null> {
    if (!owner) {
      const updated = await this.prisma.artifact.updateMany({
        where: { id, shareTokenHash: null },
        data: { shareToken, shareTokenHash, sharePasswordHash },
      });
      if (updated.count !== 1) {
        return null;
      }
      return this.findById(id);
    }
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      UPDATE artifact
      SET share_token = ${shareToken},
          share_token_hash = ${shareTokenHash},
          share_password_hash = ${sharePasswordHash},
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
        AND share_token_hash IS NULL
        AND creator_user_id = ${owner.creatorUserId}
        AND organization_id = ${owner.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(owner.creatorUserId, owner.organizationId)}
      ${ARTIFACT_RETURNING}
    `;
    return rows[0] ?? null;
  }

  async clearShare(id: string, owner?: ArtifactOwner): Promise<ArtifactRecord | null> {
    if (!owner) {
      const row = await this.prisma.artifact.update({
        where: { id },
        data: { shareToken: null, shareTokenHash: null, sharePasswordHash: null },
      });
      return toArtifactRecord(row);
    }
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      UPDATE artifact
      SET share_token = NULL,
          share_token_hash = NULL,
          share_password_hash = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
        AND creator_user_id = ${owner.creatorUserId}
        AND organization_id = ${owner.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(owner.creatorUserId, owner.organizationId)}
      ${ARTIFACT_RETURNING}
    `;
    return rows[0] ?? null;
  }

  // Applies only while the share with this hash is still active, so a revoke or a new
  // token in between cannot receive the password. The creator must still be a member.
  async setSharePassword(
    id: string,
    shareTokenHash: string,
    sharePasswordHash: string,
    owner?: ArtifactOwner,
  ): Promise<ArtifactRecord | null> {
    if (!owner) {
      const updated = await this.prisma.artifact.updateMany({
        where: { id, shareTokenHash },
        data: { sharePasswordHash },
      });
      if (updated.count !== 1) {
        return null;
      }
      return this.findById(id);
    }
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      UPDATE artifact
      SET share_password_hash = ${sharePasswordHash},
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
        AND share_token_hash = ${shareTokenHash}
        AND creator_user_id = ${owner.creatorUserId}
        AND organization_id = ${owner.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(owner.creatorUserId, owner.organizationId)}
      ${ARTIFACT_RETURNING}
    `;
    return rows[0] ?? null;
  }

  async clearSharePassword(id: string, shareTokenHash: string, owner?: ArtifactOwner): Promise<ArtifactRecord | null> {
    if (!owner) {
      const updated = await this.prisma.artifact.updateMany({
        where: { id, shareTokenHash },
        data: { sharePasswordHash: null },
      });
      if (updated.count !== 1) {
        return null;
      }
      return this.findById(id);
    }
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      UPDATE artifact
      SET share_password_hash = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
        AND share_token_hash = ${shareTokenHash}
        AND creator_user_id = ${owner.creatorUserId}
        AND organization_id = ${owner.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(owner.creatorUserId, owner.organizationId)}
      ${ARTIFACT_RETURNING}
    `;
    return rows[0] ?? null;
  }

  // See deletion-claim.ts. A claim is final.
  async claimDeletion(input: {
    id: string;
    token: string;
    creatorUserId: string;
    organizationId: string;
    contentRevision: number;
    objectKey: string;
    auditId?: string;
  }): Promise<boolean> {
    return claimArtifactDeletion(this.prisma, { ...input, memberRequired: true });
  }

  readDeletionClaim(id: string): Promise<DeletionClaim | null> {
    return readArtifactDeletionClaim(this.prisma, id);
  }

  callerMayDelete(id: string, caller: DeletionCaller): Promise<boolean> {
    return callerMayDeleteArtifact(this.prisma, id, caller);
  }

  callerMayFinishDeletion(id: string, token: string, caller: DeletionCaller): Promise<boolean> {
    return callerMayFinishDeletion(this.prisma, id, token, caller);
  }

  attachDeletionAudit(db: Prisma.TransactionClient, ids: readonly string[], auditId: string): Promise<void> {
    return attachArtifactDeletionAudit(db, ids, auditId);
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
    return claimArtifactRowsForRemoval(db, input);
  }

  claimOrganizationForPurge(organizationId: string, token: string): Promise<string[]> {
    return claimOrganizationArtifactsForPurge(this.prisma, { organizationId, token });
  }

  finishDeletion(input: {
    id: string;
    token: string;
    contentRevision: number;
    objectKey: string;
    caller: DeletionCaller | null;
    alsoAuditId?: string;
  }): Promise<boolean> {
    return this.prisma.$transaction((tx) => finishArtifactDeletion(tx, input));
  }

  async listPendingDeletions(organizationId: string, type?: ArtifactType, projectId?: string): Promise<ArtifactRecord[]> {
    if (projectId !== undefined) {
      await this.requireProjectInOrganization(organizationId, projectId);
    }
    return this.prisma.artifact.findMany({
      where: {
        organizationId,
        deletionClaim: { not: null },
        ...(type === undefined ? {} : { type }),
        ...(projectId === undefined ? {} : { projectId }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }).then((rows) => rows.map(toArtifactRecord));
  }

  noteDeleted(auditId: string, artifactId: string): Promise<void> {
    return noteArtifactDeleted(this.prisma, auditId, artifactId);
  }

  // The same creator and organization predicate as a guarded share write.
  // A later reread by id alone can see a token the caller no longer owns.
  async findOwned(id: string, owner: ArtifactOwner): Promise<ArtifactRecord | null> {
    const rows = await this.prisma.$queryRaw<ArtifactRecord[]>`
      SELECT
        id::text AS id,
        creator_user_id AS "creatorUserId",
        organization_id AS "organizationId",
        project_id::text AS "projectId",
        access_type::text AS "accessType",
        type::text AS type,
        name,
        mime_type AS "mimeType",
        size_bytes AS "sizeBytes",
        object_key AS "objectKey",
        content_revision AS "contentRevision",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        uploaded_at AS "uploadedAt",
        share_token AS "shareToken",
        share_token_hash AS "shareTokenHash",
        share_password_hash AS "sharePasswordHash",
        deletion_claim AS "deletionClaim"
      FROM artifact
      WHERE id = ${id}::uuid
        AND creator_user_id = ${owner.creatorUserId}
        AND organization_id = ${owner.organizationId}
        AND deletion_claim IS NULL
        AND ${memberStillInOrganization(owner.creatorUserId, owner.organizationId)}
    `;
    return rows[0] ?? null;
  }

  // Public lookup uses the unique hash alone, then compares the id in memory.
  // The ciphertext is selected so the caller can require decryption with the current key.
  async findShared(id: string, shareTokenHash: string): Promise<ArtifactRecord | null> {
    const row = await this.prisma.artifact.findUnique({
      where: { shareTokenHash },
      select: {
        id: true,
        creatorUserId: true,
        organizationId: true,
        projectId: true,
        accessType: true,
        type: true,
        name: true,
        mimeType: true,
        sizeBytes: true,
        objectKey: true,
        contentRevision: true,
        createdAt: true,
        updatedAt: true,
        uploadedAt: true,
        shareToken: true,
        shareTokenHash: true,
        sharePasswordHash: true,
        deletionClaim: true,
      },
    });
    if (!row || row.id !== id || row.deletionClaim !== null) {
      return null;
    }
    return row;
  }

  async list(input: ListArtifactsInput): Promise<ArtifactRecord[]> {
    if (input.view === "org") {
      if (input.organizationId === null) {
        return [];
      }
      if (input.projectId !== undefined) {
        await this.requireProjectInOrganization(input.organizationId, input.projectId);
      }
      const rows = await this.prisma.artifact.findMany({
        where: {
          organizationId: input.organizationId,
          accessType: "org_shared",
          deletionClaim: null,
          ...(input.type === undefined ? {} : { type: input.type }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      return rows.map(toArtifactRecord);
    }

    if (input.projectId !== undefined) {
      if (input.organizationId === null) {
        throw new ArtifactProjectNotFoundError();
      }
      await this.requireProjectInOrganization(input.organizationId, input.projectId);
    }

    const rows = await this.prisma.artifact.findMany({
      where: {
        creatorUserId: input.userId,
        deletionClaim: null,
        ...(input.projectId === undefined
          ? (input.mineOrganizationId ? { organizationId: input.mineOrganizationId } : {})
          : { organizationId: input.organizationId!, projectId: input.projectId }),
        ...(input.type === undefined ? {} : { type: input.type }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map(toArtifactRecord);
  }

  private async requireProjectInOrganization(organizationId: string, projectId: string): Promise<void> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: { id: true },
    });
    if (!project) {
      throw new ArtifactProjectNotFoundError();
    }
  }
}

export type ShareWithOrganizationOutcome =
  | { outcome: "shared" | "already"; record: ArtifactRecord }
  | { outcome: "not-found" }
  | { outcome: "unauthenticated" }
  | { outcome: "organization-required" }
  | { outcome: "organization-changed" };

export type MakePrivateOutcome =
  | { outcome: "private" | "already"; record: ArtifactRecord }
  | { outcome: "not-found" }
  | { outcome: "unauthenticated" }
  | { outcome: "conflict" };

type MakePrivateInput = {
  id: string;
  creatorUserId: string;
  sessionId: string | null;
  apiKeyOrganizationId: string | null;
};

type ShareAuthorizationInput = {
  id: string;
  creatorUserId: string;
  organizationId: string;
  sessionId: string | null;
  // Set for an API key. The confirmed organization id has to match it, and the
  // creator has to still be a member. Null for a browser session.
  apiKeyOrganizationId: string | null;
};

// A few seconds, and shorter than the Prisma transaction timeout, so a blocked lock becomes
// 55P03 or 57014 instead of a late P2028 that the HTTP layer would turn into a 500.
// SHARE_TRANSACTION_TIMEOUT_MS applies to each attempt on its own. A conflict retries once,
// so two attempts that both run until that timeout take about 16 seconds and then return
// organization-changed with no write. That is the budget for the two attempts, not an endpoint
// deadline.
const SHARE_LOCK_TIMEOUT = "3000";
const SHARE_STATEMENT_TIMEOUT = "4000";
const SHARE_TRANSACTION_TIMEOUT_MS = 8_000;
const ARTIFACT_ORGANIZATION_FOREIGN_KEY = "artifact_organization_id_fkey";

async function shareWithOrganizationInTransaction(
  tx: Prisma.TransactionClient,
  input: ShareAuthorizationInput,
): Promise<ShareWithOrganizationOutcome> {
  await applyShareTimeouts(tx);
  if (input.apiKeyOrganizationId !== null && input.organizationId !== input.apiKeyOrganizationId) {
    return { outcome: "not-found" };
  }
  // Lock order: every organization this update can reference, ascending by id,
  // then the artifact. The foreign-key check takes KEY SHARE on those
  // organization rows. Taking the artifact first can cycle with a removal that
  // already holds one of those organizations and then locks the artifact.
  // A membership, session, or organization change that commits while this
  // request waits is visible to the statements after the wait.
  const peeked = await tx.artifact.findUnique({
    where: { id: input.id },
    select: { organizationId: true },
  });
  if (!peeked) {
    return { outcome: "not-found" };
  }
  const organizationIds = [...new Set([peeked.organizationId, input.organizationId])].sort();
  for (const organizationId of organizationIds) {
    await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
  }
  await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${input.id}::uuid FOR UPDATE`;
  const locked = await tx.artifact.findUnique({ where: { id: input.id } });
  if (locked && !organizationIds.includes(locked.organizationId)) {
    return { outcome: "organization-changed" };
  }
  if (!locked || locked.creatorUserId !== input.creatorUserId) {
    return { outcome: "not-found" };
  }
  if (input.apiKeyOrganizationId !== null && locked.organizationId !== input.apiKeyOrganizationId) {
    return { outcome: "not-found" };
  }
  if (locked.deletionClaim != null) {
    return { outcome: "not-found" };
  }
  if (locked.accessType === "org_shared") {
    return { outcome: "already", record: toArtifactRecord(locked) };
  }

  // The conditional UPDATE is the linearization point, on purpose. A revocation, membership
  // removal, or active-organization change that commits after this statement has read is ordered
  // after the share. That is the same as the share having happened a moment earlier. There is no
  // extra lock or version check around that window.
  const updated = await tx.$executeRaw`
    UPDATE artifact
    SET project_id = CASE
          WHEN organization_id = ${input.organizationId} THEN project_id
          ELSE NULL
        END,
        access_type = 'org_shared'::"access_type",
        organization_id = ${input.organizationId},
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ${input.id}::uuid
      AND creator_user_id = ${input.creatorUserId}
      AND access_type = 'private'::"access_type"
      AND deletion_claim IS NULL
      AND EXISTS (
        SELECT 1 FROM "user" WHERE id = artifact.creator_user_id
      )
      AND ${shareAuthorizationSql(input)}
  `;
  if (updated === 1) {
    const saved = await tx.artifact.findUnique({ where: { id: input.id } });
    if (!saved || saved.creatorUserId !== input.creatorUserId) {
      return { outcome: "not-found" };
    }
    return { outcome: "shared", record: toArtifactRecord(saved) };
  }
  return classifyShareRefusal(tx, input);
}

async function makePrivateInTransaction(
  tx: Prisma.TransactionClient,
  input: MakePrivateInput,
): Promise<MakePrivateOutcome> {
  await applyShareTimeouts(tx);
  const peeked = await tx.artifact.findUnique({ where: { id: input.id }, select: { organizationId: true } });
  if (!peeked) {
    return { outcome: "not-found" };
  }
  await tx.$queryRaw`SELECT id FROM organization WHERE id = ${peeked.organizationId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${input.id}::uuid FOR UPDATE`;
  const locked = await tx.artifact.findUnique({ where: { id: input.id } });
  if (
    !locked
    || locked.creatorUserId !== input.creatorUserId
    || locked.deletionClaim != null
    || (input.apiKeyOrganizationId !== null && locked.organizationId !== input.apiKeyOrganizationId)
  ) {
    return { outcome: "not-found" };
  }
  // A share moved the row to another organization while this request waited.
  if (locked.organizationId !== peeked.organizationId) {
    return { outcome: "conflict" };
  }
  if (locked.accessType === "private") {
    return { outcome: "already", record: toArtifactRecord(locked) };
  }
  const liveSession = input.sessionId === null
    ? Prisma.sql`TRUE`
    : Prisma.sql`
      EXISTS (
        SELECT 1
        FROM "session"
        WHERE "session".id = ${input.sessionId}
          AND "session"."userId" = artifact.creator_user_id
          AND "session"."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      )
    `;
  const rows = await tx.$queryRaw<ArtifactRecord[]>`
    UPDATE artifact
    SET access_type = 'private'::"access_type",
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ${input.id}::uuid
      AND creator_user_id = ${input.creatorUserId}
      AND access_type = 'org_shared'::"access_type"
      AND deletion_claim IS NULL
      AND ${memberStillInOrganization(input.creatorUserId, locked.organizationId)}
      AND ${liveSession}
    ${ARTIFACT_RETURNING}
  `;
  const saved = rows[0];
  if (saved) {
    return { outcome: "private", record: saved };
  }
  if (input.sessionId !== null) {
    const sessions = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "session"
      WHERE id = ${input.sessionId}
        AND "userId" = ${input.creatorUserId}
        AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    `;
    if (sessions.length === 0) {
      return { outcome: "unauthenticated" };
    }
  }
  // The creator is no longer a member of the artifact's organization.
  return { outcome: "not-found" };
}

// Same rule as ActorService, evaluated in the UPDATE so the check and the write
// cannot drift. A session must still be present and unexpired. Its current
// organization is the active membership, or the only membership when that id
// is missing or stale. An API key has no session. The confirmed id and the
// artifact's current organization both have to be the key's organization, and
// the creator has to still be a member of it. Plain EXISTS does not lock those rows.
function shareAuthorizationSql(input: {
  organizationId: string;
  sessionId: string | null;
  apiKeyOrganizationId: string | null;
}): Prisma.Sql {
  const confirmedMembership = Prisma.sql`
    EXISTS (
      SELECT 1
      FROM "member"
      WHERE "userId" = artifact.creator_user_id
        AND "organizationId" = ${input.organizationId}
    )
  `;
  const soleMembership = Prisma.sql`
    (SELECT COUNT(*)::int FROM "member" WHERE "userId" = artifact.creator_user_id) = 1
    AND ${confirmedMembership}
  `;
  if (input.apiKeyOrganizationId !== null) {
    return Prisma.sql`
      ${input.organizationId} = ${input.apiKeyOrganizationId}
      AND artifact.organization_id = ${input.apiKeyOrganizationId}
      AND EXISTS (
        SELECT 1
        FROM "member"
        WHERE "userId" = artifact.creator_user_id
          AND "organizationId" = ${input.apiKeyOrganizationId}
      )
    `;
  }
  if (input.sessionId === null) {
    return soleMembership;
  }
  return Prisma.sql`
    EXISTS (
      SELECT 1
      FROM "session"
      WHERE "session".id = ${input.sessionId}
        AND "session"."userId" = artifact.creator_user_id
        AND "session"."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND (
          (
            "session"."activeOrganizationId" = ${input.organizationId}
            AND EXISTS (
              SELECT 1
              FROM "member"
              WHERE "userId" = artifact.creator_user_id
                AND "organizationId" = "session"."activeOrganizationId"
            )
          )
          OR (
            (
              "session"."activeOrganizationId" IS NULL
              OR "session"."activeOrganizationId" = ''
              OR NOT EXISTS (
                SELECT 1
                FROM "member"
                WHERE "userId" = artifact.creator_user_id
                  AND "organizationId" = "session"."activeOrganizationId"
              )
            )
            AND ${soleMembership}
          )
        )
    )
  `;
}

function apiKeyMetadataMemberIdSql(): Prisma.Sql {
  return Prisma.sql`
    CASE
      WHEN apikey.metadata IS NULL THEN NULL
      WHEN pg_input_is_valid(apikey.metadata, 'jsonb') THEN
        CASE
          WHEN jsonb_typeof(apikey.metadata::jsonb) = 'object'
            THEN NULLIF(apikey.metadata::jsonb ->> 'createdByMemberId', '')
          WHEN jsonb_typeof(apikey.metadata::jsonb) = 'string'
            AND pg_input_is_valid((apikey.metadata::jsonb) #>> '{}', 'jsonb')
            AND jsonb_typeof(((apikey.metadata::jsonb) #>> '{}')::jsonb) = 'object'
            THEN NULLIF((((apikey.metadata::jsonb) #>> '{}')::jsonb) ->> 'createdByMemberId', '')
          ELSE NULL
        END
      ELSE NULL
    END
  `;
}

function projectUpdateAuthorizationSql(input: {
  creatorUserId: string;
  organizationId: string;
  membershipId: string | null;
  sessionId: string | null;
  apiKeyId: string | null;
}): Prisma.Sql {
  const exactMembership = Prisma.sql`
    EXISTS (
      SELECT 1
      FROM member
      WHERE id = ${input.membershipId}
        AND "userId" = ${input.creatorUserId}
        AND "organizationId" = ${input.organizationId}
    )
  `;
  const liveSession = input.sessionId === null
    ? Prisma.empty
    : Prisma.sql`
      AND EXISTS (
        SELECT 1
        FROM "session" AS s
        WHERE s.id = ${input.sessionId}
          AND s."userId" = ${input.creatorUserId}
          AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND (
            s."activeOrganizationId" = ${input.organizationId}
            OR (
              (
                s."activeOrganizationId" IS NULL
                OR s."activeOrganizationId" = ''
                OR NOT EXISTS (
                  SELECT 1
                  FROM member AS active_member
                  WHERE active_member."userId" = ${input.creatorUserId}
                    AND active_member."organizationId" = s."activeOrganizationId"
                )
              )
              AND (
                SELECT COUNT(*)::int
                FROM member AS user_members
                WHERE user_members."userId" = ${input.creatorUserId}
              ) = 1
            )
          )
      )
    `;
  const liveApiKey = input.apiKeyId === null
    ? Prisma.empty
    : Prisma.sql`
      AND EXISTS (
        SELECT 1
        FROM apikey
        WHERE apikey.id = ${input.apiKeyId}
          AND apikey."referenceId" = ${input.organizationId}
          AND apikey.enabled IS NOT FALSE
          AND apikey."key" NOT LIKE 'invalidated:%'
          AND ${apiKeyMetadataMemberIdSql()} = ${input.membershipId}
      )
    `;
  const credential = input.sessionId === null && input.apiKeyId === null
    ? Prisma.sql`AND FALSE`
    : Prisma.sql`${liveSession} ${liveApiKey}`;
  return Prisma.sql`${exactMembership} ${credential}`;
}

async function classifyShareRefusal(
  tx: Prisma.TransactionClient,
  input: ShareAuthorizationInput,
): Promise<ShareWithOrganizationOutcome> {
  const row = await tx.artifact.findUnique({ where: { id: input.id } });
  if (!row || row.creatorUserId !== input.creatorUserId || row.deletionClaim != null) {
    return { outcome: "not-found" };
  }
  if (input.apiKeyOrganizationId && row.organizationId !== input.apiKeyOrganizationId) {
    return { outcome: "not-found" };
  }
  if (row.accessType === "org_shared") {
    return { outcome: "already", record: toArtifactRecord(row) };
  }
  if (input.apiKeyOrganizationId) {
    const members = await tx.$queryRaw<Array<{ organizationId: string }>>`
      SELECT "organizationId"
      FROM "member"
      WHERE "userId" = ${input.creatorUserId}
        AND "organizationId" = ${input.apiKeyOrganizationId}
      LIMIT 1
    `;
    if (members.length === 0) {
      return { outcome: "unauthenticated" };
    }
    return { outcome: "organization-changed" };
  }
  if (input.sessionId) {
    const sessions = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "session"
      WHERE id = ${input.sessionId}
        AND "userId" = ${input.creatorUserId}
        AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    `;
    if (sessions.length === 0) {
      return { outcome: "unauthenticated" };
    }
  }
  const users = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "user" WHERE id = ${input.creatorUserId}
  `;
  if (users.length === 0) {
    return { outcome: "unauthenticated" };
  }
  const currentOrganizationId = await readCurrentOrganizationId(tx, input.creatorUserId, input.sessionId);
  if (currentOrganizationId === null) {
    return { outcome: "organization-required" };
  }
  return { outcome: "organization-changed" };
}

async function readCurrentOrganizationId(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionId: string | null,
): Promise<string | null> {
  let activeOrganizationId: string | null = null;
  if (sessionId) {
    const sessions = await tx.$queryRaw<Array<{ activeOrganizationId: string | null }>>`
      SELECT "activeOrganizationId"
      FROM "session"
      WHERE id = ${sessionId}
        AND "userId" = ${userId}
        AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    `;
    const active = sessions[0]?.activeOrganizationId;
    activeOrganizationId = typeof active === "string" && active.length > 0 ? active : null;
  }
  if (activeOrganizationId) {
    const activeMembership = await tx.$queryRaw<Array<{ organizationId: string }>>`
      SELECT "organizationId"
      FROM "member"
      WHERE "userId" = ${userId} AND "organizationId" = ${activeOrganizationId}
      LIMIT 1
    `;
    if (activeMembership.length === 1) {
      return activeOrganizationId;
    }
  }
  const memberships = await tx.$queryRaw<Array<{ organizationId: string }>>`
    SELECT "organizationId"
    FROM "member"
    WHERE "userId" = ${userId}
    ORDER BY "createdAt" ASC
    LIMIT 2
  `;
  return memberships.length === 1 ? memberships[0]?.organizationId ?? null : null;
}

async function applyShareTimeouts(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${SHARE_LOCK_TIMEOUT}, true)`;
  await tx.$queryRaw`SELECT set_config('statement_timeout', ${SHARE_STATEMENT_TIMEOUT}, true)`;
}

function isRetriableShareConflict(error: unknown): boolean {
  return isShareLockConflict(error) || isArtifactOrganizationForeignKeyViolation(error);
}

function isShareLockConflict(error: unknown): boolean {
  return matchesShareLockConflict(error) || matchesShareLockConflict(errorCause(error));
}

// Only artifact.organization_id's foreign key. A creator-user foreign key, or any other 23503,
// stays a 500 so a real constraint bug is not reported as an organization change.
function isArtifactOrganizationForeignKeyViolation(error: unknown): boolean {
  return matchesArtifactOrganizationForeignKey(error) || matchesArtifactOrganizationForeignKey(errorCause(error));
}

function matchesArtifactOrganizationForeignKey(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  const meta = "meta" in error && typeof error.meta === "object" && error.meta !== null ? error.meta : undefined;
  const metaCode = meta && "code" in meta && typeof meta.code === "string" ? meta.code : "";
  const metaMessage = meta && "message" in meta && typeof meta.message === "string" ? meta.message : "";
  const foreignKey = code === "23503" || metaCode === "23503" || message.includes("23503");
  if (!foreignKey) {
    return false;
  }
  return `${message}\n${metaMessage}`.includes(ARTIFACT_ORGANIZATION_FOREIGN_KEY);
}

function matchesShareLockConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  if (code === "P2028" || code === "P2034") {
    return true;
  }
  const meta = "meta" in error ? error.meta : undefined;
  const metaCode =
    typeof meta === "object" && meta !== null && "code" in meta && typeof meta.code === "string" ? meta.code : "";
  if (metaCode === "40P01" || metaCode === "40001" || metaCode === "55P03" || metaCode === "57014") {
    return true;
  }
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  return /(?:40P01|40001|55P03|57014)/.test(message)
    || /deadlock detected|could not serialize access|canceling statement due to lock timeout|canceling statement due to statement timeout/i.test(message);
}

function errorCause(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("cause" in error)) {
    return undefined;
  }
  return error.cause;
}
