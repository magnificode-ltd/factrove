import { Inject, Injectable } from "@nestjs/common";

import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { ArtifactsRepository } from "@factrove/api/dist/database/repositories/artifacts.repository.js";
import { ArtifactsService } from "@factrove/api/dist/services/artifacts.service.js";
import { purgeOrganizationContent } from "@factrove/api/dist/organizations/purge.js";

// The one place ee deletes organization content; it reuses core's owner-delete
// order (stored object first, then the row), so a storage error keeps the row and the next run retries.

const newToken = (): string =>
  (globalThis as { crypto: { randomUUID(): string } }).crypto.randomUUID();

export const ORG_PURGE = Symbol("BILLING_ORG_PURGE");

export type PurgeResult = { deleted: number; kept: number };

export interface OrgPurge {
  countArtifacts(organizationId: string): Promise<number>;
  purge(organizationId: string): Promise<PurgeResult>;
}

@Injectable()
export class CoreOrgPurge implements OrgPurge {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ArtifactsRepository) private readonly artifacts: ArtifactsRepository,
    @Inject(ArtifactsService) private readonly service: ArtifactsService,
  ) {}

  countArtifacts(organizationId: string): Promise<number> {
    return this.prisma.artifact.count({ where: { organizationId } });
  }

  async purge(organizationId: string): Promise<PurgeResult> {
    const result = await purgeOrganizationContent(
      {
        claimOrganizationArtifacts: (id) =>
          this.artifacts.claimOrganizationForPurge(id, newToken()),
        completeDeletion: (id) => this.service.completeDeletion(id, undefined, null),
      },
      organizationId,
    );
    return { deleted: result.deletedArtifactIds.length, kept: result.keptArtifactIds.length };
  }
}
