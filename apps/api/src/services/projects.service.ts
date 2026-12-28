import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  CREATE_PROJECT_REQUEST_MESSAGE,
  PROJECT_CONFLICT_MESSAGE,
  PROJECT_NAME_MESSAGE,
  PROJECT_NOT_FOUND_MESSAGE,
  PROJECT_REPOSITORY_ID_MESSAGE,
  PROJECT_REPOSITORY_PAIR_MESSAGE,
  PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE,
  UPDATE_PROJECT_REQUEST_MESSAGE,
  createProjectRequestSchema,
  projectDtoSchema,
  updateProjectRequestSchema,
  type CreateProjectRequest,
  type ProjectDto,
  type UpdateProjectRequest,
} from "@factrove/contracts";
import { ActorService, type ActorWithOrganization, type HeaderSource } from "../auth/actor.service.js";
import {
  ProjectConflictError,
  ProjectMembershipError,
  ProjectPairError,
  ProjectsRepository,
  type ProjectRecord,
} from "../database/index.js";
import { ApiErrorException } from "./api-error.js";

const MEMBERSHIP_MESSAGE = "You are no longer a member of this organization.";

@Injectable()
export class ProjectsService {
  constructor(
    @Inject(ProjectsRepository) private readonly projects: ProjectsRepository,
    @Inject(ActorService) private readonly actors: ActorService,
  ) {}

  async create(request: HeaderSource, body: unknown): Promise<ProjectDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const input = readCreateProjectBody(body);
    await this.requireMembership(actor);
    try {
      const record = await this.projects.create({
        id: randomUUID(),
        organizationId: actor.organization.id,
        createdByUserId: actor.user.id,
        name: input.name,
        repositoryProviderDomain: input.repositoryProviderDomain,
        repositoryId: input.repositoryId,
        membership: membershipOf(actor),
      });
      return this.toDto(record);
    } catch (error) {
      throw this.translateWriteError(error);
    }
  }

  async list(request: HeaderSource): Promise<ProjectDto[]> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const records = await this.projects.list(actor.organization.id);
    return records.map((record) => this.toDto(record));
  }

  async get(request: HeaderSource, id: string): Promise<ProjectDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const record = await this.projects.findById(id, actor.organization.id);
    if (!record) {
      throw projectNotFound();
    }
    return this.toDto(record);
  }

  async update(request: HeaderSource, id: string, body: unknown): Promise<ProjectDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    await this.requireCreator(actor, id);
    const input = readUpdateProjectBody(body);
    await this.requireMembership(actor);
    try {
      const record = await this.projects.update({
        id,
        organizationId: actor.organization.id,
        createdByUserId: actor.user.id,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.repositoryProviderDomain === undefined ? {} : {
          repositoryProviderDomain: input.repositoryProviderDomain,
        }),
        ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
        membership: membershipOf(actor),
      });
      if (!record) {
        throw projectNotFound();
      }
      return this.toDto(record);
    } catch (error) {
      throw this.translateWriteError(error);
    }
  }

  async delete(request: HeaderSource, id: string): Promise<void> {
    const actor = await this.actors.requireCurrentOrganization(request);
    await this.requireCreator(actor, id);
    await this.requireMembership(actor);
    let deleted: boolean;
    try {
      deleted = await this.projects.delete({
        id,
        organizationId: actor.organization.id,
        createdByUserId: actor.user.id,
        membership: membershipOf(actor),
      });
    } catch (error) {
      throw this.translateWriteError(error);
    }
    if (!deleted) {
      throw projectNotFound();
    }
  }

  private async requireCreator(actor: ActorWithOrganization, id: string): Promise<void> {
    const record = await this.projects.findById(id, actor.organization.id);
    if (!record || record.createdByUserId !== actor.user.id) {
      throw projectNotFound();
    }
  }

  private async requireMembership(actor: ActorWithOrganization): Promise<void> {
    if (!actor.membershipId) {
      throw new ApiErrorException(403, "FORBIDDEN", MEMBERSHIP_MESSAGE);
    }
  }

  private translateWriteError(error: unknown): unknown {
    if (error instanceof ApiErrorException) {
      return error;
    }
    if (error instanceof ProjectConflictError) {
      return new ApiErrorException(409, "PROJECT_CONFLICT", PROJECT_CONFLICT_MESSAGE);
    }
    if (error instanceof ProjectPairError) {
      return new ApiErrorException(400, "INVALID_REQUEST", PROJECT_REPOSITORY_PAIR_MESSAGE);
    }
    if (error instanceof ProjectMembershipError) {
      return new ApiErrorException(403, "FORBIDDEN", MEMBERSHIP_MESSAGE);
    }
    return error;
  }

  private toDto(record: ProjectRecord): ProjectDto {
    return projectDtoSchema.parse({
      id: record.id,
      organizationId: record.organizationId,
      createdByUserId: record.createdByUserId,
      name: record.name,
      repositoryProviderDomain: record.repositoryProviderDomain,
      repositoryId: record.repositoryId,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    });
  }
}

function membershipOf(actor: ActorWithOrganization): { memberId: string; sessionId: string | null; apiKeyId: string | null } {
  return { memberId: actor.membershipId!, sessionId: actor.sessionId, apiKeyId: actor.apiKey?.id ?? null };
}

function readCreateProjectBody(body: unknown): CreateProjectRequest {
  const parsed = createProjectRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", projectBodyMessage(parsed.error.issues[0]?.message, CREATE_PROJECT_REQUEST_MESSAGE));
  }
  return parsed.data;
}

function readUpdateProjectBody(body: unknown): UpdateProjectRequest {
  const parsed = updateProjectRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", projectBodyMessage(parsed.error.issues[0]?.message, UPDATE_PROJECT_REQUEST_MESSAGE));
  }
  return parsed.data;
}

function projectBodyMessage(message: string | undefined, fallback: string): string {
  const known = new Set([
    PROJECT_NAME_MESSAGE,
    PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE,
    PROJECT_REPOSITORY_ID_MESSAGE,
    PROJECT_REPOSITORY_PAIR_MESSAGE,
    CREATE_PROJECT_REQUEST_MESSAGE,
    UPDATE_PROJECT_REQUEST_MESSAGE,
  ]);
  return message !== undefined && known.has(message) ? message : fallback;
}

function projectNotFound(): ApiErrorException {
  return new ApiErrorException(404, "PROJECT_NOT_FOUND", PROJECT_NOT_FOUND_MESSAGE);
}
