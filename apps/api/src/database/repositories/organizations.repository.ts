import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createdByMemberIdFrom, createdByUserIdFrom } from "../../auth/api-key-scope.js";
import type { InvitationDb } from "../../auth/invitation-token.js";
import { localOrganizationFixture } from "../seed/seed-local-identities.js";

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

export type MemberRecord = {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt: Date;
};

export type InvitationPage = {
  cursorValid: boolean;
  rows: InvitationRecord[];
};

export type MemberPage = {
  cursorValid: boolean;
  rows: MemberRecord[];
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
  hasPublicLink: boolean;
  deleting: boolean;
};

export type MemberArtifactCounts = {
  total: number;
  private: number;
  orgShared: number;
  withPublicLink: number;
  deleting: number;
};

export type ShortenableApiKey = {
  id: string;
  name: string | null;
  metadata: string | null;
  // The expiry the key gets under the limit, from the database clock.
  expiresAt: Date;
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
  async apiKeyMaxExpiresIn(db: InvitationDb, organizationId: string): Promise<number | null> {
    const rows = await db.$queryRaw<Array<{ maxExpiresIn: number | null }>>`
      SELECT "apiKeyMaxExpiresIn" AS "maxExpiresIn"
      FROM organization
      WHERE id = ${organizationId}
    `;
    return rows[0]?.maxExpiresIn ?? null;
  }

  async setApiKeyMaxExpiresIn(db: InvitationDb, organizationId: string, maxExpiresIn: number | null): Promise<void> {
    await db.$executeRaw`
      UPDATE organization
      SET "apiKeyMaxExpiresIn" = ${maxExpiresIn}::integer
      WHERE id = ${organizationId}
    `;
  }

  async lifetimeEnd(db: InvitationDb, maxExpiresIn: number): Promise<Date> {
    const rows = await db.$queryRaw<Array<{ expiresAt: Date }>>`
      SELECT ${lifetimeEndSql(maxExpiresIn)} AS "expiresAt"
    `;
    const expiresAt = rows[0]?.expiresAt;
    if (!expiresAt) {
      throw new Error("The database clock did not return a time.");
    }
    return expiresAt;
  }

  // The keys a limit would shorten. shortenApiKeys uses the same condition.
  async apiKeysOverLifetime(db: InvitationDb, organizationId: string, maxExpiresIn: number): Promise<ShortenableApiKey[]> {
    return db.$queryRaw<ShortenableApiKey[]>`
      SELECT id, name, metadata, ${lifetimeEndSql(maxExpiresIn)} AS "expiresAt"
      FROM apikey
      WHERE ${overLifetimeSql(organizationId, maxExpiresIn)}
      ORDER BY "createdAt", id
    `;
  }

  // Returns the number of keys shortened.
  async shortenApiKeys(db: InvitationDb, organizationId: string, maxExpiresIn: number): Promise<number> {
    return db.$executeRaw`
      UPDATE apikey
      SET "expiresAt" = ${lifetimeEndSql(maxExpiresIn)},
          "updatedAt" = date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE ${overLifetimeSql(organizationId, maxExpiresIn)}
    `;
  }

  async userNames(db: InvitationDb, userIds: readonly string[]): Promise<Map<string, string>> {
    if (userIds.length === 0) {
      return new Map();
    }
    const rows = await db.$queryRaw<Array<{ id: string; name: string }>>`
      SELECT id, name
      FROM "user"
      WHERE id IN (${Prisma.join([...userIds])})
    `;
    return new Map(rows.map((row) => [row.id, row.name]));
  }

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
        AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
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
        EXTRACT(EPOCH FROM (MAX("lastSentAt") + interval '60 seconds' - (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')))
      )::int AS seconds
      FROM invitation
      WHERE "organizationId" = ${organizationId}
        AND lower(email) = ${email}
        AND "lastSentAt" IS NOT NULL
        AND "lastSentAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '60 seconds'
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
        date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '7 days',
        date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
        ${input.inviterId},
        ${input.tokenHash},
        date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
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
          "expiresAt" = date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '7 days',
          "lastSentAt" = date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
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

  // Lock order: user rows ascending by id, then organization rows ascending by
  // id, then memberships, then artifact rows ascending by id, then API keys.
  // An invitation send and a member removal take the acting user before this
  // row. A transfer also locks the recipient user, and the removed member's
  // user, before this row. A share that can change organization_id locks every
  // organization it references, in id order, before its artifact. A legacy key
  // bind and an upload take the membership before the key. Membership or a
  // key before this row can deadlock a transfer.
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
          "updatedAt" = date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE id = ${sessionId}
        AND "userId" = ${userId}
        AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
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
          ("expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS "isExpired"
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
        ("expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS "isExpired"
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
        ("expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS "isExpired"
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
        AND i."expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    `;
    return rows[0] ?? null;
  }

  async listInvitations(
    db: InvitationDb,
    organizationId: string,
    limit: number,
    cursor: string | null,
  ): Promise<InvitationPage> {
    const rows = await db.$queryRaw<Array<{
      cursorValid: boolean;
      rows: Array<{
        id: string;
        email: string;
        role: string | null;
        status: string;
        expiresAt: string | Date;
        lastSentAt: string | Date | null;
        createdAt: string | Date;
      }>;
    }>>`
      SELECT
        (
          ${cursor}::text IS NULL
          OR EXISTS (
            SELECT 1
            FROM invitation AS cursor_invitation
            WHERE cursor_invitation.id = ${cursor}::text
              AND cursor_invitation."organizationId" = ${organizationId}
          )
        ) AS "cursorValid",
        COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'id', page.id,
              'email', page.email,
              'role', page.role,
              'status', page.status,
              'expiresAt', page."expiresAt",
              'lastSentAt', page."lastSentAt",
              'createdAt', page."createdAt"
            )
            ORDER BY page."createdAt" DESC, page.id DESC
          ),
          '[]'::jsonb
        ) AS rows
      FROM (
        SELECT i.id, i.email, i.role, i.status, i."expiresAt", i."lastSentAt", i."createdAt"
        FROM invitation AS i
        WHERE i."organizationId" = ${organizationId}
          AND (
            ${cursor}::text IS NULL
            OR EXISTS (
              SELECT 1
              FROM invitation AS cursor_invitation
              WHERE cursor_invitation.id = ${cursor}::text
                AND cursor_invitation."organizationId" = ${organizationId}
                AND (i."createdAt", i.id) < (cursor_invitation."createdAt", cursor_invitation.id)
            )
          )
        ORDER BY i."createdAt" DESC, i.id DESC
        LIMIT ${limit}
      ) AS page
    `;
    const page = rows[0];
    return {
      cursorValid: page?.cursorValid ?? false,
      rows: (page?.rows ?? []).map((row) => ({
        id: row.id,
        email: row.email,
        role: row.role,
        status: row.status,
        expiresAt: timestampFromJson(row.expiresAt),
        lastSentAt: row.lastSentAt === null ? null : timestampFromJson(row.lastSentAt),
        createdAt: timestampFromJson(row.createdAt),
      })),
    };
  }

  // Joined date ascending, then id. The cursor is exclusive.
  async listMembers(
    db: InvitationDb,
    organizationId: string,
    limit: number,
    cursor: string | null,
  ): Promise<MemberPage> {
    const rows = await db.$queryRaw<Array<{
      cursorValid: boolean;
      rows: Array<{
        id: string;
        name: string;
        email: string;
        role: string;
        createdAt: string | Date;
      }>;
    }>>`
      SELECT
        (
          ${cursor}::text IS NULL
          OR EXISTS (
            SELECT 1
            FROM member AS cursor_member
            WHERE cursor_member.id = ${cursor}::text
              AND cursor_member."organizationId" = ${organizationId}
          )
        ) AS "cursorValid",
        COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'id', page.id,
              'name', page.name,
              'email', page.email,
              'role', page.role,
              'createdAt', page."createdAt"
            )
            ORDER BY page."createdAt" ASC, page.id ASC
          ),
          '[]'::jsonb
        ) AS rows
      FROM (
        SELECT m.id, u.name, u.email, m.role, m."createdAt"
        FROM member AS m
        JOIN "user" AS u ON u.id = m."userId"
        WHERE m."organizationId" = ${organizationId}
          AND (
            ${cursor}::text IS NULL
            OR EXISTS (
              SELECT 1
              FROM member AS cursor_member
              WHERE cursor_member.id = ${cursor}::text
                AND cursor_member."organizationId" = ${organizationId}
                AND (m."createdAt", m.id) > (cursor_member."createdAt", cursor_member.id)
            )
          )
        ORDER BY m."createdAt" ASC, m.id ASC
        LIMIT ${limit}
      ) AS page
    `;
    const page = rows[0];
    return {
      cursorValid: page?.cursorValid ?? false,
      rows: (page?.rows ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role,
        createdAt: timestampFromJson(row.createdAt),
      })),
    };
  }

  async listPendingInvitations(db: InvitationDb, organizationId: string, limit: number): Promise<InvitationRecord[]> {
    return db.$queryRaw<InvitationRecord[]>`
      SELECT id, email, role, status, "expiresAt", "lastSentAt", "createdAt"
      FROM invitation
      WHERE "organizationId" = ${organizationId}
        AND status = 'pending'
        AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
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

  async listMemberArtifacts(
    db: InvitationDb,
    userId: string,
    organizationId: string,
    lock: boolean,
  ): Promise<MemberArtifactRow[]> {
    const locking = lock ? Prisma.sql`FOR UPDATE` : Prisma.empty;
    return db.$queryRaw<MemberArtifactRow[]>`
      SELECT
        id::text AS id,
        access_type AS "accessType",
        (share_token_hash IS NOT NULL) AS "hasPublicLink",
        (deletion_claim IS NOT NULL) AS deleting
      FROM artifact
      WHERE creator_user_id = ${userId}
        AND organization_id = ${organizationId}
      ORDER BY id
      ${locking}
    `;
  }

  async invalidateMemberApiKeys(
    db: InvitationDb,
    organizationId: string,
    userId: string,
    memberId: string,
  ): Promise<void> {
    const candidates = await db.$queryRaw<Array<{ id: string; metadata: string | null }>>`
      SELECT id, metadata, "key" AS key_digest
      FROM apikey
      WHERE "referenceId" = ${organizationId}
        AND "key" NOT LIKE 'invalidated:%'
    `;
    const ids = candidates
      .filter((row) => {
        const createdByUserId = createdByUserIdFrom(row.metadata);
        const createdByMemberId = createdByMemberIdFrom(row.metadata);
        return createdByUserId === userId || createdByMemberId === memberId;
      })
      .map((row) => row.id)
      .sort();
    if (ids.length === 0) {
      return;
    }
    const idList = Prisma.join(ids);
    const locked = await db.$queryRaw<Array<{ id: string; metadata: string | null }>>`
      SELECT id, metadata
      FROM apikey
      WHERE id IN (${idList})
      ORDER BY id
      FOR UPDATE
    `;
    for (const row of locked) {
      const createdByUserId = createdByUserIdFrom(row.metadata);
      const createdByMemberId = createdByMemberIdFrom(row.metadata);
      if (createdByUserId !== userId && createdByMemberId !== memberId) {
        continue;
      }
      const invalidated = `invalidated:${row.id}`;
      await db.$executeRaw`
        UPDATE apikey
        SET "key" = ${invalidated},
            enabled = false,
            "updatedAt" = date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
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

  // Id order keeps two removers from locking the same artifacts in opposite orders.
  // A claimed row is not moved. Removal resumes that deletion instead.
  async lockMemberArtifacts(db: InvitationDb, userId: string, organizationId: string): Promise<MemberArtifactRow[]> {
    return this.listMemberArtifacts(db, userId, organizationId, true);
  }

  async memberProjectIds(db: InvitationDb, userId: string, organizationId: string): Promise<string[]> {
    const rows = await db.project.findMany({
      where: { createdByUserId: userId, organizationId },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    return rows.map((row) => row.id);
  }

  async reassignMemberProjects(
    db: InvitationDb,
    input: {
      ids: readonly string[];
      fromUserId: string;
      organizationId: string;
      toUserId: string;
    },
  ): Promise<number> {
    if (input.ids.length === 0) {
      return 0;
    }
    const updated = await db.project.updateMany({
      where: {
        id: { in: [...input.ids] },
        organizationId: input.organizationId,
        createdByUserId: input.fromUserId,
      },
      data: {
        createdByUserId: input.toUserId,
        updatedAt: new Date(),
      },
    });
    return updated.count;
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

  // The seeded local organization is a fixture, not one a person created.
  async realOrganizationIds(db: InvitationDb, limit: number): Promise<string[]> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM organization WHERE id <> ${localOrganizationFixture.id} ORDER BY id LIMIT ${limit}
    `;
    return rows.map((row) => row.id);
  }

  // Serializes first-organization creation across API processes until the transaction ends.
  // It is taken before any row lock, and nothing takes it while holding one.
  async lockSingleOrganization(db: InvitationDb): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('factrove:single-organization', 0))`;
  }

  // fresh is by the database clock. An older sign-in no longer makes the session eligible.
  async googleSignIn(db: InvitationDb, sessionId: string): Promise<{ domain: string; fresh: boolean } | null> {
    const rows = await db.$queryRaw<Array<{ hosted_domain: string; fresh: boolean }>>`
      SELECT hosted_domain, created_at > CURRENT_TIMESTAMP - INTERVAL '24 hours' AS fresh
      FROM google_sign_in
      WHERE session_id = ${sessionId}
    `;
    const row = rows[0];
    return row ? { domain: row.hosted_domain, fresh: row.fresh } : null;
  }

  // Everything that could reach the account without this Google session: the password,
  // the other sessions, and any unused password reset. The caller holds the user row.
  async removeEarlierAccess(db: InvitationDb, userId: string, keptSessionId: string): Promise<void> {
    await db.$executeRaw`DELETE FROM account WHERE "userId" = ${userId} AND "providerId" = 'credential'`;
    await db.$executeRaw`DELETE FROM session WHERE "userId" = ${userId} AND id <> ${keptSessionId}`;
    await db.$executeRaw`DELETE FROM verification WHERE value = ${userId}`;
  }

  async hasPassword(db: InvitationDb, userId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM account WHERE "userId" = ${userId} AND "providerId" = 'credential'
    `;
    return rows.length > 0;
  }

  async deleteSession(db: InvitationDb, sessionId: string): Promise<void> {
    await db.$executeRaw`DELETE FROM session WHERE id = ${sessionId}`;
  }

  // Expired rows too, because they can be resent. The caller holds the organization row.
  async cancelInvitationsFor(db: InvitationDb, organizationId: string, email: string): Promise<void> {
    await db.$executeRaw`
      UPDATE invitation
      SET status = 'canceled', "tokenHash" = NULL
      WHERE "organizationId" = ${organizationId}
        AND lower(email) = ${email}
        AND status IN ('pending', 'expired')
    `;
  }

  async recordGoogleSignIn(db: InvitationDb, sessionId: string, hostedDomain: string): Promise<void> {
    await db.$executeRaw`
      INSERT INTO google_sign_in (session_id, hosted_domain)
      VALUES (${sessionId}, ${hostedDomain})
      ON CONFLICT (session_id) DO UPDATE SET hosted_domain = EXCLUDED.hosted_domain
    `;
  }

  async joinIsBlocked(db: InvitationDb, organizationId: string, userId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ user_id: string }>>`
      SELECT user_id FROM organization_join_block
      WHERE organization_id = ${organizationId} AND user_id = ${userId}
    `;
    return rows.length > 0;
  }

  async blockJoin(db: InvitationDb, organizationId: string, userId: string): Promise<void> {
    await db.$executeRaw`
      INSERT INTO organization_join_block (organization_id, user_id)
      VALUES (${organizationId}, ${userId})
      ON CONFLICT (organization_id, user_id) DO NOTHING
    `;
  }

  async unblockJoin(db: InvitationDb, organizationId: string, userId: string): Promise<void> {
    await db.$executeRaw`
      DELETE FROM organization_join_block
      WHERE organization_id = ${organizationId} AND user_id = ${userId}
    `;
  }

  // The caller holds the organization row, which invitation writes also take first.
  async lockLivePendingInvitationId(db: InvitationDb, organizationId: string, email: string): Promise<string | null> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM invitation
      WHERE "organizationId" = ${organizationId}
        AND lower(email) = ${email}
        AND status = 'pending'
        AND role = 'member'
        AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      FOR UPDATE
    `;
    return rows[0]?.id ?? null;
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

function lifetimeEndSql(maxExpiresIn: number): Prisma.Sql {
  return Prisma.sql`(date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + make_interval(secs => ${maxExpiresIn}::double precision))`;
}

// A disabled key, including an invalidated one, is left alone. An expired key
// is before the new end, so it is left alone too. Nothing gets longer.
function overLifetimeSql(organizationId: string, maxExpiresIn: number): Prisma.Sql {
  return Prisma.sql`"referenceId" = ${organizationId}
    AND enabled IS DISTINCT FROM FALSE
    AND ("expiresAt" IS NULL OR "expiresAt" > ${lifetimeEndSql(maxExpiresIn)})`;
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

function timestampFromJson(value: string | Date): Date {
  if (value instanceof Date) {
    return value;
  }
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`;
  const timestamp = new Date(normalized);
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error("Database timestamp is invalid.");
  }
  return timestamp;
}
