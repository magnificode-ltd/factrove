import { describe, expect, it } from "vitest";
import type { ArtifactRecord } from "../src/database/index.js";
import { purgeOrganizationContent } from "../src/organizations/purge.js";
import { deleteStoredArtifact } from "../src/services/delete-stored-artifact.js";
import { storedObjectKey } from "../src/rendering/html-policy.js";
import { BlobNotFoundError, BlobStoreUnavailableError } from "../src/storage/index.js";

const htmlId = "00000000-0000-4000-8000-0000000000a1";
const markdownId = "00000000-0000-4000-8000-0000000000a2";
const otherId = "00000000-0000-4000-8000-0000000000a3";

function artifact(overrides: Partial<ArtifactRecord> & Pick<ArtifactRecord, "id" | "objectKey" | "mimeType">): ArtifactRecord {
  return {
    creatorUserId: "user-1",
    organizationId: "org-1",
    accessType: "private",
    type: "general",
    name: null,
    sizeBytes: 4,
    contentRevision: 0,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    uploadedAt: new Date("2026-01-01T00:00:00.000Z"),
    shareToken: null,
    shareTokenHash: null,
    sharePasswordHash: null,
    ...overrides,
  };
}

function memory(records: ArtifactRecord[]) {
  const rows = new Map(records.map((record) => [record.id, { ...record }]));
  const objects = new Map<string, Buffer>();
  const deletedKeys: string[] = [];
  const failingKeys = new Set<string>();
  for (const record of records) {
    objects.set(storedObjectKey(record.id, record.objectKey), Buffer.from("bytes"));
  }

  const deps = {
    async listByOrganizationId(organizationId: string): Promise<ArtifactRecord[]> {
      return [...rows.values()]
        .filter((row) => row.organizationId === organizationId)
        .sort((left, right) => left.id.localeCompare(right.id));
    },
    async withOrganizationLock<T>(
      id: string,
      organizationId: string,
      run: (record: ArtifactRecord, deleteIfCurrent: () => Promise<boolean>) => Promise<T>,
    ) {
      const row = rows.get(id);
      if (!row || row.organizationId !== organizationId) {
        return { claimed: false as const };
      }
      const snapshot = { ...row };
      const value = await run(snapshot, async () => {
        const current = rows.get(id);
        if (
          !current
          || current.organizationId !== organizationId
          || current.creatorUserId !== snapshot.creatorUserId
          || current.contentRevision !== snapshot.contentRevision
          || current.objectKey !== snapshot.objectKey
        ) {
          return false;
        }
        rows.delete(id);
        return true;
      });
      return { claimed: true as const, value };
    },
    async deleteObject(objectKey: string): Promise<void> {
      if (failingKeys.has(objectKey)) {
        throw new BlobStoreUnavailableError();
      }
      if (!objects.has(objectKey)) {
        throw new BlobNotFoundError(objectKey);
      }
      objects.delete(objectKey);
      deletedKeys.push(objectKey);
    },
    async deleteIfUnchanged(input: {
      id: string;
      creatorUserId: string;
      contentRevision: number;
      objectKey: string;
      organizationId?: string;
    }): Promise<boolean> {
      const row = rows.get(input.id);
      if (!row) {
        return false;
      }
      if (
        row.creatorUserId !== input.creatorUserId
        || row.contentRevision !== input.contentRevision
        || row.objectKey !== input.objectKey
        || (input.organizationId !== undefined && row.organizationId !== input.organizationId)
      ) {
        return false;
      }
      rows.delete(input.id);
      return true;
    },
    async findById(id: string): Promise<ArtifactRecord | null> {
      const row = rows.get(id);
      return row ? { ...row } : null;
    },
  };

  return { deps, rows, objects, deletedKeys, failingKeys };
}

