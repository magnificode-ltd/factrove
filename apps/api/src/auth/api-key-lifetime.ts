import type { PrismaClient } from "@prisma/client";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { apiKeyLifetimeOverLimit } from "./api-key-scope.js";

type AdapterFactory = ReturnType<typeof prismaAdapter>;
type Adapter = ReturnType<AdapterFactory>;

type ApiKeyData = {
  referenceId: string;
  createdAt: Date;
  expiresAt: Date | null;
};

/**
 * The Prisma adapter, with the organization's key lifetime limit enforced in
 * the same transaction as the API key insert.
 *
 * The insert's foreign key takes only KEY SHARE on the organization row, which
 * does not conflict with an UPDATE of a non-key column, so a check before the
 * insert could miss a limit that commits in between. This takes FOR SHARE on
 * that row and holds it until the insert commits. Saving a limit takes FOR
 * UPDATE, so one of the two waits: either the insert reads the new limit, or
 * the save sees the inserted key and shortens it.
 */
export function apiKeyLifetimeAdapter(prisma: PrismaClient, lifetimeDefaulted: () => boolean): AdapterFactory {
  const config = { provider: "postgresql" } as const;
  const factory = prismaAdapter(prisma, config);
  return (options) => {
    const adapter = factory(options);
    const create: Adapter["create"] = async (input) => {
      if (input.model !== "apikey") {
        return adapter.create(input);
      }
      return prisma.$transaction(async (tx) => {
        const data = input.data as unknown as ApiKeyData;
        const expiresAt = await expiryWithinLimit(tx, data, lifetimeDefaulted());
        return prismaAdapter(tx, config)(options).create({ ...input, data: { ...input.data, expiresAt } });
      });
    };
    return { ...adapter, create };
  };
}

// The stored expiry. The create response is built from the stored row.
async function expiryWithinLimit(
  tx: Pick<PrismaClient, "$queryRaw">,
  data: ApiKeyData,
  lifetimeDefaulted: boolean,
): Promise<Date | null> {
  const rows = await tx.$queryRaw<Array<{ maxExpiresIn: number | null; now: Date }>>`
    SELECT "apiKeyMaxExpiresIn" AS "maxExpiresIn",
           date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AS now
    FROM organization
    WHERE id = ${data.referenceId}
    FOR SHARE
  `;
  const limit = rows[0];
  if (!limit || limit.maxExpiresIn === null) {
    return data.expiresAt;
  }
  const maxExpiresIn = limit.maxExpiresIn;
  // The plugin reads its clock twice, so the difference is rounded to seconds.
  const requested = data.expiresAt === null
    ? null
    : Math.round((data.expiresAt.getTime() - data.createdAt.getTime()) / 1000);
  // A default chosen before a shorter limit committed follows the new limit.
  if (!lifetimeDefaulted && (requested === null || requested > maxExpiresIn)) {
    throw apiKeyLifetimeOverLimit(maxExpiresIn);
  }
  // Never past the limit on the database clock, which shortening also uses.
  const latest = limit.now.getTime() + maxExpiresIn * 1000;
  return new Date(Math.min(data.expiresAt?.getTime() ?? latest, latest));
}
