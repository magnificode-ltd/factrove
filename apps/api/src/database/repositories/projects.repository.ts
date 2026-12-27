import { Inject, Injectable } from "@nestjs/common";
import { projectRepositoryPairIsValid } from "@factrove/contracts";
import { Prisma, type Project } from "@prisma/client";
import { createdByMemberIdFrom } from "../../auth/api-key-scope.js";
import type {
  CreateProjectInput,
  ProjectMembership,
  ProjectRecord,
  UpdateProjectInput,
} from "../types/project-record.js";
import { PrismaService } from "../prisma.service.js";

export class ProjectMembershipError extends Error {
  override readonly name = "ProjectMembershipError";
}

export class ProjectConflictError extends Error {
  override readonly name = "ProjectConflictError";
}

export class ProjectPairError extends Error {
  override readonly name = "ProjectPairError";
}

function toProjectRecord(row: Project): ProjectRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    createdByUserId: row.createdByUserId,
    name: row.name,
    repositoryProviderDomain: row.repositoryProviderDomain,
    repositoryId: row.repositoryId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function lockActorMembership(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  membership: ProjectMembership | undefined,
): Promise<void> {
  if (!membership) {
    return;
  }
  await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE`;
  const organization = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE
  `;
  if (organization.length !== 1) {
    throw new ProjectMembershipError();
  }
  const matched = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM member
    WHERE id = ${membership.memberId}
      AND "userId" = ${userId}
      AND "organizationId" = ${organizationId}
    FOR SHARE
  `;
  if (matched.length !== 1) {
    throw new ProjectMembershipError();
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
      throw new ProjectMembershipError();
    }
  }
}

function projectConflict(error: unknown): ProjectConflictError | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return new ProjectConflictError();
  }
  return undefined;
}

@Injectable()
export class ProjectsRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async create(input: CreateProjectInput): Promise<ProjectRecord> {
    if (!projectRepositoryPairIsValid(input.repositoryProviderDomain, input.repositoryId)) {
      throw new ProjectPairError();
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockActorMembership(tx, input.organizationId, input.createdByUserId, input.membership);
        const row = await tx.project.create({
          data: {
            id: input.id,
            organizationId: input.organizationId,
            createdByUserId: input.createdByUserId,
            name: input.name,
            repositoryProviderDomain: input.repositoryProviderDomain,
            repositoryId: input.repositoryId,
          },
        });
        return toProjectRecord(row);
      });
    } catch (error) {
      const conflict = projectConflict(error);
      if (conflict) {
        throw conflict;
      }
      throw error;
    }
  }

  async list(organizationId: string): Promise<ProjectRecord[]> {
    const rows = await this.prisma.project.findMany({
      where: { organizationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map(toProjectRecord);
  }

  async findById(id: string, organizationId: string): Promise<ProjectRecord | null> {
    const row = await this.prisma.project.findFirst({
      where: { id, organizationId },
    });
    return row ? toProjectRecord(row) : null;
  }

  async update(input: UpdateProjectInput): Promise<ProjectRecord | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockActorMembership(tx, input.organizationId, input.createdByUserId, input.membership);
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id::text AS id
          FROM project
          WHERE id = ${input.id}::uuid
            AND organization_id = ${input.organizationId}
          FOR UPDATE
        `;
        if (locked.length !== 1) {
          return null;
        }
        const row = await tx.project.findUnique({ where: { id: input.id } });
        if (
          !row
          || row.organizationId !== input.organizationId
          || row.createdByUserId !== input.createdByUserId
        ) {
          return null;
        }
        const name = input.name ?? row.name;
        const repositoryProviderDomain = input.repositoryProviderDomain === undefined
          ? row.repositoryProviderDomain
          : input.repositoryProviderDomain;
        const repositoryId = input.repositoryId === undefined ? row.repositoryId : input.repositoryId;
        if (!projectRepositoryPairIsValid(repositoryProviderDomain, repositoryId)) {
          throw new ProjectPairError();
        }
        const saved = await tx.project.update({
          where: { id: input.id },
          data: {
            name,
            repositoryProviderDomain,
            repositoryId,
          },
        });
        return toProjectRecord(saved);
      });
    } catch (error) {
      const conflict = projectConflict(error);
      if (conflict) {
        throw conflict;
      }
      throw error;
    }
  }

  async delete(input: {
    id: string;
    organizationId: string;
    createdByUserId: string;
    membership?: ProjectMembership;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockActorMembership(tx, input.organizationId, input.createdByUserId, input.membership);
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id::text AS id
        FROM project
        WHERE id = ${input.id}::uuid
          AND organization_id = ${input.organizationId}
        FOR UPDATE
      `;
      if (locked.length !== 1) {
        return false;
      }
      const row = await tx.project.findUnique({ where: { id: input.id } });
      if (
        !row
        || row.organizationId !== input.organizationId
        || row.createdByUserId !== input.createdByUserId
      ) {
        return false;
      }
      const deleted = await tx.project.deleteMany({
        where: {
          id: input.id,
          organizationId: input.organizationId,
          createdByUserId: input.createdByUserId,
        },
      });
      return deleted.count === 1;
    });
  }

  async deleteByOrganization(organizationId: string): Promise<number> {
    const deleted = await this.prisma.project.deleteMany({ where: { organizationId } });
    return deleted.count;
  }
}
