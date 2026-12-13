import { Prisma } from "@prisma/client";

// A deletion claim is durable until storage has a known outcome.
//
// claim sets the claim only when the row has none. The audit id is written in
// that same update. Nothing else replaces or clears another delete's token.
// Transfer, rename, replace, and share skip a claimed row.
//
// resume is a later DELETE of a row that already has a claim. It reads that
// claim and deletes the same object key again. It does not mint a new token.
//
// finish deletes the row while that token, revision, and object key still
// match, and appends the audit id stored on the claim.
//
// release clears the token only when storage has confirmed the object still
// exists and the delete definitively failed. An ambiguous storage result
// leaves the claim in place so a later DELETE can resume it.
//
// Member removal uses the same helpers. A transfer does not move a claimed
// row; it attaches its audit id and then resumes the deletion.

export type DeletionClaim = {
  token: string;
  objectKey: string;
  contentRevision: number;
  auditId: string | null;
};

type ClaimDb = Prisma.TransactionClient | {
  $queryRaw: Prisma.TransactionClient["$queryRaw"];
  $executeRaw: Prisma.TransactionClient["$executeRaw"];
};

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
  const auditSql = input.auditId
    ? Prisma.sql`${input.auditId}::uuid`
    : Prisma.sql`NULL`;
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
        deletion_audit_id = ${auditSql},
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ${input.id}::uuid
      AND deletion_claim IS NULL
      AND creator_user_id = ${input.creatorUserId}
      AND organization_id = ${input.organizationId}
      AND content_revision = ${input.contentRevision}
      AND object_key = ${input.objectKey}
      ${memberSql}
  `;
  return Number(updated) === 1;
}

export async function readArtifactDeletionClaim(db: ClaimDb, id: string): Promise<DeletionClaim | null> {
  const rows = await db.$queryRaw<Array<{
    token: string;
    objectKey: string;
    contentRevision: number;
    auditId: string | null;
  }>>`
    SELECT
      deletion_claim AS token,
      object_key AS "objectKey",
      content_revision AS "contentRevision",
      deletion_audit_id::text AS "auditId"
    FROM artifact
    WHERE id = ${id}::uuid
      AND deletion_claim IS NOT NULL
  `;
  return rows[0] ?? null;
}

// Records which removal a claimed row belongs to, without changing the token.
export async function attachArtifactDeletionAudit(db: ClaimDb, ids: readonly string[], auditId: string): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
  await db.$executeRaw`
    UPDATE artifact
    SET deletion_audit_id = COALESCE(deletion_audit_id, ${auditId}::uuid),
        updated_at = CURRENT_TIMESTAMP
    WHERE id IN (${idList})
      AND deletion_claim IS NOT NULL
  `;
}

// Claims every unclaimed id for a delete-mode removal. Shares are cleared and
// the row becomes private for the acting owner in the same update as the claim.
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
    SET deletion_claim = ${input.token},
        deletion_claimed_at = CURRENT_TIMESTAMP,
        deletion_audit_id = ${input.auditId}::uuid,
        creator_user_id = ${input.toUserId},
        access_type = 'private',
        share_token = NULL,
        share_token_hash = NULL,
        share_password_hash = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id IN (${idList})
      AND deletion_claim IS NULL
      AND creator_user_id = ${input.fromUserId}
      AND organization_id = ${input.organizationId}
  `;
  return Number(updated);
}

export async function releaseArtifactDeletionClaim(db: ClaimDb, id: string, token: string): Promise<void> {
  await db.$executeRaw`
    UPDATE artifact
    SET deletion_claim = NULL,
        deletion_claimed_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ${id}::uuid
      AND deletion_claim = ${token}
  `;
}

export async function finishArtifactDeletion(
  db: ClaimDb,
  input: {
    id: string;
    token: string;
    contentRevision: number;
    objectKey: string;
    creatorUserId: string;
    organizationId: string;
  },
): Promise<boolean> {
  const deleted = await db.$queryRaw<Array<{ audit_id: string | null }>>`
    DELETE FROM artifact
    WHERE id = ${input.id}::uuid
      AND deletion_claim = ${input.token}
      AND content_revision = ${input.contentRevision}
      AND object_key = ${input.objectKey}
      AND creator_user_id = ${input.creatorUserId}
      AND organization_id = ${input.organizationId}
    RETURNING deletion_audit_id::text AS audit_id
  `;
  const row = deleted[0];
  if (!row?.audit_id) {
    return deleted.length === 1;
  }
  await db.$executeRaw`
    UPDATE member_removal_audit
    SET deleted_artifact_ids = deleted_artifact_ids || ARRAY[${input.id}]::text[]
    WHERE id = ${row.audit_id}::uuid
      AND NOT (${input.id} = ANY(deleted_artifact_ids))
  `;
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
