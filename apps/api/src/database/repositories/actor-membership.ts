import { Prisma } from "@prisma/client";

export type ActorMembership = {
  memberId: string;
  sessionId: string | null;
  apiKeyId: string | null;
};

export type ActorMembershipInput = {
  organizationId: string;
  userId: string;
  membership?: ActorMembership;
};

export function apiKeyMetadataMemberIdSql(): Prisma.Sql {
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

// One predicate for every project write: the authenticated membership id must
// still exist for the creator in this organization, and exactly one credential
// must still be live and scoped to the same organization.
export function actorAuthorizationSql(input: {
  creatorUserId: string;
  organizationId: string;
  membershipId: string;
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
  if ((input.sessionId === null && input.apiKeyId === null)
    || (input.sessionId !== null && input.apiKeyId !== null)) {
    return Prisma.sql`${exactMembership} AND FALSE`;
  }
  const credential = input.sessionId !== null
    ? Prisma.sql`
      EXISTS (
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
    `
    : Prisma.sql`
      EXISTS (
        SELECT 1
        FROM apikey
        WHERE apikey.id = ${input.apiKeyId}
          AND apikey."referenceId" = ${input.organizationId}
          AND apikey.enabled IS NOT FALSE
          AND apikey."key" NOT LIKE 'invalidated:%'
          AND ${apiKeyMetadataMemberIdSql()} = ${input.membershipId}
          AND (
            apikey."expiresAt" IS NULL
            OR apikey."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          )
      )
    `;
  return Prisma.sql`${exactMembership} AND ${credential}`;
}

// Lock order: the user, then the organization, then that membership, then any
// blocking artifact or project work, then the one credential (session or API
// key). Member removal locks users, organizations, memberships, artifacts,
// projects, then invalidates API keys. Session revocation locks only the session
// row. Locking the credential after blocking work avoids cycles with those
// transactions while still checking wall-clock expiry before commit.
export async function lockActorMembershipPrefix(
  tx: Prisma.TransactionClient,
  input: ActorMembershipInput,
  MembershipError: new () => Error,
): Promise<void> {
  const membership = input.membership;
  if (!membership) {
    return;
  }
  if ((membership.sessionId === null && membership.apiKeyId === null)
    || (membership.sessionId !== null && membership.apiKeyId !== null)) {
    throw new MembershipError();
  }
  const users = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "user" WHERE id = ${input.userId} FOR UPDATE
  `;
  if (users.length !== 1) {
    throw new MembershipError();
  }
  const organization = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM organization WHERE id = ${input.organizationId} FOR UPDATE
  `;
  if (organization.length !== 1) {
    throw new MembershipError();
  }
  const matched = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM member
    WHERE id = ${membership.memberId}
      AND "userId" = ${input.userId}
      AND "organizationId" = ${input.organizationId}
    FOR SHARE
  `;
  if (matched.length !== 1) {
    throw new MembershipError();
  }
}

export async function lockActorCredential(
  tx: Prisma.TransactionClient,
  input: ActorMembershipInput,
  MembershipError: new () => Error,
): Promise<void> {
  const membership = input.membership;
  if (!membership) {
    return;
  }
  if ((membership.sessionId === null && membership.apiKeyId === null)
    || (membership.sessionId !== null && membership.apiKeyId !== null)) {
    throw new MembershipError();
  }
  if (membership.sessionId !== null) {
    const sessions = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "session"
      WHERE id = ${membership.sessionId}
      FOR UPDATE
    `;
    if (sessions.length !== 1) {
      throw new MembershipError();
    }
  } else {
    const keys = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM apikey
      WHERE id = ${membership.apiKeyId}
      FOR UPDATE
    `;
    if (keys.length !== 1) {
      throw new MembershipError();
    }
  }
  await assertActorMembershipFresh(tx, input, MembershipError);
}

export async function assertActorMembershipFresh(
  tx: Prisma.TransactionClient,
  input: ActorMembershipInput,
  MembershipError: new () => Error,
): Promise<void> {
  const membership = input.membership;
  if (!membership) {
    return;
  }
  const rows = await tx.$queryRaw<Array<{ authorized: boolean }>>`
    SELECT (${actorAuthorizationSql({
      creatorUserId: input.userId,
      organizationId: input.organizationId,
      membershipId: membership.memberId,
      sessionId: membership.sessionId,
      apiKeyId: membership.apiKeyId,
    })}) AS authorized
  `;
  if (rows.length !== 1 || rows[0]?.authorized !== true) {
    throw new MembershipError();
  }
}
