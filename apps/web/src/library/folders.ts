import { FactroveApiError } from "@factrove/api-client";
import type { AccessType, ArtifactView, FolderDto } from "@factrove/contracts";

/** "all" is the unfiltered library. "root" is unfiled. Any other value is a folder id. */
export type FolderSelection = string;

const FOLDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const FOLDER_NONEMPTY_MESSAGE = "Move or delete what's inside first";

export interface FolderTreeNode {
  folder: FolderDto;
  children: FolderTreeNode[];
}

export interface FolderTreeItem {
  id: string;
  name: string;
  href: string;
  depth: number;
  parentId: string | null;
  expandable: boolean;
  kind: "all" | "root" | "folder";
  folder: FolderDto | null;
}

export interface FolderCrumb {
  name: string;
  href: string;
  current: boolean;
}

export interface MoveTarget {
  id: string | null;
  name: string;
  depth: number;
  group: "root" | "organization" | "private";
}

export function libraryFolderFromParam(value: string | string[] | undefined): FolderSelection {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return "all";
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "all") return "all";
  if (trimmed === "root") return "root";
  if (FOLDER_ID.test(trimmed)) return trimmed;
  return "all";
}

export function libraryHref(view: ArtifactView, folder: FolderSelection = "all"): string {
  const params = new URLSearchParams();
  if (view === "org") params.set("view", "org");
  if (folder !== "all") params.set("folder", folder);
  const query = params.toString();
  return query.length > 0 ? `/?${query}` : "/";
}

export function foldersForLibrary(folders: FolderDto[], view: ArtifactView, organizationId: string | null): FolderDto[] {
  if (organizationId === null) return [];
  return folders.filter((folder) => {
    if (folder.organizationId !== organizationId) return false;
    return view === "org" ? folder.accessType === "org_shared" : folder.accessType === "private";
  });
}

export function buildFolderTree(folders: FolderDto[]): FolderTreeNode[] {
  const ids = new Set(folders.map((folder) => folder.id));
  const children = new Map<string | null, FolderDto[]>();
  for (const folder of folders) {
    const parentId = folder.parentId !== null && ids.has(folder.parentId) ? folder.parentId : null;
    const list = children.get(parentId) ?? [];
    list.push(folder);
    children.set(parentId, list);
  }
  const build = (parentId: string | null): FolderTreeNode[] =>
    (children.get(parentId) ?? []).map((folder) => ({ folder, children: build(folder.id) }));
  return build(null);
}

export function expandedAncestorIds(folders: FolderDto[], selection: FolderSelection): string[] {
  if (selection === "all" || selection === "root") return [];
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  if (!byId.has(selection)) return [];
  const ids: string[] = [selection];
  let parentId = byId.get(selection)?.parentId ?? null;
  const seen = new Set<string>();
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    ids.push(parentId);
    parentId = byId.get(parentId)?.parentId ?? null;
  }
  return ids;
}

export function visibleFolderItems(
  folders: FolderDto[],
  view: ArtifactView,
  expanded: ReadonlySet<string>
): FolderTreeItem[] {
  const items: FolderTreeItem[] = [
    {
      id: "all",
      name: "All artifacts",
      href: libraryHref(view, "all"),
      depth: 0,
      parentId: null,
      expandable: false,
      kind: "all",
      folder: null
    },
    {
      id: "root",
      name: "All unfiled",
      href: libraryHref(view, "root"),
      depth: 0,
      parentId: null,
      expandable: false,
      kind: "root",
      folder: null
    }
  ];
  const walk = (nodes: FolderTreeNode[], depth: number, parentId: string | null) => {
    for (const node of nodes) {
      const id = node.folder.id;
      items.push({
        id,
        name: node.folder.name,
        href: libraryHref(view, id),
        depth,
        parentId,
        expandable: node.children.length > 0,
        kind: "folder",
        folder: node.folder
      });
      if (node.children.length > 0 && expanded.has(id)) {
        walk(node.children, depth + 1, id);
      }
    }
  };
  walk(buildFolderTree(folders), 0, null);
  return items;
}

export function folderBreadcrumbs(folders: FolderDto[], view: ArtifactView, selection: FolderSelection): FolderCrumb[] {
  const homeName = view === "org" ? "Organization artifacts" : "My artifacts";
  const home: FolderCrumb = { name: homeName, href: libraryHref(view, "all"), current: selection === "all" };
  if (selection === "all") return [home];
  const crumbs: FolderCrumb[] = [{ name: home.name, href: home.href, current: false }];
  if (selection === "root") {
    crumbs.push({ name: "All unfiled", href: libraryHref(view, "root"), current: true });
    return crumbs;
  }
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const chain: FolderDto[] = [];
  let current = byId.get(selection);
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  for (const folder of chain.reverse()) {
    crumbs.push({
      name: folder.name,
      href: libraryHref(view, folder.id),
      current: folder.id === selection
    });
  }
  return crumbs;
}

export function createParentId(selection: FolderSelection): string | null {
  if (selection === "all" || selection === "root") return null;
  return selection;
}

export function createAccessType(view: ArtifactView): AccessType {
  return view === "org" ? "org_shared" : "private";
}

export function folderSelectionAfterDelete(selection: FolderSelection, deleted: FolderDto): FolderSelection {
  if (selection !== deleted.id) return selection;
  return deleted.parentId ?? "all";
}

export function moveTargets(input: {
  accessType: AccessType;
  currentFolderId: string | null;
  organizationId: string | null;
  privateFolders: FolderDto[];
  orgFolders: FolderDto[];
}): MoveTarget[] {
  const targets: MoveTarget[] = [];
  if (input.currentFolderId !== null) {
    targets.push({ id: null, name: "All unfiled", depth: 0, group: "root" });
  }
  const add = (folders: FolderDto[], access: AccessType, group: "organization" | "private") => {
    const usable = folders.filter(
      (folder) =>
        folder.accessType === access && (input.organizationId === null || folder.organizationId === input.organizationId)
    );
    const walk = (nodes: FolderTreeNode[], depth: number) => {
      for (const node of nodes) {
        if (node.folder.id !== input.currentFolderId) {
          targets.push({ id: node.folder.id, name: node.folder.name, depth, group });
        }
        walk(node.children, depth + 1);
      }
    };
    walk(buildFolderTree(usable), 0);
  };
  if (input.accessType === "org_shared") {
    add(input.orgFolders, "org_shared", "organization");
  }
  add(input.privateFolders, "private", "private");
  return targets;
}

export function folderMutationMessage(error: unknown, fallback: string): string {
  if (error instanceof FactroveApiError && error.status === 409 && error.code === "FOLDER_NOT_EMPTY") {
    return FOLDER_NONEMPTY_MESSAGE;
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof FactroveApiError && error.status === 401;
}
