import type { IncomingHttpHeaders } from "node:http";
import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req } from "@nestjs/common";
import {
  projectDtoSchema,
  projectEnvelopeSchema,
  projectListEnvelopeSchema,
  type ProjectEnvelope,
  type ProjectListEnvelope,
} from "@factrove/contracts";
import { ProjectsService } from "../services/projects.service.js";
import { ApiErrorException } from "../services/api-error.js";
import { jsonBody } from "./json-body.js";

type JsonRequest = {
  headers: IncomingHttpHeaders;
  body?: unknown;
};

@Controller("projects")
export class ProjectsController {
  constructor(@Inject(ProjectsService) private readonly projects: ProjectsService) {}

  @Post()
  @HttpCode(201)
  async create(@Req() request: JsonRequest): Promise<ProjectEnvelope> {
    const project = await this.projects.create(request, jsonBody(request));
    return projectEnvelopeSchema.parse({ project });
  }

  @Get()
  async list(@Req() request: JsonRequest): Promise<ProjectListEnvelope> {
    const items = await this.projects.list(request);
    return projectListEnvelopeSchema.parse({ items });
  }

  @Get(":id")
  async get(@Req() request: JsonRequest, @Param("id") id: string): Promise<ProjectEnvelope> {
    const project = await this.projects.get(request, parseProjectId(id));
    return projectEnvelopeSchema.parse({ project });
  }

  @Patch(":id")
  async update(@Req() request: JsonRequest, @Param("id") id: string): Promise<ProjectEnvelope> {
    const project = await this.projects.update(request, parseProjectId(id), jsonBody(request));
    return projectEnvelopeSchema.parse({ project });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() request: JsonRequest, @Param("id") id: string): Promise<void> {
    await this.projects.delete(request, parseProjectId(id));
  }
}

function parseProjectId(value: string): string {
  const parsed = projectDtoSchema.shape.id.safeParse(value);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "Project id must be a UUID.");
  }
  return parsed.data;
}
