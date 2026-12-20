import type { FolderDto } from "@factrove/contracts";

export function formatFolderTree(folders: readonly FolderDto[]): string {
  const ids = new Set(folders.map((folder) => folder.id));
  const byParent = new Map<string | null, FolderDto[]>();
  for (const folder of folders) {
    const parent = folderParent(folder, ids);
    const siblings = byParent.get(parent) ?? [];
    siblings.push(folder);
    byParent.set(parent, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort(compareFolders);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  walk(null, 0, byParent, seen, lines);
  const unreachable = folders.filter((folder) => !seen.has(folder.id)).sort(compareFolders);
  for (const folder of unreachable) {
    if (seen.has(folder.id)) {
      continue;
    }
    seen.add(folder.id);
    lines.push(folderLine(folder, 0));
    walk(folder.id, 1, byParent, seen, lines);
  }
  return lines.join("");
}

function folderParent(folder: FolderDto, ids: ReadonlySet<string>): string | null {
  if (folder.parentId === null || folder.parentId === folder.id || !ids.has(folder.parentId)) {
    return null;
  }
  return folder.parentId;
}

function walk(
  parentId: string | null,
  depth: number,
  byParent: ReadonlyMap<string | null, readonly FolderDto[]>,
  seen: Set<string>,
  lines: string[],
): void {
  for (const folder of byParent.get(parentId) ?? []) {
    if (seen.has(folder.id)) {
      continue;
    }
    seen.add(folder.id);
    lines.push(folderLine(folder, depth));
    walk(folder.id, depth + 1, byParent, seen, lines);
  }
}

function folderLine(folder: FolderDto, depth: number): string {
  return `${"  ".repeat(depth)}${folder.id}  ${folder.accessType}  ${folder.name}\n`;
}

function compareFolders(left: FolderDto, right: FolderDto): number {
  const byName = left.name.localeCompare(right.name, "en", { sensitivity: "base" });
  if (byName !== 0) {
    return byName;
  }
  return left.id.localeCompare(right.id);
}
