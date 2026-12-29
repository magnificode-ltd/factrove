import { Inject, Injectable } from "@nestjs/common";
import { projectRepositoryPairIsValid } from "@factrove/contracts";
import { Prisma, type Project } from "@prisma/client";
import type {
  CreateProjectInput,
  ProjectMembership,
  ProjectRecord,
  UpdateProjectInput,
} from "../types/project-record.js";
import { PrismaService } from "../prisma.service.js";
import { lockActorCredential, lockActorMembershipPrefix } from "./actor-membership.js";
import { lockOrganizationPurge } from "../../organizations/purge.js";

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
        await lockActorMembershipPrefix(tx, {
          organizationId: input.organizationId,
          userId: input.createdByUserId,
          membership: input.membership,
        }, ProjectMembershipError);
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
        await lockActorCredential(tx, {
          organizationId: input.organizationId,
          userId: input.createdByUserId,
          membership: input.membership,
        }, ProjectMembershipError);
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
        await lockActorMembershipPrefix(tx, {
          organizationId: input.organizationId,
          userId: input.createdByUserId,
          membership: input.membership,
        }, ProjectMembershipError);
        const row = await tx.project.findFirst({
          where: {
            id: input.id,
            organizationId: input.organizationId,
            createdByUserId: input.createdByUserId,
          },
        });
        if (!row) {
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
        const rows = await tx.project.updateManyAndReturn({
          where: {
            id: input.id,
            organizationId: input.organizationId,
            createdByUserId: input.createdByUserId,
          },
          data: {
            name,
            repositoryProviderDomain,
            repositoryId,
            updatedAt: new Date(),
          },
        });
        await lockActorCredential(tx, {
          organizationId: input.organizationId,
          userId: input.createdByUserId,
          membership: input.membership,
        }, ProjectMembershipError);
        const updated = rows[0];
        return updated ? toProjectRecord(updated) : null;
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
      await lockActorMembershipPrefix(tx, {
        organizationId: input.organizationId,
        userId: input.createdByUserId,
        membership: input.membership,
      }, ProjectMembershipError);
      const deleted = await tx.project.deleteMany({
        where: {
          id: input.id,
          organizationId: input.organizationId,
          createdByUserId: input.createdByUserId,
        },
      });
      await lockActorCredential(tx, {
        organizationId: input.organizationId,
        userId: input.createdByUserId,
        membership: input.membership,
      }, ProjectMembershipError);
      return deleted.count === 1;
    });
  }

  async deleteByOrganization(organizationId: string): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await lockOrganizationPurge(tx);
      const deleted = await tx.project.deleteMany({ where: { organizationId } });
      return deleted.count;
    });
  }
}
