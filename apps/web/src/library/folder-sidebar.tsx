"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, Folder, MoreHorizontal } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { toast } from "sonner";
import type { FactroveClient } from "@factrove/api-client";
import type { FolderDto } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  createAccessType,
  createParentId,
  expandedAncestorIds,
  folderMutationMessage,
  folderSelectionAfterDelete,
  isUnauthenticated,
  libraryHref,
  visibleFolderItems,
  type FolderSelection,
  type FolderTreeItem
} from "@/library/folders";
import type { LibraryView } from "@/library/load-library";
import { cn } from "@/lib/utils";

const menuItemClass =
  "flex h-8 min-w-0 cursor-pointer items-center rounded-md px-2.5 text-sm text-ink outline-none data-highlighted:bg-lilac";

type DialogState = { kind: "create" } | { kind: "rename" | "delete"; folder: FolderDto } | null;

export function FolderSidebar({
  view,
  folders,
  selection,
  userId,
  client,
  navigate
}: {
  view: LibraryView;
  folders: FolderDto[];
  selection: FolderSelection;
  userId: string;
  client?: FactroveClient;
  navigate?: (href: string) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(expandedAncestorIds(folders, selection)));
  useEffect(() => {
    const stored = readExpanded(view);
    setExpanded((current) => {
      const next = new Set(current);
      let changed = false;
      for (const id of stored) {
        if (next.has(id)) continue;
        next.add(id);
        changed = true;
      }
      writeExpanded(view, next);
      return changed ? next : current;
    });
  }, [view, selection, folders]);
  const [focusedId, setFocusedId] = useState(selection === "all" || folders.some((folder) => folder.id === selection) || selection === "root" ? selection : "all");
  const [mode, setMode] = useState<DialogState>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const items = visibleFolderItems(folders, view, expanded);

  function go(href: string) {
    if (navigate) {
      navigate(href);
      return;
    }
    window.location.assign(href);
  }

  function focusItem(id: string) {
    setFocusedId(id);
    document.getElementById(`folder-treeitem-${id}`)?.focus();
  }

  function toggle(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeExpanded(view, next);
      return next;
    });
  }

  function onTreeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest("[data-folder-menu]")) return;
    const currentId = target.closest<HTMLElement>("[data-tree-id]")?.dataset.treeId;
    const index = items.findIndex((item) => item.id === currentId);
    const item = index >= 0 ? items[index] : undefined;
    if (!item) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = items[index + 1];
      if (next) focusItem(next.id);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const previous = items[index - 1];
      if (previous) focusItem(previous.id);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      const first = items[0];
      if (first) focusItem(first.id);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      const last = items[items.length - 1];
      if (last) focusItem(last.id);
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (!item.expandable) return;
      if (!expanded.has(item.id)) {
        toggle(item.id);
        return;
      }
      const child = items[index + 1];
      if (child?.parentId === item.id) focusItem(child.id);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (item.expandable && expanded.has(item.id)) {
        toggle(item.id);
        return;
      }
      if (item.parentId) focusItem(item.parentId);
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && target.getAttribute("role") === "treeitem") {
      event.preventDefault();
      go(item.href);
    }
  }

  function openCreate() {
    setDraft("");
    setError(null);
    setMode({ kind: "create" });
  }

  function openRename(folder: FolderDto) {
    setDraft(folder.name);
    setError(null);
    setMode({ kind: "rename", folder });
  }

  function openDelete(folder: FolderDto) {
    setError(null);
    setMode({ kind: "delete", folder });
  }

  function close() {
    if (pendingRef.current) return;
    setMode(null);
    setError(null);
  }

  async function submitName(event: FormEvent) {
    event.preventDefault();
    if (pendingRef.current || mode === null || mode.kind === "delete") return;
    if (draft.trim().length === 0) {
      setError("Enter a name.");
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const api = client ?? createWebClient();
    try {
      if (mode.kind === "create") {
        const envelope = await api.createFolder({
          name: draft,
          accessType: createAccessType(view),
          parentId: createParentId(selection)
        });
        toast.success("Folder created");
        pendingRef.current = false;
        setPending(false);
        setMode(null);
        go(libraryHref(view, envelope.folder.id));
        return;
      }
      await api.renameFolder(mode.folder.id, draft);
      toast.success("Folder renamed");
      pendingRef.current = false;
      setPending(false);
      setMode(null);
      go(libraryHref(view, selection));
    } catch (caught) {
      pendingRef.current = false;
      setPending(false);
      if (isUnauthenticated(caught)) {
        go(authPageHref("login", libraryHref(view, selection)));
        return;
      }
      setError(folderMutationMessage(caught, "The folder could not be updated."));
    }
  }

  async function confirmDelete() {
    if (pendingRef.current || mode?.kind !== "delete") return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const api = client ?? createWebClient();
    try {
      await api.deleteFolder(mode.folder.id);
      toast.success("Folder deleted");
      pendingRef.current = false;
      setPending(false);
      const next = folderSelectionAfterDelete(selection, mode.folder);
      setMode(null);
      go(libraryHref(view, next));
    } catch (caught) {
      pendingRef.current = false;
      setPending(false);
      if (isUnauthenticated(caught)) {
        go(authPageHref("login", libraryHref(view, selection)));
        return;
      }
      setError(folderMutationMessage(caught, "The folder could not be deleted."));
    }
  }

  return (
    <aside className="w-full shrink-0 border-b border-border pb-4 lg:w-64 lg:border-r lg:border-b-0 lg:pr-5 lg:pb-0">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink">Folders</h2>
        <Button type="button" variant="outline" className="h-8 bg-white" data-testid="new-folder" onClick={openCreate}>
          New folder
        </Button>
      </div>
      <div role="tree" aria-label="Folders" className="mt-2 grid gap-0.5" onKeyDown={onTreeKeyDown}>
        {items.filter((item) => item.kind !== "folder").map((item) => (
          <TreeRow
            key={item.id}
            item={item}
            selected={selection === item.id}
            focused={focusedId === item.id}
            expanded={false}
            showMenu={false}
            onToggle={toggle}
            onFocus={setFocusedId}
            onRename={openRename}
            onDelete={openDelete}
          />
        ))}
        <FolderBranches
          items={items.filter((item) => item.kind === "folder" && item.depth === 0)}
          all={items}
          depth={0}
          selection={selection}
          focusedId={focusedId}
          expanded={expanded}
          userId={userId}
          onToggle={toggle}
          onFocus={setFocusedId}
          onRename={openRename}
          onDelete={openDelete}
        />
      </div>
      {mode ? (
        <FolderDialog
          mode={mode}
          view={view}
          selection={selection}
          folders={folders}
          draft={draft}
          error={error}
          pending={pending}
          onDraft={setDraft}
          onClose={close}
          onSubmit={(event) => void submitName(event)}
          onDelete={() => void confirmDelete()}
        />
      ) : null}
    </aside>
  );
}

