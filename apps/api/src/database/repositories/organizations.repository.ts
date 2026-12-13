import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { InvitationDb } from "../../auth/invitation-token.js";

export type LockedUser = {
  id: string;
  email: string;
  emailVerified: boolean;
};

export type InvitationRecord = {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date;
  lastSentAt: Date | null;
  createdAt: Date;
};

export type LockedInvitation = InvitationRecord & {
  tokenHash: string | null;
  organizationId: string;
  inviterId: string;
  isExpired: boolean;
};

export type InvitationPreviewRecord = {
  organizationName: string;
  inviterName: string;
  email: string;
  expiresAt: Date;
};

export type InvitationCursor = {
  createdAt: Date;
  id: string;
};

export type MemberRecord = {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt: Date;
};

export type LockedMember = {
  id: string;
  userId: string;
  role: string;
  name: string;
  email: string;
};

export type MemberArtifactRow = {
  id: string;
  accessType: "private" | "org_shared";
};

export type MemberArtifactCounts = {
  total: number;
  private: number;
  orgShared: number;
  withPublicLink: number;
};

export type MemberRemovalAuditInput = {
  id: string;
  organizationId: string;
  actorUserId: string;
  actorMemberId: string;
  removedUserId: string;
  removedMemberId: string;
  action: "transfer" | "delete";
  recipientUserId: string | null;
  recipientMemberId: string | null;
  privateArtifacts: "keep_private" | "share_with_org" | null;
  artifactIds: readonly string[];
};

@Injectable()
export class OrganizationsRepository {
  async lockUser(db: InvitationDb, userId: string): Promise<LockedUser | null> {
    const rows = await db.$queryRaw<LockedUser[]>`
      SELECT id, email, "emailVerified"
      FROM "user"
      WHERE id = ${userId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async sessionIsCurrent(db: InvitationDb, sessionId: string, userId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM session
      WHERE id = ${sessionId}
        AND "userId" = ${userId}
        AND "expiresAt" > CURRENT_TIMESTAMP
    `;
    return rows.length === 1;
  }

  async membershipShare(
    db: InvitationDb,
    userId: string,
    organizationId: string,
  ): Promise<{ id: string; role: string } | null> {
    const rows = await db.$queryRaw<Array<{ id: string; role: string }>>`
      SELECT id, role
      FROM member
      WHERE "userId" = ${userId}
        AND "organizationId" = ${organizationId}
      FOR SHARE
    `;
    return rows[0] ?? null;
  }

  async membershipRole(db: InvitationDb, userId: string, organizationId: string): Promise<string | null> {
    const rows = await db.$queryRaw<Array<{ role: string }>>`
      SELECT role
      FROM member
      WHERE "userId" = ${userId}
        AND "organizationId" = ${organizationId}
      FOR SHARE
    `;
    return rows[0]?.role ?? null;
  }

