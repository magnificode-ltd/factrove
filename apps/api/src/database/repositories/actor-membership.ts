import type { Prisma } from "@prisma/client";
import { createdByMemberIdFrom } from "../../auth/api-key-scope.js";

export type ActorMembership = {
  memberId: string;
  apiKeyId: string | null;
};

// Lock order: the user, then the organization, then that membership, then the
// API key. Member removal locks the same prefix before invalidating keys, and
// a replacement membership for the same user does not match the authenticated id.
export async function lockActorMembership(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; userId: string; membership?: ActorMembership },
  MembershipError: new () => Error,
): Promise<void> {
  const membership = input.membership;
  if (!membership) {
    return;
  }
  await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${input.userId} FOR UPDATE`;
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
  if (membership.apiKeyId) {
    const keys = await tx.$queryRaw<Array<{ key_digest: string; enabled: boolean | null; metadata: string | null }>>`
      SELECT "key" AS key_digest, enabled, metadata
      FROM apikey
      WHERE id = ${membership.apiKeyId}
      FOR UPDATE
    `;
    const key = keys[0];
    if (
      !key
      || key.enabled === false
      || key.key_digest.startsWith("invalidated:")
      || createdByMemberIdFrom(key.metadata) !== membership.memberId
    ) {
      throw new MembershipError();
    }
  }
}
