import type { FolderDto } from "@factrove/contracts";
import { describe, expect, it } from "vitest";
import { formatFolderTree } from "../src/folder-tree.js";

const plans = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const quarter = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const shared = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

describe("folder tree", () => {
  it("indents children and orders siblings by name", () => {
    const tree = formatFolderTree([
      folder(shared, "Shared", null, "org_shared"),
      folder(plans, "Plans", null),
      folder(quarter, "Q1", plans),
    ]);
    expect(tree).toBe(
      [
        `${plans}  private  Plans`,
        `  ${quarter}  private  Q1`,
        `${shared}  org_shared  Shared`,
        "",
      ].join("\n"),
    );
  });

  it("prints an empty list as nothing and keeps a folder whose parent is missing", () => {
    expect(formatFolderTree([])).toBe("");
    expect(formatFolderTree([folder(quarter, "Q1", plans)])).toBe(`${quarter}  private  Q1\n`);
  });

  it("still prints both folders when they point at each other", () => {
    const tree = formatFolderTree([folder(plans, "Plans", quarter), folder(quarter, "Q1", plans)]);
    expect(tree).toContain(plans);
    expect(tree).toContain(quarter);
    expect(tree).toContain("Plans");
    expect(tree).toContain("Q1");
  });
});

function folder(
  id: string,
  name: string,
  parentId: string | null,
  accessType: FolderDto["accessType"] = "private",
): FolderDto {
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    accessType,
    parentId,
    name,
    createdAt: "2026-10-18T12:00:00.000Z",
    updatedAt: "2026-10-18T12:00:00.000Z",
  };
}