  async membershipCount(db: InvitationDb, userId: string): Promise<number> {
    const rows = await db.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS count
      FROM member
      WHERE "userId" = ${userId}
    `;
    return Number(rows[0]?.count ?? 0);
  }

  async emailHasMembership(db: InvitationDb, organizationId: string, email: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ found: boolean }>>`
      SELECT TRUE AS found
      FROM member AS m
      JOIN "user" AS u ON u.id = m."userId"
      WHERE m."organizationId" = ${organizationId}
        AND lower(u.email) = ${email}
      LIMIT 1
    `;
    return rows.length > 0;
  }

  async pendingId(
    db: InvitationDb,
    organizationId: string,
    email: string,
    exceptId?: string,
  ): Promise<string | null> {
    const rows = exceptId === undefined
      ? await db.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM invitation
          WHERE "organizationId" = ${organizationId}
            AND lower(email) = ${email}
            AND status = 'pending'
          LIMIT 1
        `
      : await db.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM invitation
          WHERE "organizationId" = ${organizationId}
            AND lower(email) = ${email}
            AND status = 'pending'
            AND id <> ${exceptId}
          LIMIT 1
        `;
    return rows[0]?.id ?? null;
  }

  async cooldownSeconds(db: InvitationDb, organizationId: string, email: string): Promise<number> {
    const rows = await db.$queryRaw<Array<{ seconds: number | null }>>`
      SELECT CEIL(
        EXTRACT(EPOCH FROM (MAX("lastSentAt") + interval '60 seconds' - CURRENT_TIMESTAMP))
      )::int AS seconds
      FROM invitation
      WHERE "organizationId" = ${organizationId}
        AND lower(email) = ${email}
        AND "lastSentAt" IS NOT NULL
        AND "lastSentAt" > CURRENT_TIMESTAMP - interval '60 seconds'
    `;
    const seconds = Number(rows[0]?.seconds ?? 0);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }

  async insertInvitation(
    db: InvitationDb,
    input: { id: string; organizationId: string; email: string; inviterId: string; tokenHash: string },
  ): Promise<InvitationRecord> {
    const rows = await db.$queryRaw<InvitationRecord[]>`
      INSERT INTO invitation (
        id,
        "organizationId",
        email,
        role,
        status,
        "expiresAt",
        "createdAt",
        "inviterId",
        "tokenHash",
        "lastSentAt"
      ) VALUES (
        ${input.id},
        ${input.organizationId},
        ${input.email},
        'member',
        'pending',
        CURRENT_TIMESTAMP + interval '7 days',
        CURRENT_TIMESTAMP,
        ${input.inviterId},
        ${input.tokenHash},
        CURRENT_TIMESTAMP
      )
      RETURNING id, email, role, status, "expiresAt", "lastSentAt", "createdAt"
    `;
    return requiredRow(rows);
  }

  async rotateInvitation(
    db: InvitationDb,
    input: { id: string; organizationId: string; tokenHash: string },
  ): Promise<InvitationRecord | null> {
    const rows = await db.$queryRaw<InvitationRecord[]>`
      UPDATE invitation
      SET "tokenHash" = ${input.tokenHash},
          status = 'pending',
          "expiresAt" = CURRENT_TIMESTAMP + interval '7 days',
          "lastSentAt" = CURRENT_TIMESTAMP
      WHERE id = ${input.id}
        AND "organizationId" = ${input.organizationId}
        AND status IN ('pending', 'expired')
      RETURNING id, email, role, status, "expiresAt", "lastSentAt", "createdAt"
    `;
    return rows[0] ?? null;
  }

  async findInvitation(db: InvitationDb, id: string, organizationId: string): Promise<LockedInvitation | null> {
    const rows = await this.invitationRows(db, id, organizationId, false);
    return rows[0] ?? null;
  }

  // Shared by every owner of this organization. An invitation send and a member
  // removal lock the acting user first, then this row, then memberships. A
  // transfer also locks the recipient user before this row. Artifact rows come
  // after the memberships. Membership before this row can deadlock that transfer.
  async lockOrganization(db: InvitationDb, organizationId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM organization
      WHERE id = ${organizationId}
      FOR UPDATE
    `;
    return rows.length === 1;
  }

