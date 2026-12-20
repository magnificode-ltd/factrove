import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  ARTIFACT_FOLDER_MESSAGE,
  ARTIFACT_NAME_MESSAGE,
  CREATE_FOLDER_REQUEST_MESSAGE,
  FOLDER_CYCLE_MESSAGE,
  FOLDER_DEPTH_MESSAGE,
  FOLDER_LIMIT_MESSAGE,
  FOLDER_NAME_TAKEN_MESSAGE,
  FOLDER_NOT_EMPTY_MESSAGE,
  FOLDER_NOT_FOUND_MESSAGE,
  FOLDER_PARENT_MESSAGE,
  MAX_FOLDER_DEPTH,
  MAX_FOLDERS_PER_ORGANIZATION,
  MOVE_ARTIFACT_REQUEST_MESSAGE,
  MOVE_FOLDER_REQUEST_MESSAGE,
  RENAME_FOLDER_REQUEST_MESSAGE,
  createFolderRequestSchema,
  folderDtoSchema,
  moveArtifactRequestSchema,
  moveFolderRequestSchema,
  normalizeArtifactName,
  renameFolderRequestSchema,
  type AccessType,
  type ArtifactView,
  type FolderDto,
} from "@factrove/contracts";
import { Prisma } from "@prisma/client";
import { ActorService, type ActorWithOrganization, type HeaderSource } from "../auth/actor.service.js";
import {
  ArtifactsRepository,
  FoldersRepository,
  PrismaService,
  type ArtifactRecord,
  type CreateArtifactInput,
  type FolderRecord,
  type FolderTransaction,
} from "../database/index.js";
import { ApiErrorException } from "./api-error.js";

type FiledArtifact = {
  organizationId: string;
  creatorUserId: string;
  accessType: AccessType;
};

