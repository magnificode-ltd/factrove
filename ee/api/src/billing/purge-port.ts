import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";

import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { ArtifactsService } from "@factrove/api/dist/services/artifacts.service.js";
import { claimOrganizationArtifactsForPurge } from "@factrove/api/dist/database/repositories/deletion-claim.js";
import { lockOrganizationPurge, purgeOrganizationContent } from "@factrove/api/dist/organizations/purge.js";

// The one place ee deletes organization content; it reuses core's owner-delete
// order (stored object first, then the row), so a storage error keeps the row and the next run retries.

const newToken = (): string =>
  (globalThis as { crypto: { randomUUID(): string } }).crypto.randomUUID();

export const ORG_PURGE = Symbol("BILLING_ORG_PURGE");

export type PurgeResult = { deleted: number; kept: number };

// Called inside the organization lock, right before the content is claimed, with fresh rows.
// Returns false when the organization must no longer be purged.
export type Recheck = (db: Prisma.TransactionClient) => Promise<boolean>;

export interface OrgPurge {
  countArtifacts(organizationId: string): Promise<number>;
  // Returns null when the recheck said no and nothing was claimed.
  // shouldStop is asked before each artifact deletion; once true the rest stay claimed for the next run.
  purge(
    organizationId: string,
    recheck: Recheck,
    shouldStop: () => boolean,
    deadlineExceeded?: () => boolean,
  ): Promise<PurgeResult | null>;
}

class ClaimRolledBack extends Error {}

export const ORG_LOCK_NAMESPACE = 4_217_100;

// Every writer that can restore access to an organization (a subscription change) must take this lock in
// its transaction before it writes, so a purge claim and a restore never interleave.
export async function lockOrganization(tx: Pick<Prisma.TransactionClient, "$executeRaw">, organizationId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORG_LOCK_NAMESPACE}::int, hashtext(${organizationId}::text))`;
}

@Injectable()
export class CoreOrgPurge implements OrgPurge {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ArtifactsService) private readonly service: ArtifactsService,
  ) {}

  countArtifacts(organizationId: string): Promise<number> {
    return this.prisma.artifact.count({ where: { organizationId } });
  }

  async purge(
    organizationId: string,
    recheck: Recheck,
    shouldStop: () => boolean,
    deadlineExceeded: () => boolean = () => false,
  ): Promise<PurgeResult | null> {
    let skipped = false;
    try {
      const result = await purgeOrganizationContent(
        {
          claimOrganizationArtifacts: (id) =>
            this.prisma.$transaction(
              async (tx) => {
                // Hold the lifecycle lock until commit, across every recheck, so another lifecycle
                // run cannot proceed with this purge while it is deciding whether to commit.
                await lockOrganizationPurge(tx);
                // Checkout and subscription writes take this organization lock before changing
                // access, so once both locks are held they cannot commit until this purge ends.
                await lockOrganization(tx, id);
                if (!(await recheck(tx))) {
                  skipped = true;
                  return [];
                }
                // The claim runs in this transaction, so it holds the purge and organization locks
                // until the claim is committed.
                const claimed = await claimOrganizationArtifactsForPurge(tx, { organizationId: id, token: newToken() });
                // Projects are deleted in the same locked transaction so a rejected recheck cannot
                // remove them or clear artifact links, and their foreign key is gone atomically.
                await tx.project.deleteMany({ where: { organizationId: id } });
                // The claim and project delete may have waited on row locks. Check again before
                // the commit makes either final; losing eligibility rolls both back.
                if (!(await recheck(tx))) {
                  throw new ClaimRolledBack();
                }
                // Eligibility queries can outlive the run deadline. Check it last, before commit.
                if (deadlineExceeded()) {
                  throw new ClaimRolledBack();
                }
                return claimed;
              },
              { maxWait: 10_000, timeout: 60_000 },
            ),
          completeDeletion: async (id) => (shouldStop() ? "failed" : this.service.completeDeletion(id, undefined, null)),
        },
        organizationId,
      );
      return skipped ? null : { deleted: result.deletedArtifactIds.length, kept: result.keptArtifactIds.length };
    } catch (error) {
      if (error instanceof ClaimRolledBack) {
        return null;
      }
      throw error;
    }
  }
}
