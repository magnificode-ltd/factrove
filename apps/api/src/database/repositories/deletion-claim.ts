import { Prisma } from "@prisma/client";
import { lockOrganizationPurge } from "../../organizations/purge.js";

// A deletion claim is final. The row stays claimed until the stored object
// and the row are both gone. Nothing clears the token.
//
// The claim write makes the row private and clears the share token, its hash,
// and the password hash. A claimed row cannot serve a public link.
//
// finish deletes the row while the token still matches. When a caller is
// present, that same statement requires the caller's organization and that
// the caller is an owner of it or the row's creator in it. A row that is
// already gone is not a conflict.
//
// Each removal that chooses the artifact inserts a row in
// artifact_deletion_audit. Finishing appends the artifact id to every linked
// audit, including the removal that finishes it.

export const unclaimedArtifact = { deletionClaim: null } as const;

export const unclaimedSql = Prisma.sql`deletion_claim IS NULL`;

export type DeletionClaim = {
  token: string;
  objectKey: string;
  contentRevision: number;
};

export type DeletionCaller = {
  userId: string;
  organizationId: string;
};

type ClaimDb = Prisma.TransactionClient | {
  $queryRaw: Prisma.TransactionClient["$queryRaw"];
  $executeRaw: Prisma.TransactionClient["$executeRaw"];
};

const privateUnsharedSql = Prisma.sql`
  access_type = 'private',
  share_token = NULL,
  share_token_hash = NULL,
  share_password_hash = NULL,
`;

export async function claimArtifactDeletion(
  db: ClaimDb,
  input: {
    id: string;
    token: string;
    creatorUserId: string;
    organizationId: string;
    contentRevision: number;
    objectKey: string;
    auditId?: string;
    memberRequired: boolean;
  },
): Promise<boolean> {
  const memberSql = input.memberRequired
    ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM member
        WHERE "userId" = ${input.creatorUserId}
          AND "organizationId" = ${input.organizationId}
      )`
    : Prisma.empty;
  const updated = await db.$executeRaw`
    UPDATE artifact
    SET deletion_claim = ${input.token},
        deletion_claimed_at = CURRENT_TIMESTAMP,
        ${privateUnsharedSql}
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ${input.id}::uuid
      AND deletion_claim IS NULL
      AND creator_user_id = ${input.creatorUserId}
      AND organization_id = ${input.organizationId}
      AND content_revision = ${input.contentRevision}
      AND object_key = ${input.objectKey}
      ${memberSql}
  `;
  if (Number(updated) !== 1) {
    return false;
  }
  if (input.auditId) {
    await linkDeletionAudits(db, [input.id], input.auditId);
  }
  return true;
}

export async function readArtifactDeletionClaim(db: ClaimDb, id: string): Promise<DeletionClaim | null> {
  const rows = await db.$queryRaw<Array<{
    token: string;
    objectKey: string;
    contentRevision: number;
  }>>`
    SELECT
      deletion_claim AS token,
      object_key AS "objectKey",
      content_revision AS "contentRevision"
    FROM artifact
    WHERE id = ${id}::uuid
      AND deletion_claim IS NOT NULL
  `;
  return rows[0] ?? null;
}

// The caller's active organization and eligibility, before any delete work.
// An owner of that organization, or the row's creator in it, may continue.
// Anyone else is the same as a missing row.
export async function callerMayDeleteArtifact(db: ClaimDb, id: string, caller: DeletionCaller): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id::text AS id
    FROM artifact
    WHERE id = ${id}::uuid
      ${finishCallerSql(caller)}
  `;
  return rows.length === 1;
}