@Injectable()
export class FoldersService {
  constructor(
    @Inject(FoldersRepository) private readonly folders: FoldersRepository,
    @Inject(ArtifactsRepository) private readonly artifacts: ArtifactsRepository,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ActorService) private readonly actors: ActorService,
  ) {}

  async create(request: HeaderSource, readBody: () => unknown): Promise<FolderDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const input = readCreateFolder(readBody());
    const record = await this.write(actor.user.id, actor.organization.id, async (tx) => {
      const count = await this.folders.countByOrganization(tx, actor.organization.id);
      if (count >= MAX_FOLDERS_PER_ORGANIZATION) {
        throw folderLimit();
      }
      const destination = await this.destinationDepth(tx, actor, {
        accessType: input.accessType,
        organizationId: actor.organization.id,
        parentId: input.parentId,
        movingFolderId: null,
      });
      if (destination + 1 > MAX_FOLDER_DEPTH) {
        throw folderDepth();
      }
      return this.folders.create(tx, {
        id: randomUUID(),
        creatorUserId: actor.user.id,
        organizationId: actor.organization.id,
        accessType: input.accessType,
        parentId: input.parentId,
        name: input.name,
      });
    });
    return toFolderDto(record);
  }

  async list(request: HeaderSource, view: ArtifactView): Promise<FolderDto[]> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const records = await this.folders.list({
      view,
      userId: actor.user.id,
      organizationId: actor.organization.id,
      mineOrganizationId: actor.via === "api-key" ? actor.organization.id : undefined,
    });
    return records.map(toFolderDto);
  }

  async rename(request: HeaderSource, id: string, readBody: () => unknown): Promise<FolderDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const name = readRenameFolder(readBody());
    const existing = await this.requireWritable(actor, id);
    const record = await this.write(actor.user.id, existing.organizationId, async (tx) => {
      const locked = await this.requireLockedWritable(tx, actor, id);
      if (locked.name === name) {
        return locked;
      }
      const renamed = await this.folders.rename(tx, locked.id, name);
      if (!renamed) {
        throw folderNotFound();
      }
      return renamed;
    });
    return toFolderDto(record);
  }

  async move(request: HeaderSource, id: string, readBody: () => unknown): Promise<FolderDto> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const parentId = readMoveFolder(readBody());
    const existing = await this.requireWritable(actor, id);
    const record = await this.write(actor.user.id, existing.organizationId, async (tx) => {
      const locked = await this.requireLockedWritable(tx, actor, id);
      if (locked.parentId === parentId) {
        return locked;
      }
      const parentDepth = await this.destinationDepth(tx, actor, {
        accessType: locked.accessType,
        organizationId: locked.organizationId,
        parentId,
        movingFolderId: locked.id,
      });
      const subtree = await this.subtree(tx, locked.id);
      if (parentId !== null && subtree.ids.has(parentId)) {
        throw folderCycle();
      }
      if (parentDepth + subtree.height > MAX_FOLDER_DEPTH) {
        throw folderDepth();
      }
      const moved = await this.folders.setParent(tx, locked.id, parentId);
      if (!moved) {
        throw folderNotFound();
      }
      return moved;
    });
    return toFolderDto(record);
  }

  async delete(request: HeaderSource, id: string): Promise<void> {
    const actor = await this.actors.requireCurrentOrganization(request);
    const existing = await this.requireWritable(actor, id);
    await this.write(actor.user.id, existing.organizationId, async (tx) => {
      const locked = await this.requireLockedWritable(tx, actor, id);
      const children = await this.folders.lockChildIds(tx, locked.id);
      const filed = await this.artifacts.countByFolder(tx, locked.id);
      if (children.length > 0 || filed > 0) {
        throw folderNotEmpty();
      }
      try {
        await this.folders.delete(tx, locked.id);
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw folderNotEmpty();
        }
        throw error;
      }
      return locked;
    });
  }

  // Checked again inside the insert transaction. A failure here avoids storing an object.
  async assertCanFile(actor: ActorWithOrganization, artifact: FiledArtifact, folderId: string): Promise<void> {
    const folder = await this.folders.findById(folderId);
    await this.assertPlacement(actor, artifact, folder);
  }

  async insertArtifact(actor: ActorWithOrganization, input: CreateArtifactInput): Promise<ArtifactRecord> {
    if (!input.folderId) {
      return this.artifacts.create(input);
    }
    const folderId = input.folderId;
    return this.write(input.creatorUserId, input.organizationId, async (tx) => {
      const folder = await this.folders.lockById(tx, folderId);
      await this.assertPlacement(actor, input, folder);
      try {
        return await this.artifacts.createInTransaction(tx, input);
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw folderNotFound();
        }
        throw error;
      }
    }, (tx) => this.artifacts.lockMembership(tx, input));
  }

  async moveArtifact(actor: ActorWithOrganization, record: ArtifactRecord, folderId: string | null): Promise<ArtifactRecord> {
    return this.write(actor.user.id, record.organizationId, async (tx) => {
      const locked = await this.artifacts.lockById(tx, record.id);
      if (!locked || !ownsLockedArtifact(actor, locked)) {
        throw artifactNotFound();
      }
      if (locked.folderId === folderId) {
        return locked;
      }
      if (folderId !== null) {
        const folder = await this.folders.lockById(tx, folderId);
        await this.assertPlacement(actor, locked, folder);
      }
      const updated = await this.artifacts.setFolderId(tx, {
        id: locked.id,
        folderId,
        creatorUserId: locked.creatorUserId,
        organizationId: locked.organizationId,
      });
      if (!updated) {
        throw artifactNotFound();
      }
      return updated;
    });
  }

  async findReadable(actor: ActorWithOrganization, id: string): Promise<FolderRecord> {
    const folder = await this.folders.findById(id);
    if (!folder || !(await this.canReadFolder(actor, folder))) {
      throw folderNotFound();
    }
    return folder;
  }

  async foldersById(ids: string[]): Promise<Map<string, FolderRecord>> {
    const records = await this.folders.findManyByIds(ids);
    return new Map(records.map((record) => [record.id, record]));
  }

  // The artifact creator always sees the stored id. Anyone else sees null when the folder is unreadable.
  async visibleFolderId(
    actor: ActorWithOrganization,
    record: { creatorUserId: string; folderId: string | null },
    folder: FolderRecord | null,
    cache: Map<string, boolean>,
  ): Promise<string | null> {
    if (record.folderId === null) {
      return null;
    }
    if (actor.user.id === record.creatorUserId) {
      return record.folderId;
    }
    if (!folder || folder.id !== record.folderId) {
      return null;
    }
    let readable = cache.get(folder.id);
    if (readable === undefined) {
      readable = await this.canReadFolder(actor, folder);
      cache.set(folder.id, readable);
    }
    return readable ? folder.id : null;
  }

  private async write<T>(
    userId: string,
    organizationId: string,
    run: (tx: FolderTransaction) => Promise<T>,
    before?: (tx: FolderTransaction) => Promise<void>,
  ): Promise<T> {
    try {
      return await this.folders.transaction(async (tx) => {
        // Lock order: the user, the organization, the membership and API key, then the
        // organization advisory lock, then folders and artifacts. Uploads, member removal, and
        // shares lock the user and organization rows before anything else.
        await before?.(tx);
        await this.folders.lockOwners(tx, userId, organizationId);
        await this.folders.lockOrganization(tx, organizationId);
        return run(tx);
      });
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      if (isUniqueViolation(error)) {
        throw folderNameTaken();
      }
      throw error;
    }
  }

  private async requireWritable(actor: ActorWithOrganization, id: string): Promise<FolderRecord> {
    const folder = await this.folders.findById(id);
    if (!folder || !canWriteFolder(actor, folder)) {
      throw folderNotFound();
    }
    return folder;
  }

  private async requireLockedWritable(tx: FolderTransaction, actor: ActorWithOrganization, id: string): Promise<FolderRecord> {
    const folder = await this.folders.lockById(tx, id);
    if (!folder || !canWriteFolder(actor, folder)) {
      throw folderNotFound();
    }
    return folder;
  }

  // Depth of the destination parent. The root is depth 0, so a new root folder is depth 1.
  private async destinationDepth(
    tx: FolderTransaction,
    actor: ActorWithOrganization,
    input: { accessType: AccessType; organizationId: string; parentId: string | null; movingFolderId: string | null },
  ): Promise<number> {
    if (input.parentId === null) {
      return 0;
    }
    const parent = await this.folders.lockById(tx, input.parentId);
    if (!parent || !(await this.canReadFolder(actor, parent))) {
      throw folderNotFound();
    }
    if (input.movingFolderId !== null && parent.id === input.movingFolderId) {
      throw folderCycle();
    }
    if (parent.organizationId !== input.organizationId || parent.accessType !== input.accessType) {
      throw folderParent();
    }
    return this.chainDepth(tx, parent, input.movingFolderId);
  }

  private async chainDepth(tx: FolderTransaction, start: FolderRecord, movingFolderId: string | null): Promise<number> {
    let depth = 1;
    let parentId = start.parentId;
    const seen = new Set<string>([start.id]);
    while (parentId !== null) {
      if (parentId === movingFolderId || seen.has(parentId)) {
        throw folderCycle();
      }
      const next = await this.folders.lockById(tx, parentId);
      if (!next) {
        throw new ApiErrorException(500, "INTERNAL_ERROR", "An unexpected error occurred.");
      }
      seen.add(next.id);
      depth += 1;
      parentId = next.parentId;
      if (depth > MAX_FOLDER_DEPTH) {
        return depth;
      }
    }
    return depth;
  }

  private async subtree(tx: FolderTransaction, rootId: string): Promise<{ height: number; ids: Set<string> }> {
    const ids = new Set<string>();
    let frontier = [rootId];
    let height = 1;
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        const children = await this.folders.lockChildIds(tx, id);
        for (const child of children) {
          if (ids.has(child)) {
            throw folderCycle();
          }
          ids.add(child);
          next.push(child);
        }
      }
      if (next.length === 0) {
        break;
      }
      height += 1;
      frontier = next;
      if (height > MAX_FOLDER_DEPTH + 1) {
        break;
      }
    }
    return { height, ids };
  }

  private async assertPlacement(
    actor: ActorWithOrganization,
    artifact: FiledArtifact,
    folder: FolderRecord | null,
  ): Promise<void> {
    if (!folder || !(await this.canReadFolder(actor, folder))) {
      throw folderNotFound();
    }
    if (folder.organizationId !== artifact.organizationId) {
      throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_FOLDER_MESSAGE);
    }
    if (artifact.accessType === "private") {
      if (folder.accessType === "private" && folder.creatorUserId === artifact.creatorUserId) {
        return;
      }
      throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_FOLDER_MESSAGE);
    }
    if (folder.accessType === "org_shared") {
      return;
    }
    if (folder.accessType === "private" && folder.creatorUserId === artifact.creatorUserId) {
      return;
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_FOLDER_MESSAGE);
  }

  private async canReadFolder(actor: ActorWithOrganization, folder: FolderRecord): Promise<boolean> {
    if (actor.via === "api-key" && folder.organizationId !== actor.organization.id) {
      return false;
    }
    if (folder.accessType === "private") {
      return folder.creatorUserId === actor.user.id;
    }
    if (folder.organizationId === actor.organization.id) {
      return true;
    }
    if (actor.via === "api-key") {
      return false;
    }
    const membership = await this.prisma.member.findFirst({
      where: { userId: actor.user.id, organizationId: folder.organizationId },
      select: { id: true },
    });
    return membership !== null;
  }
}