  // The invitation row is read, not locked. The organization lock comes first so
  // a later invitation lock cannot wait while another transaction holds this row.
  async lockInvitationOrganization(db: InvitationDb, invitationId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT organization.id
      FROM organization
      WHERE organization.id = (
        SELECT "organizationId"
        FROM invitation
        WHERE id = ${invitationId}
      )
      FOR UPDATE OF organization
    `;
    return rows.length === 1;
  }

  async lockInvitation(db: InvitationDb, id: string, organizationId: string): Promise<LockedInvitation | null> {
    const rows = await this.invitationRows(db, id, organizationId, true);
    return rows[0] ?? null;
  }

  async activateSession(db: InvitationDb, sessionId: string, userId: string, organizationId: string): Promise<number> {
    return db.$executeRaw`
      UPDATE session
      SET "activeOrganizationId" = ${organizationId},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE id = ${sessionId}
        AND "userId" = ${userId}
        AND "expiresAt" > CURRENT_TIMESTAMP
    `;
  }

  private invitationRows(
    db: InvitationDb,
    id: string,
    organizationId: string,
    lock: boolean,
  ): Promise<LockedInvitation[]> {
    if (lock) {
      return db.$queryRaw<LockedInvitation[]>`
        SELECT
          id,
          email,
          role,
          status,
          "tokenHash",
          "organizationId",
          "inviterId",
          "expiresAt",
          "lastSentAt",
          "createdAt",
          ("expiresAt" <= CURRENT_TIMESTAMP) AS "isExpired"
        FROM invitation
        WHERE id = ${id}
          AND "organizationId" = ${organizationId}
        FOR UPDATE
      `;
    }
    return db.$queryRaw<LockedInvitation[]>`
      SELECT
        id,
        email,
        role,
        status,
        "tokenHash",
        "organizationId",
        "inviterId",
        "expiresAt",
        "lastSentAt",
        "createdAt",
        ("expiresAt" <= CURRENT_TIMESTAMP) AS "isExpired"
      FROM invitation
      WHERE id = ${id}
        AND "organizationId" = ${organizationId}
    `;
  }

  async lockInvitationById(db: InvitationDb, id: string): Promise<LockedInvitation | null> {
    const rows = await db.$queryRaw<LockedInvitation[]>`
      SELECT
        id,
        email,
        role,
        status,
        "tokenHash",
        "organizationId",
        "inviterId",
        "expiresAt",
        "lastSentAt",
        "createdAt",
        ("expiresAt" <= CURRENT_TIMESTAMP) AS "isExpired"
      FROM invitation
      WHERE id = ${id}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async findIdByHash(db: InvitationDb, tokenHash: string): Promise<string | null> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM invitation
      WHERE "tokenHash" = ${tokenHash}
    `;
    return rows[0]?.id ?? null;
  }

  async previewByHash(db: InvitationDb, tokenHash: string): Promise<InvitationPreviewRecord | null> {
    const rows = await db.$queryRaw<InvitationPreviewRecord[]>`
      SELECT
        o.name AS "organizationName",
        u.name AS "inviterName",
        i.email AS email,
        i."expiresAt" AS "expiresAt"
      FROM invitation AS i
      JOIN organization AS o ON o.id = i."organizationId"
      JOIN "user" AS u ON u.id = i."inviterId"
      WHERE i."tokenHash" = ${tokenHash}
        AND i.status = 'pending'
        AND i."expiresAt" > CURRENT_TIMESTAMP
    `;
    return rows[0] ?? null;
  }

  async cursorCreatedAt(db: InvitationDb, organizationId: string, id: string): Promise<Date | null> {
    const rows = await db.$queryRaw<Array<{ createdAt: Date }>>`
      SELECT "createdAt"
      FROM invitation
      WHERE id = ${id}
        AND "organizationId" = ${organizationId}
    `;
    return rows[0]?.createdAt ?? null;
  }

  async listInvitations(
    db: InvitationDb,
    organizationId: string,
    limit: number,
    cursor: InvitationCursor | null,
  ): Promise<InvitationRecord[]> {
    if (cursor) {
      return db.$queryRaw<InvitationRecord[]>`
        SELECT id, email, role, status, "expiresAt", "lastSentAt", "createdAt"
        FROM invitation
        WHERE "organizationId" = ${organizationId}
          AND ("createdAt", id) < (${cursor.createdAt}, ${cursor.id})
        ORDER BY "createdAt" DESC, id DESC
        LIMIT ${limit}
      `;
    }
    return db.$queryRaw<InvitationRecord[]>`
      SELECT id, email, role, status, "expiresAt", "lastSentAt", "createdAt"
      FROM invitation
      WHERE "organizationId" = ${organizationId}
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${limit}
    `;
  }

  async memberCursor(db: InvitationDb, organizationId: string, id: string): Promise<Date | null> {
    const rows = await db.$queryRaw<Array<{ createdAt: Date }>>`
      SELECT "createdAt"
      FROM member
      WHERE id = ${id}
        AND "organizationId" = ${organizationId}
    `;
    return rows[0]?.createdAt ?? null;
  }

  // Joined date ascending, then id. The cursor is exclusive.
  async listMembers(
    db: InvitationDb,
    organizationId: string,
    limit: number,
    cursor: InvitationCursor | null,
  ): Promise<MemberRecord[]> {
    if (cursor) {
      return db.$queryRaw<MemberRecord[]>`
        SELECT m.id, u.name, u.email, m.role, m."createdAt"
        FROM member AS m
        JOIN "user" AS u ON u.id = m."userId"
        WHERE m."organizationId" = ${organizationId}
          AND (m."createdAt", m.id) > (${cursor.createdAt}, ${cursor.id})
        ORDER BY m."createdAt" ASC, m.id ASC
        LIMIT ${limit}
      `;
    }
    return db.$queryRaw<MemberRecord[]>`
      SELECT m.id, u.name, u.email, m.role, m."createdAt"
      FROM member AS m
      JOIN "user" AS u ON u.id = m."userId"
      WHERE m."organizationId" = ${organizationId}
      ORDER BY m."createdAt" ASC, m.id ASC
      LIMIT ${limit}
    `;
  }

  async listPendingInvitations(db: InvitationDb, organizationId: string, limit: number): Promise<InvitationRecord[]> {
    return db.$queryRaw<InvitationRecord[]>`
      SELECT id, email, role, status, "expiresAt", "lastSentAt", "createdAt"
      FROM invitation
      WHERE "organizationId" = ${organizationId}
        AND status = 'pending'
        AND "expiresAt" > CURRENT_TIMESTAMP
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${limit}
    `;
  }

  async organizationIdentity(db: InvitationDb, id: string): Promise<{ id: string; name: string } | null> {
    const rows = await db.$queryRaw<Array<{ id: string; name: string }>>`
      SELECT id, name
      FROM organization
      WHERE id = ${id}
    `;
    return rows[0] ?? null;
  }

  async userName(db: InvitationDb, id: string): Promise<string | null> {
    const rows = await db.$queryRaw<Array<{ name: string }>>`
      SELECT name
      FROM "user"
      WHERE id = ${id}
    `;
    return rows[0]?.name ?? null;
  }

  // Locks the membership row only. The joined user row stays unlocked so this
  // cannot cycle with a transaction that locks that user before the organization.
  async peekMember(db: InvitationDb, id: string, organizationId: string): Promise<LockedMember | null> {
    const rows = await db.$queryRaw<LockedMember[]>`
      SELECT m.id, m."userId", m.role, u.name, u.email
      FROM member AS m
      JOIN "user" AS u ON u.id = m."userId"
      WHERE m.id = ${id}
        AND m."organizationId" = ${organizationId}
    `;
    return rows[0] ?? null;
  }

  async listMemberArtifactIds(db: InvitationDb, userId: string, organizationId: string): Promise<string[]> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id::text AS id
      FROM artifact
      WHERE creator_user_id = ${userId}
        AND organization_id = ${organizationId}
      ORDER BY id
    `;
    return rows.map((row) => row.id);
  }