function FolderBranches({
  items,
  all,
  depth,
  selection,
  focusedId,
  expanded,
  userId,
  onToggle,
  onFocus,
  onRename,
  onDelete
}: {
  items: FolderTreeItem[];
  all: FolderTreeItem[];
  depth: number;
  selection: string;
  focusedId: string;
  expanded: ReadonlySet<string>;
  userId: string;
  onToggle: (id: string) => void;
  onFocus: (id: string) => void;
  onRename: (folder: FolderDto) => void;
  onDelete: (folder: FolderDto) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div role={depth === 0 ? undefined : "group"}>
      {items.map((item) => {
        const open = expanded.has(item.id);
        const children = open ? all.filter((child) => child.parentId === item.id) : [];
        return (
          <div key={item.id}>
            <TreeRow
              item={item}
              selected={selection === item.id}
              focused={focusedId === item.id}
              expanded={open}
              showMenu={item.folder?.creatorUserId === userId}
              onToggle={onToggle}
              onFocus={onFocus}
              onRename={onRename}
              onDelete={onDelete}
            />
            {children.length > 0 ? (
              <FolderBranches
                items={children}
                all={all}
                depth={depth + 1}
                selection={selection}
                focusedId={focusedId}
                expanded={expanded}
                userId={userId}
                onToggle={onToggle}
                onFocus={onFocus}
                onRename={onRename}
                onDelete={onDelete}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function TreeRow({
  item,
  selected,
  focused,
  expanded,
  showMenu,
  onToggle,
  onFocus,
  onRename,
  onDelete
}: {
  item: FolderTreeItem;
  selected: boolean;
  focused: boolean;
  expanded: boolean;
  showMenu: boolean;
  onToggle: (id: string) => void;
  onFocus: (id: string) => void;
  onRename: (folder: FolderDto) => void;
  onDelete: (folder: FolderDto) => void;
}) {
  return (
    <div
      id={`folder-treeitem-${item.id}`}
      role="treeitem"
      data-tree-id={item.id}
      data-testid="folder-treeitem"
      aria-level={item.depth + 1}
      aria-selected={selected}
      aria-expanded={item.expandable ? expanded : undefined}
      tabIndex={focused ? 0 : -1}
      className={cn(
        "flex min-w-0 items-center gap-0.5 rounded-md py-0.5 pr-1 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d",
        selected && "bg-lilac"
      )}
      style={{ paddingLeft: `${item.depth * 12}px` }}
      onFocus={() => onFocus(item.id)}
    >
      {item.expandable ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label={expanded ? `Collapse ${item.name}` : `Expand ${item.name}`}
          aria-expanded={expanded}
          onClick={() => onToggle(item.id)}
        >
          {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
        </Button>
      ) : (
        <span className="inline-flex size-6 shrink-0" aria-hidden="true" />
      )}
      <a
        href={item.href}
        tabIndex={-1}
        aria-current={selected ? "page" : undefined}
        title={item.name}
        className="flex min-w-0 flex-1 items-center gap-1.5 truncate rounded-md px-1 py-1 text-sm text-ink no-underline"
      >
        {item.kind === "folder" ? <Folder className="size-3.5 shrink-0 text-peri-d" aria-hidden="true" /> : null}
        <span className="truncate">{item.name}</span>
      </a>
      {showMenu && item.folder ? (
        <FolderMenu folder={item.folder} onRename={onRename} onDelete={onDelete} />
      ) : null}
    </div>
  );
}

function FolderMenu({
  folder,
  onRename,
  onDelete
}: {
  folder: FolderDto;
  onRename: (folder: FolderDto) => void;
  onDelete: (folder: FolderDto) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label={`Actions for ${folder.name}`}
          data-folder-menu=""
          data-testid="folder-actions"
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          className="z-50 w-44 rounded-xl border border-border bg-white p-1 shadow-[0_12px_32px_-16px_color-mix(in_srgb,var(--ink)_35%,transparent)]"
        >
          <DropdownMenu.Item className={menuItemClass} onSelect={() => onRename(folder)}>
            Rename
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="my-1 h-px bg-border" />
          <DropdownMenu.Item
            className={cn(menuItemClass, "text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive")}
            onSelect={() => onDelete(folder)}
          >
            Delete
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function FolderDialog({
  mode,
  view,
  selection,
  folders,
  draft,
  error,
  pending,
  onDraft,
  onClose,
  onSubmit,
  onDelete
}: {
  mode: Exclude<DialogState, null>;
  view: LibraryView;
  selection: FolderSelection;
  folders: FolderDto[];
  draft: string;
  error: string | null;
  pending: boolean;
  onDraft: (value: string) => void;
  onClose: () => void;
  onSubmit: (event: FormEvent) => void;
  onDelete: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const nameId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const title = mode.kind === "create" ? "New folder" : mode.kind === "rename" ? "Rename folder" : "Delete this folder?";
  const description = mode.kind === "delete"
    ? `This removes ${mode.folder.name}. This only works when nothing is inside.`
    : createDescription(view, selection, folders, mode.kind);
  const testId = mode.kind === "create" ? "create-folder-dialog" : mode.kind === "rename" ? "rename-folder-dialog" : "delete-folder-dialog";

  const dialog = (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[color-mix(in_srgb,var(--ink)_32%,transparent)] p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid={testId}
        className="w-full max-w-md rounded-[14px] border border-border bg-white p-5 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)]"
        onKeyDown={(event) => trapTab(event, dialogRef)}
      >
        {mode.kind === "delete" ? (
          <>
            <h2 id={titleId} className="text-lg font-extrabold tracking-tight text-ink">
              {title}
            </h2>
            <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-muted-foreground">
              {description}
            </p>
            {error ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button ref={cancelRef} type="button" variant="outline" className="h-10 bg-white" onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" className="h-10" aria-busy={pending} disabled={pending} onClick={onDelete}>
                {pending ? "Deleting…" : "Delete folder"}
              </Button>
            </div>
          </>
        ) : (
          <form onSubmit={onSubmit}>
            <h2 id={titleId} className="text-lg font-extrabold tracking-tight text-ink">
              {title}
            </h2>
            <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-muted-foreground">
              {description}
            </p>
            <div className="mt-4 grid gap-2">
              <Label htmlFor={nameId}>Name</Label>
              <Input
                ref={nameRef}
                id={nameId}
                value={draft}
                disabled={pending}
                autoComplete="off"
                onChange={(event) => onDraft(event.target.value)}
              />
            </div>
            {error ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button ref={cancelRef} type="button" variant="outline" className="h-10 bg-white" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" className="h-10" aria-busy={pending} disabled={pending}>
                {pending ? "Saving…" : mode.kind === "create" ? "Create folder" : "Save name"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );

  return <ModalFrame focusRef={mode.kind === "delete" ? cancelRef : nameRef} onClose={onClose}>{dialog}</ModalFrame>;
}

function createDescription(view: LibraryView, selection: FolderSelection, folders: FolderDto[], kind: "create" | "rename"): string {
  if (kind === "rename") return "This changes the folder name. Artifacts inside stay where they are.";
  const access = view === "org" ? "organization" : "private";
  const parentId = createParentId(selection);
  if (parentId === null) {
    const place = view === "org" ? "Organization artifacts" : "My artifacts";
    return `This is a ${access} folder at the top of ${place}.`;
  }
  const parent = folders.find((folder) => folder.id === parentId)?.name ?? "this folder";
  return `This is a ${access} folder inside ${parent}.`;
}

function ModalFrame({
  children,
  focusRef,
  onClose
}: {
  children: ReactNode;
  focusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const frame = frameRef.current;
    const background: HTMLElement[] = [];
    if (frame) {
      for (const child of document.body.children) {
        if (child instanceof HTMLElement && child !== frame && !child.inert) {
          child.inert = true;
          background.push(child);
        }
      }
    }
    focusRef.current?.focus();
    if (focusRef.current instanceof HTMLInputElement) focusRef.current.select();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      for (const element of background) element.inert = false;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [focusRef]);
  if (typeof document === "undefined") return null;
  return createPortal(<div ref={frameRef}>{children}</div>, document.body);
}

function storageKey(view: LibraryView): string {
  return `factrove-folder-tree:${view}`;
}

function readExpanded(view: LibraryView): string[] {
  try {
    const raw = sessionStorage.getItem(storageKey(view));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

function writeExpanded(view: LibraryView, ids: ReadonlySet<string>) {
  try {
    sessionStorage.setItem(storageKey(view), JSON.stringify([...ids]));
  } catch {
    // The tree still works for this page when storage is blocked.
  }
}

function trapTab(event: ReactKeyboardEvent<HTMLDivElement>, dialogRef: RefObject<HTMLDivElement | null>) {
  if (event.key !== "Tab") return;
  const dialog = dialogRef.current;
  if (!dialog) return;
  const focusable = [...dialog.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])")];
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    event.preventDefault();
    return;
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