function canWriteFolder(actor: ActorWithOrganization, folder: FolderRecord): boolean {
  if (folder.creatorUserId !== actor.user.id) {
    return false;
  }
  return actor.via !== "api-key" || folder.organizationId === actor.organization.id;
}

function ownsLockedArtifact(actor: ActorWithOrganization, locked: ArtifactRecord): boolean {
  if (locked.deletionClaim || locked.creatorUserId !== actor.user.id) {
    return false;
  }
  return actor.via !== "api-key" || locked.organizationId === actor.organization.id;
}

function artifactNotFound(): ApiErrorException {
  return new ApiErrorException(404, "ARTIFACT_NOT_FOUND", "Artifact was not found.");
}

function folderNotFound(): ApiErrorException {
  return new ApiErrorException(404, "FOLDER_NOT_FOUND", FOLDER_NOT_FOUND_MESSAGE);
}

function folderNotEmpty(): ApiErrorException {
  return new ApiErrorException(409, "FOLDER_NOT_EMPTY", FOLDER_NOT_EMPTY_MESSAGE);
}

function folderNameTaken(): ApiErrorException {
  return new ApiErrorException(409, "FOLDER_NAME_TAKEN", FOLDER_NAME_TAKEN_MESSAGE);
}

function folderLimit(): ApiErrorException {
  return new ApiErrorException(400, "FOLDER_LIMIT", FOLDER_LIMIT_MESSAGE);
}