  async invalidateMemberApiKeys(
    db: InvitationDb,
    organizationId: string,
    userId: string,
    memberId: string,
  ): Promise<void> {
    const rows = await db.$queryRaw<Array<{ id: string; metadata: string | null }>>`
      SELECT id, metadata
      FROM apikey
      WHERE "referenceId" = ${organizationId}
      FOR UPDATE
    `;
    for (const row of rows) {
      const metadata = parseKeyMetadata(row.metadata);
      const createdByUserId = metadata?.createdByUserId;
      const createdByMemberId = metadata?.createdByMemberId;
      if (createdByUserId !== userId && createdByMemberId !== memberId) {
        continue;
      }
      const invalidated = `invalidated:${row.id}`;
      await db.$executeRaw`
        UPDATE apikey
        SET "key" = ${invalidated},
            enabled = false,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE id = ${row.id}
          AND "key" NOT LIKE 'invalidated:%'
      `;
    }
  }

  async lockMember(db: InvitationDb, id: string, organizationId: string): Promise<LockedMember | null> {
    const rows = await db.$queryRaw<LockedMember[]>`
      SELECT m.id, m."userId", m.role, u.name, u.email
      FROM member AS m
      JOIN "user" AS u ON u.id = m."userId"
      WHERE m.id = ${id}
        AND m."organizationId" = ${organizationId}
      FOR UPDATE OF m
    `;
    return rows[0] ?? null;
  }

  async readMember(db: InvitationDb, id: string, organizationId: string): Promise<LockedMember | null> {
    const rows = await db.$queryRaw<LockedMember[]>`
      SELECT m.id, m."userId", m.role, u.name, u.email
      FROM member AS m
      JOIN "user" AS u ON u.id = m."userId"
      WHERE m.id = ${id}
        AND m."organizationId" = ${organizationId}
      FOR SHARE OF m
    `;
    return rows[0] ?? null;
  }

