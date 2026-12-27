import { describe, expect, it } from "vitest";
import { purgeOrganizationContent, type PurgeOrganizationContentDeps } from "../src/organizations/purge.js";

const htmlId = "00000000-0000-4000-8000-0000000000a1";
const markdownId = "00000000-0000-4000-8000-0000000000a2";
const otherId = "00000000-0000-4000-8000-0000000000a3";

type Outcome = "deleted" | "failed" | "missing" | "conflict";

function memory(rows: Array<{ id: string; organizationId: string }>) {
  const byId = new Map(rows.map((row) => [row.id, { ...row }]));
  const claimedIds: string[] = [];
  const calls: string[] = [];
  const outcomeBy = new Map<string, Outcome>();
  const throwIds = new Set<string>();

  const deps: PurgeOrganizationContentDeps = {
    async claimOrganizationArtifacts(organizationId: string): Promise<string[]> {
      const ids = [...byId.values()]
        .filter((row) => row.organizationId === organizationId)
        .map((row) => row.id)
        .sort();
      for (const id of ids) {
        if (!claimedIds.includes(id)) {
          claimedIds.push(id);
          calls.push(`claim:${id}`);
        }
      }
      return ids;
    },
    async completeDeletion(id: string): Promise<Outcome> {
      calls.push(`delete:${id}`);
      if (throwIds.has(id)) {
        throw new Error("storage delete failed");
      }
      const outcome = outcomeBy.get(id) ?? "deleted";
      if (outcome === "deleted") {
        byId.delete(id);
      }
      return outcome;
    },
    async deleteOrganizationProjects(): Promise<number> {
      calls.push("projects");
      return 0;
    },
  };

  return { deps, byId, calls, outcomeBy, throwIds };
}

describe("purgeOrganizationContent", () => {
  it("claims all rows first, then deletes everything, and does nothing on the next call", async () => {
    const elsewhere = { id: otherId, organizationId: "org-2" };
    const store = memory([
      { id: htmlId, organizationId: "org-1" },
      { id: markdownId, organizationId: "org-1" },
      elsewhere,
    ]);

    const first = await purgeOrganizationContent(store.deps, "org-1");
    expect(first.deletedArtifactIds).toEqual([htmlId, markdownId]);
    expect(first.keptArtifactIds).toEqual([]);
    expect(store.byId.has(htmlId)).toBe(false);
    expect(store.byId.has(markdownId)).toBe(false);
    expect(store.byId.has(otherId)).toBe(true);

    // Every claim happened before any delete.
    const firstDelete = store.calls.findIndex((call) => call.startsWith("delete:"));
    expect(firstDelete).toBeGreaterThan(-1);
    expect(store.calls.slice(0, firstDelete).every((call) => call.startsWith("claim:"))).toBe(true);
    expect(store.calls.filter((call) => call.startsWith("claim:")).length).toBe(2);

    const second = await purgeOrganizationContent(store.deps, "org-1");
    expect(second).toEqual({ deletedArtifactIds: [], keptArtifactIds: [] });
    expect(store.byId.has(otherId)).toBe(true);
  });

  it("keeps a row when completeDeletion fails or throws, and deletes it on the next call", async () => {
    const store = memory([
      { id: htmlId, organizationId: "org-1" },
      { id: markdownId, organizationId: "org-1" },
    ]);
    store.outcomeBy.set(markdownId, "failed");
    store.throwIds.add(htmlId);

    const failed = await purgeOrganizationContent(store.deps, "org-1");
    expect(failed.deletedArtifactIds).toEqual([]);
    expect(failed.keptArtifactIds).toEqual([htmlId, markdownId]);
    expect(store.byId.has(htmlId)).toBe(true);
    expect(store.byId.has(markdownId)).toBe(true);

    store.outcomeBy.delete(markdownId);
    store.throwIds.delete(htmlId);
    const retried = await purgeOrganizationContent(store.deps, "org-1");
    expect(retried.deletedArtifactIds).toEqual([htmlId, markdownId]);
    expect(retried.keptArtifactIds).toEqual([]);
    expect(store.byId.has(htmlId)).toBe(false);
    expect(store.byId.has(markdownId)).toBe(false);
  });

  it("keeps a row when completeDeletion reports missing or conflict", async () => {
    const store = memory([
      { id: htmlId, organizationId: "org-1" },
      { id: markdownId, organizationId: "org-1" },
    ]);
    store.outcomeBy.set(htmlId, "missing");
    store.outcomeBy.set(markdownId, "conflict");

    const result = await purgeOrganizationContent(store.deps, "org-1");
    expect(result.deletedArtifactIds).toEqual([]);
    expect(result.keptArtifactIds).toEqual([htmlId, markdownId]);
    expect(store.byId.has(htmlId)).toBe(true);
    expect(store.byId.has(markdownId)).toBe(true);
  });

  it("deletes organization projects after the artifact pass", async () => {
    const store = memory([]);
    await purgeOrganizationContent(store.deps, "org-1");
    expect(store.calls).toEqual(["projects"]);
  });
});