// The same predicate as the row delete, so an unauthorized caller does not
// remove the stored object. The delete statement repeats it.
export async function callerMayFinishDeletion(
  db: ClaimDb,
  id: string,
  token: string,
  caller: DeletionCaller,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id::text AS id
    FROM artifact
    WHERE id = ${id}::uuid
      AND deletion_claim = ${token}
      ${finishCallerSql(caller)}
  `;
  return rows.length === 1;
}

// A transfer that finds a claimed row keeps the token, makes the row private,
// clears the share, and records this removal.
export async function attachArtifactDeletionAudit(
  db: ClaimDb,
  ids: readonly string[],
  auditId: string,
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
  await db.$executeRaw`
    UPDATE artifact
    SET ${privateUnsharedSql}
        updated_at = CURRENT_TIMESTAMP
    WHERE id IN (${idList})
      AND deletion_claim IS NOT NULL
  `;
  await linkDeletionAudits(db, ids, auditId);
}

// Claims every chosen id for a delete-mode removal. An existing claim stays.
// Shares are cleared and the row becomes private for the acting owner in the
// same update. This removal is linked even when an earlier one already was.
export async function claimArtifactsForRemoval(
  db: ClaimDb,
  input: {
    ids: readonly string[];
    token: string;
    fromUserId: string;
    toUserId: string;
    organizationId: string;
    auditId: string;
  },
): Promise<number> {
  if (input.ids.length === 0) {
    return 0;
  }
  const idList = Prisma.join(input.ids.map((id) => Prisma.sql`${id}::uuid`));
  const updated = await db.$executeRaw`
    UPDATE artifact
    SET deletion_claim = COALESCE(deletion_claim, ${input.token}),
        deletion_claimed_at = CASE
          WHEN deletion_claim IS NULL THEN CURRENT_TIMESTAMP
          ELSE deletion_claimed_at
        END,
        ${privateUnsharedSql}
        creator_user_id = ${input.toUserId},
        updated_at = CURRENT_TIMESTAMP
    WHERE id IN (${idList})
      AND creator_user_id = ${input.fromUserId}
      AND organization_id = ${input.organizationId}
  `;
  await linkDeletionAudits(db, input.ids, input.auditId);
  return Number(updated);
}

export async function finishArtifactDeletion(
  db: ClaimDb,
  input: {
    id: string;
    token: string;
    contentRevision: number;
    objectKey: string;
    caller: DeletionCaller | null;
    alsoAuditId?: string;
  },
): Promise<boolean> {
  // Lock the artifact before reading its audit links. A removal that commits a
  // link while this waits is visible to the next statement. Reading first, then
  // deleting, lets that link be cascaded away before its audit is updated.
  const locked = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id::text AS id
    FROM artifact
    WHERE id = ${input.id}::uuid
    FOR UPDATE
  `;
  if (locked.length !== 1) {
    return false;
  }
  const linked = await db.$queryRaw<Array<{ auditId: string }>>`
    SELECT audit_id::text AS "auditId"
    FROM artifact_deletion_audit
    WHERE artifact_id = ${input.id}::uuid
  `;
  const auditIds = new Set(linked.map((row) => row.auditId));
  if (input.alsoAuditId) {
    auditIds.add(input.alsoAuditId);
  }
  const deleted = await db.$queryRaw<Array<{ id: string }>>`
    DELETE FROM artifact
    WHERE id = ${input.id}::uuid
      AND deletion_claim = ${input.token}
      AND content_revision = ${input.contentRevision}
      AND object_key = ${input.objectKey}
      ${finishCallerSql(input.caller)}
    RETURNING id::text AS id
  `;
  if (deleted.length !== 1) {
    return false;
  }
  for (const auditId of auditIds) {
    await noteArtifactDeleted(db, auditId, input.id);
  }
  return true;
}

export async function noteArtifactDeleted(db: ClaimDb, auditId: string, artifactId: string): Promise<void> {
  await db.$executeRaw`
    UPDATE member_removal_audit
    SET deleted_artifact_ids = deleted_artifact_ids || ARRAY[${artifactId}]::text[]
    WHERE id = ${auditId}::uuid
      AND NOT (${artifactId} = ANY(deleted_artifact_ids))
  `;
}

async function linkDeletionAudits(db: ClaimDb, ids: readonly string[], auditId: string): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
  await db.$executeRaw`
    INSERT INTO artifact_deletion_audit (artifact_id, audit_id)
    SELECT id, ${auditId}::uuid
    FROM artifact
    WHERE id IN (${idList})
      AND deletion_claim IS NOT NULL
    ON CONFLICT DO NOTHING
  `;
}

function finishCallerSql(caller: DeletionCaller | null): Prisma.Sql {
  if (!caller) {
    return Prisma.empty;
  }
  return Prisma.sql`
    AND organization_id = ${caller.organizationId}
    AND (
      (
        creator_user_id = ${caller.userId}
        AND EXISTS (
          SELECT 1 FROM member
          WHERE "userId" = ${caller.userId}
            AND "organizationId" = artifact.organization_id
        )
      )
      OR EXISTS (
        SELECT 1 FROM member
        WHERE "userId" = ${caller.userId}
          AND "organizationId" = artifact.organization_id
          AND role = 'owner'
      )
    )
  `;
}

// A purge claims every artifact row in the organization in one statement, so
// the object delete for each row can never race a move. An existing claim
// stays, and rows already claimed are included in the returned ids. The row
// becomes private and its share data is cleared in the same update, so a
// claimed row cannot be moved or replaced while the object delete is in flight.
// The rows are locked in id::text order, the same order member removal uses
// (its ORDER BY id sorts the text alias), so the two cannot deadlock.
export async function claimOrganizationArtifactsForPurge(
  db: ClaimDb,
  input: { organizationId: string; token: string },
): Promise<string[]> {
  await lockOrganizationPurge(db);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    WITH locked AS (
      SELECT id FROM artifact
      WHERE organization_id = ${input.organizationId}
      ORDER BY id::text
      FOR UPDATE
    )
    UPDATE artifact AS a
    SET deletion_claim = COALESCE(a.deletion_claim, ${input.token}),
        deletion_claimed_at = CASE
          WHEN a.deletion_claim IS NULL THEN CURRENT_TIMESTAMP
          ELSE a.deletion_claimed_at
        END,
        ${privateUnsharedSql}
        updated_at = CURRENT_TIMESTAMP
    FROM locked
    WHERE a.id = locked.id
    RETURNING a.id::text AS id
  `;
  return rows.map((row) => row.id);
}