  async memberWasRemoved(db: InvitationDb, organizationId: string, memberId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ found: boolean }>>`
      SELECT TRUE AS found
      FROM member_removal_audit
      WHERE organization_id = ${organizationId}
        AND removed_member_id = ${memberId}
      LIMIT 1
    `;
    return rows.length > 0;
  }

  async countMemberArtifacts(db: InvitationDb, userId: string, organizationId: string): Promise<MemberArtifactCounts> {
    const rows = await db.$queryRaw<MemberArtifactCounts[]>`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE access_type = 'private')::int AS private,
        COUNT(*) FILTER (WHERE access_type = 'org_shared')::int AS "orgShared",
        COUNT(*) FILTER (WHERE share_token_hash IS NOT NULL)::int AS "withPublicLink"
      FROM artifact
      WHERE creator_user_id = ${userId}
        AND organization_id = ${organizationId}
    `;
    return rows[0] ?? { total: 0, private: 0, orgShared: 0, withPublicLink: 0 };
  }

  // Id order keeps two removers from locking the same artifacts in opposite orders.
  async lockMemberArtifacts(db: InvitationDb, userId: string, organizationId: string): Promise<MemberArtifactRow[]> {
    return db.$queryRaw<MemberArtifactRow[]>`
      SELECT id::text AS id, access_type AS "accessType"
      FROM artifact
      WHERE creator_user_id = ${userId}
        AND organization_id = ${organizationId}
      ORDER BY id
      FOR UPDATE
    `;
  }

  async reassignMemberArtifacts(
    db: InvitationDb,
    input: {
      ids: readonly string[];
      fromUserId: string;
      organizationId: string;
      toUserId: string;
      privateArtifacts: "keep_private" | "share_with_org" | "make_private";
    },
  ): Promise<number> {
    if (input.ids.length === 0) {
      return 0;
    }
    const ids = Prisma.join(input.ids.map((id) => Prisma.sql`${id}::uuid`));
    if (input.privateArtifacts === "share_with_org") {
      return db.$executeRaw`
        UPDATE artifact
        SET creator_user_id = ${input.toUserId},
            access_type = CASE
              WHEN access_type = 'private' THEN 'org_shared'::"access_type"
              ELSE access_type
            END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id IN (${ids})
          AND creator_user_id = ${input.fromUserId}
          AND organization_id = ${input.organizationId}
          AND deletion_claim IS NULL
      `;
    }
    if (input.privateArtifacts === "make_private") {
      return db.$executeRaw`
        UPDATE artifact
        SET creator_user_id = ${input.toUserId},
            access_type = 'private',
            share_token = NULL,
            share_token_hash = NULL,
            share_password_hash = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE id IN (${ids})
          AND creator_user_id = ${input.fromUserId}
          AND organization_id = ${input.organizationId}
          AND deletion_claim IS NULL
      `;
    }
    return db.$executeRaw`
      UPDATE artifact
      SET creator_user_id = ${input.toUserId},
          updated_at = CURRENT_TIMESTAMP
      WHERE id IN (${ids})
        AND creator_user_id = ${input.fromUserId}
        AND organization_id = ${input.organizationId}
        AND deletion_claim IS NULL
    `;
  }

  async deleteMembership(db: InvitationDb, id: string, organizationId: string): Promise<number> {
    return db.$executeRaw`
      DELETE FROM member
      WHERE id = ${id}
        AND "organizationId" = ${organizationId}
        AND role <> 'owner'
    `;
  }

  async insertMemberRemovalAudit(db: InvitationDb, input: MemberRemovalAuditInput): Promise<void> {
    const artifactIds = textArray(input.artifactIds);
    await db.$executeRaw`
      INSERT INTO member_removal_audit (
        id,
        organization_id,
        actor_user_id,
        actor_member_id,
        removed_user_id,
        removed_member_id,
        action,
        recipient_user_id,
        recipient_member_id,
        private_artifacts,
        artifact_ids,
        deleted_artifact_ids,
        artifact_count,
        created_at
      )
      VALUES (
        ${input.id}::uuid,
        ${input.organizationId},
        ${input.actorUserId},
        ${input.actorMemberId},
        ${input.removedUserId},
        ${input.removedMemberId},
        ${input.action},
        ${input.recipientUserId},
        ${input.recipientMemberId},
        ${input.privateArtifacts},
        ${artifactIds},
        ARRAY[]::text[],
        ${input.artifactIds.length},
        CURRENT_TIMESTAMP
      )
    `;
  }

  async recordDeletedArtifacts(db: InvitationDb, id: string, artifactIds: readonly string[]): Promise<void> {
    const deleted = textArray(artifactIds);
    await db.$executeRaw`
      UPDATE member_removal_audit
      SET deleted_artifact_ids = ${deleted}
      WHERE id = ${id}::uuid
    `;
  }
}

function parseKeyMetadata(metadata: string | null): { createdByUserId?: string; createdByMemberId?: string } | null {
  if (!metadata) {
    return null;
  }
  try {
    const parsed = JSON.parse(metadata) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as { createdByUserId?: unknown; createdByMemberId?: unknown };
    return {
      ...(typeof record.createdByUserId === "string" ? { createdByUserId: record.createdByUserId } : {}),
      ...(typeof record.createdByMemberId === "string" ? { createdByMemberId: record.createdByMemberId } : {}),
    };
  } catch {
    return null;
  }
}

function textArray(values: readonly string[]): Prisma.Sql {
  if (values.length === 0) {
    return Prisma.sql`ARRAY[]::text[]`;
  }
  return Prisma.sql`ARRAY[${Prisma.join([...values])}]::text[]`;
}

function requiredRow(rows: InvitationRecord[]): InvitationRecord {
  const row = rows[0];
  if (!row) {
    throw new Error("Invitation insert did not return a row.");
  }
  return row;
}