function folderDepth(): ApiErrorException {
  return new ApiErrorException(400, "INVALID_REQUEST", FOLDER_DEPTH_MESSAGE);
}

function folderCycle(): ApiErrorException {
  return new ApiErrorException(400, "INVALID_REQUEST", FOLDER_CYCLE_MESSAGE);
}

function folderParent(): ApiErrorException {
  return new ApiErrorException(400, "INVALID_REQUEST", FOLDER_PARENT_MESSAGE);
}

function toFolderDto(record: FolderRecord): FolderDto {
  return folderDtoSchema.parse({
    id: record.id,
    creatorUserId: record.creatorUserId,
    organizationId: record.organizationId,
    accessType: record.accessType,
    parentId: record.parentId,
    name: record.name,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  });
}

function readCreateFolder(body: unknown): { name: string; accessType: AccessType; parentId: string | null } {
  const parsed = createFolderRequestSchema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "name") {
      throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
    }
    if (field === "accessType") {
      throw new ApiErrorException(400, "INVALID_REQUEST", "accessType must be private or org_shared.");
    }
    if (field === "parentId") {
      throw new ApiErrorException(400, "INVALID_REQUEST", "parentId must be a UUID or null.");
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", CREATE_FOLDER_REQUEST_MESSAGE);
  }
  const name = normalizeArtifactName(parsed.data.name);
  if (name === null) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
  }
  return {
    name,
    accessType: parsed.data.accessType ?? "private",
    parentId: parsed.data.parentId ?? null,
  };
}

function readRenameFolder(body: unknown): string {
  const parsed = renameFolderRequestSchema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "name") {
      throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", RENAME_FOLDER_REQUEST_MESSAGE);
  }
  const name = normalizeArtifactName(parsed.data.name);
  if (name === null) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ARTIFACT_NAME_MESSAGE);
  }
  return name;
}

function readMoveFolder(body: unknown): string | null {
  const parsed = moveFolderRequestSchema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "parentId") {
      throw new ApiErrorException(400, "INVALID_REQUEST", "parentId must be a UUID or null.");
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", MOVE_FOLDER_REQUEST_MESSAGE);
  }
  return parsed.data.parentId;
}

export function readMoveArtifact(body: unknown): string | null {
  const parsed = moveArtifactRequestSchema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "folderId") {
      throw new ApiErrorException(400, "INVALID_REQUEST", "folderId must be a UUID or null.");
    }
    throw new ApiErrorException(400, "INVALID_REQUEST", MOVE_ARTIFACT_REQUEST_MESSAGE);
  }
  return parsed.data.folderId;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function isForeignKeyViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
}