describe("purgeOrganizationContent", () => {
  it("deletes html and markdown artifacts, then does nothing on the next call", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const markdown = artifact({
      id: markdownId,
      mimeType: "text/markdown",
      objectKey: `${markdownId}/content.md`,
      type: "tech_spec",
    });
    const elsewhere = artifact({
      id: otherId,
      organizationId: "org-2",
      mimeType: "text/html",
      objectKey: `${otherId}.html`,
    });
    const store = memory([html, markdown, elsewhere]);

    const first = await purgeOrganizationContent(store.deps, "org-1");
    expect(first.deletedArtifactIds).toEqual([htmlId, markdownId]);
    expect(first.keptArtifactIds).toEqual([]);
    expect(store.deletedKeys).toEqual([`${htmlId}.html`, `${markdownId}/content.md`]);
    expect(store.rows.has(htmlId)).toBe(false);
    expect(store.rows.has(markdownId)).toBe(false);
    expect(store.rows.has(otherId)).toBe(true);
    expect(store.objects.has(`${otherId}.html`)).toBe(true);

    const second = await purgeOrganizationContent(store.deps, "org-1");
    expect(second).toEqual({ deletedArtifactIds: [], keptArtifactIds: [] });
  });

  it("keeps a row when storage delete fails and removes it on the next call", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const markdown = artifact({
      id: markdownId,
      mimeType: "text/markdown",
      objectKey: `${markdownId}/content.md`,
    });
    const store = memory([html, markdown]);
    store.failingKeys.add(`${markdownId}/content.md`);

    const failed = await purgeOrganizationContent(store.deps, "org-1");
    expect(failed.deletedArtifactIds).toEqual([htmlId]);
    expect(failed.keptArtifactIds).toEqual([markdownId]);
    expect(store.rows.has(markdownId)).toBe(true);
    expect(store.objects.has(`${markdownId}/content.md`)).toBe(true);

    store.failingKeys.clear();
    const retried = await purgeOrganizationContent(store.deps, "org-1");
    expect(retried).toEqual({ deletedArtifactIds: [markdownId], keptArtifactIds: [] });
    expect(store.rows.has(markdownId)).toBe(false);
    expect(store.objects.has(`${markdownId}/content.md`)).toBe(false);
  });

  it("deletes the row when the object is already gone", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const store = memory([html]);
    store.objects.delete(`${htmlId}.html`);

    const result = await purgeOrganizationContent(store.deps, "org-1");
    expect(result).toEqual({ deletedArtifactIds: [htmlId], keptArtifactIds: [] });
    expect(store.rows.has(htmlId)).toBe(false);
  });

  it("does not delete the object when the organization changes before the claim", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const store = memory([html]);
    const claim = store.deps.withOrganizationLock.bind(store.deps);
    store.deps.withOrganizationLock = async (id, organizationId, run) => {
      const row = store.rows.get(id);
      if (row) {
        row.organizationId = "org-2";
      }
      return claim(id, organizationId, run);
    };

    const result = await purgeOrganizationContent(store.deps, "org-1");
    expect(result).toEqual({ deletedArtifactIds: [], keptArtifactIds: [] });
    expect(store.deletedKeys).toEqual([]);
    expect(store.objects.has(`${htmlId}.html`)).toBe(true);
    expect(store.rows.get(htmlId)?.organizationId).toBe("org-2");
  });

  it("keeps the row when the locked delete does not match", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const store = memory([html]);
    store.deps.withOrganizationLock = async (_id, _organizationId, run) => {
      const value = await run(html, async () => false);
      return { claimed: true, value };
    };

    const result = await purgeOrganizationContent(store.deps, "org-1");
    expect(result).toEqual({ deletedArtifactIds: [], keptArtifactIds: [htmlId] });
    expect(store.deletedKeys).toEqual([`${htmlId}.html`]);
    expect(store.rows.has(htmlId)).toBe(true);
  });
});

describe("deleteStoredArtifact", () => {
  it("follows a replace and deletes the object that won", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const store = memory([html]);
    let raced = false;
    store.deps.deleteIfUnchanged = async (input) => {
      const row = store.rows.get(input.id);
      if (!row) {
        return false;
      }
      if (!raced && input.objectKey === `${htmlId}.html`) {
        raced = true;
        row.contentRevision = 1;
        row.objectKey = `${htmlId}/next.html`;
        store.objects.set(`${htmlId}/next.html`, Buffer.from("next"));
        return false;
      }
      if (row.objectKey !== input.objectKey || row.contentRevision !== input.contentRevision) {
        return false;
      }
      store.rows.delete(input.id);
      return true;
    };

    const outcome = await deleteStoredArtifact(store.deps, html);
    expect(outcome).toBe("deleted");
    expect(store.deletedKeys).toEqual([`${htmlId}.html`, `${htmlId}/next.html`]);
    expect(store.rows.has(htmlId)).toBe(false);
  });

  it("stops when the caller no longer owns the row", async () => {
    const html = artifact({ id: htmlId, mimeType: "text/html", objectKey: `${htmlId}.html` });
    const store = memory([html]);
    store.deps.deleteIfUnchanged = async () => {
      const row = store.rows.get(htmlId);
      if (row) {
        row.creatorUserId = "someone-else";
      }
      return false;
    };

    const outcome = await deleteStoredArtifact(store.deps, html, {
      allow: (record) => record.creatorUserId === "user-1",
    });
    expect(outcome).toBe("rejected");
    expect(store.rows.get(htmlId)?.creatorUserId).toBe("someone-else");
    expect(store.objects.has(`${htmlId}.html`)).toBe(false);
  });
});
