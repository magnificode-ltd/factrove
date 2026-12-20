import type { IncomingHttpHeaders } from "node:http";
import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from "@nestjs/common";
import {
  artifactDtoSchema,
  artifactViewSchema,
  type FolderEnvelope,
  type FolderListEnvelope,
} from "@factrove/contracts";
import { ApiErrorException } from "../services/api-error.js";
import { FoldersService } from "../services/folders.service.js";
import { jsonBody } from "./json-body.js";

type HeaderRequest = {
  headers: IncomingHttpHeaders;
};

type JsonRequest = HeaderRequest & {
  body?: unknown;
};

@Controller("folders")
export class FoldersController {
  constructor(@Inject(FoldersService) private readonly folders: FoldersService) {}

  @Post()
  @HttpCode(201)
  async create(@Req() request: JsonRequest): Promise<FolderEnvelope> {
    const folder = await this.folders.create(request, () => jsonBody(request));
    return { folder };
  }

  @Get()
  async list(@Req() request: HeaderRequest, @Query("view") view: unknown): Promise<FolderListEnvelope> {
    const items = await this.folders.list(request, parseView(view));
    return { items };
  }

  @Patch(":id/name")
  async rename(@Req() request: JsonRequest, @Param("id") id: string): Promise<FolderEnvelope> {
    const folder = await this.folders.rename(request, parseFolderId(id), () => jsonBody(request));
    return { folder };
  }

  @Patch(":id/parent")
  async move(@Req() request: JsonRequest, @Param("id") id: string): Promise<FolderEnvelope> {
    const folder = await this.folders.move(request, parseFolderId(id), () => jsonBody(request));
    return { folder };
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() request: HeaderRequest, @Param("id") id: string): Promise<void> {
    await this.folders.delete(request, parseFolderId(id));
  }
}

function parseView(value: unknown): "mine" | "org" {
  if (value === undefined) {
    return "mine";
  }
  const parsed = artifactViewSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "view must be mine or org.");
  }
  return parsed.data;
}

function parseFolderId(value: string): string {
  const parsed = artifactDtoSchema.shape.id.safeParse(value);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "Folder id must be a UUID.");
  }
  return parsed.data;
}
