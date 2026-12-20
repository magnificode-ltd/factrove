import { Inject, Injectable } from "@nestjs/common";
import { Prisma, type Folder } from "@prisma/client";
import type { CreateFolderInput, FolderRecord, ListFoldersInput } from "../types/folder-record.js";
import { PrismaService } from "../prisma.service.js";

export type FolderTransaction = Prisma.TransactionClient;

function toFolderRecord(row: Folder): FolderRecord {
  return {
    id: row.id,
    creatorUserId: row.creatorUserId,
    organizationId: row.organizationId,
    accessType: row.accessType,
    parentId: row.parentId,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class FoldersRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  transaction<T>(run: (tx: FolderTransaction) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(run, { timeout: 10_000 });
  }

  // Shares the user row, then the organization row. A folder or artifact insert takes a key-share
  // lock on both, and an upload, a member removal, and a share take them for update first. Taking
  // them before the advisory lock keeps one order across all of those paths.
  async lockOwners(tx: FolderTransaction, userId: string, organizationId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR SHARE`;
  }

  // Serializes folder writes for one organization without locking the organization row.
  async lockOrganization(tx: FolderTransaction, organizationId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
  }

  async countByOrganization(tx: FolderTransaction, organizationId: string): Promise<number> {
    return tx.folder.count({ where: { organizationId } });
  }

  async findById(id: string): Promise<FolderRecord | null> {
    const row = await this.prisma.folder.findUnique({ where: { id } });
    return row ? toFolderRecord(row) : null;
  }

  async findManyByIds(ids: string[]): Promise<FolderRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.prisma.folder.findMany({ where: { id: { in: ids } } });
    return rows.map(toFolderRecord);
  }

  async lockById(tx: FolderTransaction, id: string): Promise<FolderRecord | null> {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM folder WHERE id = ${id}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      return null;
    }
    const row = await tx.folder.findUnique({ where: { id } });
    return row ? toFolderRecord(row) : null;
  }

  async lockChildIds(tx: FolderTransaction, parentId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM folder WHERE parent_id = ${parentId}::uuid FOR UPDATE
    `;
    return rows.map((row) => row.id);
  }

  async create(tx: FolderTransaction, input: CreateFolderInput): Promise<FolderRecord> {
    const row = await tx.folder.create({
      data: {
        id: input.id,
        creatorUserId: input.creatorUserId,
        organizationId: input.organizationId,
        accessType: input.accessType,
        parentId: input.parentId,
        name: input.name,
      },
    });
    return toFolderRecord(row);
  }

  async rename(tx: FolderTransaction, id: string, name: string): Promise<FolderRecord | null> {
    const updated = await tx.folder.updateMany({ where: { id }, data: { name } });
    if (updated.count !== 1) {
      return null;
    }
    const row = await tx.folder.findUnique({ where: { id } });
    return row ? toFolderRecord(row) : null;
  }

  async setParent(tx: FolderTransaction, id: string, parentId: string | null): Promise<FolderRecord | null> {
    const updated = await tx.folder.updateMany({ where: { id }, data: { parentId } });
    if (updated.count !== 1) {
      return null;
    }
    const row = await tx.folder.findUnique({ where: { id } });
    return row ? toFolderRecord(row) : null;
  }

  async delete(tx: FolderTransaction, id: string): Promise<void> {
    await tx.folder.delete({ where: { id } });
  }

  async list(input: ListFoldersInput): Promise<FolderRecord[]> {
    if (input.view === "org") {
      const rows = await this.prisma.folder.findMany({
        where: { organizationId: input.organizationId, accessType: "org_shared" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      return rows.map(toFolderRecord);
    }
    const rows = await this.prisma.folder.findMany({
      where: {
        creatorUserId: input.userId,
        ...(input.mineOrganizationId ? { organizationId: input.mineOrganizationId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map(toFolderRecord);
  }
}
