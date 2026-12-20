/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

import { toast } from "sonner";
import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import type { ContextEnvelope, FolderDto } from "@factrove/contracts";
import { createWebClient } from "../src/api/client";
import { MoveArtifactDialog } from "../src/components/move-artifact";
import { FolderSidebar } from "../src/library/folder-sidebar";
import {
  expandedAncestorIds,
  folderBreadcrumbs,
  folderMutationMessage,
  FOLDER_NONEMPTY_MESSAGE,
  libraryFolderFromParam,
  libraryHref,
  moveTargets,
  visibleFolderItems
} from "../src/library/folders";
import { loadLibrary } from "../src/library/load-library";
import { LibraryScreen } from "../src/library/library-screen";

const plansId = "123e4567-e89b-42d3-a456-426614174010";
const childId = "123e4567-e89b-42d3-a456-426614174011";
const orgFolderId = "123e4567-e89b-42d3-a456-426614174012";
const otherOrgId = "123e4567-e89b-42d3-a456-426614174013";
const artifactId = "123e4567-e89b-42d3-a456-426614174000";

const context: ContextEnvelope = {
  user: { id: "local-user", name: "Local User" },
  organization: { id: "local-org", name: "Local Organization" }
};

function folder(overrides: Partial<FolderDto> & Pick<FolderDto, "id" | "name">): FolderDto {
  return {
    creatorUserId: "local-user",
    organizationId: "local-org",
    accessType: "private",
    parentId: null,
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:00:00.000Z",
    ...overrides
  };
}

const plans = folder({ id: plansId, name: "Plans" });
const quarter = folder({ id: childId, name: "Q1", parentId: plansId });
const sharedFolder = folder({ id: orgFolderId, name: "Handbook", accessType: "org_shared" });

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  sessionStorage.clear();
  vi.clearAllMocks();
});

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

function treeItem(id: string): HTMLElement {
  const found = document.getElementById(`folder-treeitem-${id}`);
  if (!found) throw new Error(`tree item ${id} missing`);
  return found;
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === name);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`button ${name} missing`);
  return found;
}

async function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("folder routing", () => {
  it("keeps the flat list unless the query is root or a folder id", () => {
    expect(libraryFolderFromParam(undefined)).toBe("all");
    expect(libraryFolderFromParam("nope")).toBe("all");
    expect(libraryFolderFromParam("root")).toBe("root");
    expect(libraryFolderFromParam(plansId)).toBe(plansId);
    expect(libraryHref("mine", "all")).toBe("/");
    expect(libraryHref("mine", "root")).toBe("/?folder=root");
    expect(libraryHref("org", plansId)).toBe(`/?view=org&folder=${plansId}`);
  });

  it("builds breadcrumbs, nesting, and move targets from the folder list", () => {
    const open = new Set(expandedAncestorIds([plans, quarter], childId));
    const visible = visibleFolderItems([plans, quarter], "mine", open).map((item) => item.name);
    expect(visible).toEqual(["All artifacts", "All unfiled", "Plans", "Q1"]);
    const parentOpen = new Set(expandedAncestorIds([plans, quarter], plansId));
    expect(visibleFolderItems([plans, quarter], "mine", parentOpen).some((item) => item.name === "Q1")).toBe(true);
    expect(visibleFolderItems([plans, quarter], "mine", new Set()).some((item) => item.name === "Q1")).toBe(false);

    const crumbs = folderBreadcrumbs([plans, quarter], "mine", childId);
    expect(crumbs.map((crumb) => crumb.name)).toEqual(["My artifacts", "Plans", "Q1"]);
    expect(crumbs[2]?.current).toBe(true);
    expect(crumbs[1]?.href).toBe(`/?folder=${plansId}`);

    const privateTargets = moveTargets({
      accessType: "private",
      currentFolderId: plansId,
      organizationId: "local-org",
      privateFolders: [plans, quarter, sharedFolder],
      orgFolders: [sharedFolder, folder({ id: otherOrgId, name: "Elsewhere", organizationId: "other-org" })]
    });
    expect(privateTargets.map((target) => target.name)).toEqual(["All unfiled", "Q1"]);

    const orgTargets = moveTargets({
      accessType: "org_shared",
      currentFolderId: null,
      organizationId: "local-org",
      privateFolders: [plans, sharedFolder],
      orgFolders: [sharedFolder, folder({ id: otherOrgId, name: "Elsewhere", accessType: "org_shared", organizationId: "other-org" })]
    });
    expect(orgTargets.map((target) => `${target.group}:${target.name}`)).toEqual(["organization:Handbook", "private:Plans"]);
    expect(folderMutationMessage(new FactroveApiError("This folder is not empty.", { status: 409, code: "FOLDER_NOT_EMPTY" }), "no")).toBe(
      FOLDER_NONEMPTY_MESSAGE
    );
  });
});

describe("folder tree", () => {
  it("expands with the keyboard and links the current folder", async () => {
    mount(
      <FolderSidebar view="mine" folders={[plans, quarter]} selection="all" userId="local-user" navigate={() => undefined} />
    );
    expect(document.getElementById(`folder-treeitem-${childId}`)).toBeNull();
    expect(treeItem("root").querySelector("a")?.getAttribute("href")).toBe("/?folder=root");
    expect(treeItem("all").getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      treeItem(plansId).focus();
      treeItem(plansId).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(treeItem(plansId).getAttribute("aria-expanded")).toBe("true");
    expect(treeItem(childId).querySelector("a")?.getAttribute("href")).toBe(`/?folder=${childId}`);
    expect(document.querySelector(`[aria-label="Collapse Plans"]`)).toBeTruthy();

    await act(async () => {
      treeItem(plansId).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(treeItem(childId));

    await act(async () => {
      treeItem(childId).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(treeItem(plansId));

    act(() => {
      root?.unmount();
    });
    mount(<FolderSidebar view="mine" folders={[plans, quarter]} selection="all" userId="local-user" navigate={() => undefined} />);
    expect(treeItem(childId).querySelector("a")?.getAttribute("href")).toBe(`/?folder=${childId}`);
  });

  it("creates a private folder in the current folder and an organization folder on that view", async () => {
    const navigate = vi.fn();
    const created = folder({ id: childId, name: "Notes", parentId: plansId });
    const client = {
      createFolder: vi.fn(async () => ({ folder: created })),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn()
    };
    mount(
      <FolderSidebar
        view="mine"
        folders={[plans]}
        selection={plansId}
        userId="local-user"
        client={client as unknown as FactroveClient}
        navigate={navigate}
      />
    );
    await act(async () => {
      buttonNamed("New folder").click();
    });
    expect(document.querySelector('[data-testid="create-folder-dialog"]')?.textContent).toContain("inside Plans");
    const input = document.querySelector("input");
    if (!(input instanceof HTMLInputElement)) throw new Error("name input missing");
    await setInput(input, "Notes");
    await act(async () => {
      buttonNamed("Create folder").click();
    });
    expect(client.createFolder).toHaveBeenCalledWith({ name: "Notes", accessType: "private", parentId: plansId });
    expect(navigate).toHaveBeenCalledWith(`/?folder=${childId}`);
    expect(toast.success).toHaveBeenCalledWith("Folder created");

    const orgClient = {
      createFolder: vi.fn(async () => ({ folder: sharedFolder })),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn()
    };
    await act(async () => {
      root?.render(
        <FolderSidebar
          view="org"
          folders={[]}
          selection="all"
          userId="local-user"
          client={orgClient as unknown as FactroveClient}
          navigate={navigate}
        />
      );
    });
    await act(async () => {
      buttonNamed("New folder").click();
    });
    const orgInput = document.querySelector("input");
    if (!(orgInput instanceof HTMLInputElement)) throw new Error("name input missing");
    await setInput(orgInput, "Handbook");
    await act(async () => {
      buttonNamed("Create folder").click();
    });
    expect(orgClient.createFolder).toHaveBeenCalledWith({ name: "Handbook", accessType: "org_shared", parentId: null });
  });

  it("renames from the folder menu and blocks deleting a folder that is not empty", async () => {
    const navigate = vi.fn();
    const client = {
      createFolder: vi.fn(),
      renameFolder: vi.fn(async () => ({ folder: { ...plans, name: "Roadmap" } })),
      deleteFolder: vi.fn(async () => {
        throw new FactroveApiError("This folder is not empty.", { status: 409, code: "FOLDER_NOT_EMPTY" });
      })
    };
    mount(
      <FolderSidebar
        view="mine"
        folders={[plans]}
        selection="all"
        userId="local-user"
        client={client as unknown as FactroveClient}
        navigate={navigate}
      />
    );
    const other = folder({ id: childId, name: "Theirs", creatorUserId: "other-user", accessType: "org_shared" });
    const otherHtml = renderToStaticMarkup(
      <FolderSidebar view="org" folders={[other]} selection="all" userId="local-user" navigate={() => undefined} />
    );
    expect(otherHtml).not.toContain('aria-label="Actions for Theirs"');
    const trigger = document.querySelector('[aria-label="Actions for Plans"]');
    if (!(trigger instanceof HTMLButtonElement)) throw new Error("folder menu missing");
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const rename = [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Rename");
    if (!(rename instanceof HTMLElement)) throw new Error("rename missing");
    await act(async () => {
      rename.click();
    });
    const input = document.querySelector("input");
    if (!(input instanceof HTMLInputElement)) throw new Error("name input missing");
    expect(input.value).toBe("Plans");
    await setInput(input, "Roadmap");
    await act(async () => {
      buttonNamed("Save name").click();
    });
    expect(client.renameFolder).toHaveBeenCalledWith(plansId, "Roadmap");
    expect(navigate).toHaveBeenCalledWith("/");
    navigate.mockClear();

    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const remove = [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Delete");
    if (!(remove instanceof HTMLElement)) throw new Error("delete missing");
    await act(async () => {
      remove.click();
    });
    await act(async () => {
      buttonNamed("Delete folder").click();
    });
    expect(client.deleteFolder).toHaveBeenCalledWith(plansId);
    expect(document.body.textContent).toContain(FOLDER_NONEMPTY_MESSAGE);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("move to folder", () => {
  it("offers only valid destinations and moves the artifact", async () => {
    const navigate = vi.fn();
    const onClose = vi.fn();
    const client = {
      listFolders: vi.fn(async ({ view }: { view?: string }) => ({
        items: view === "org" ? [sharedFolder] : [plans, quarter, sharedFolder]
      })),
      moveArtifact: vi.fn(async () => ({ artifact: { id: artifactId } }))
    };
    await act(async () => {
      const container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      root.render(
        <MoveArtifactDialog
          open
          artifactId={artifactId}
          accessType="private"
          folderId={plansId}
          organizationId="local-org"
          returnTo={`/?folder=${plansId}`}
          client={client as unknown as FactroveClient}
          navigate={navigate}
          onClose={onClose}
        />
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    const labels = [...document.querySelectorAll('[data-testid="move-target"]')].map((input) => input.parentElement?.textContent?.trim());
    expect(labels).toEqual(["All unfiled", "Q1"]);
    expect(client.listFolders).toHaveBeenCalledTimes(1);

    const rootTarget = document.querySelector('[data-folder="root"]');
    if (!(rootTarget instanceof HTMLInputElement)) throw new Error("root target missing");
    await act(async () => {
      rootTarget.click();
    });
    await act(async () => {
      buttonNamed("Move").click();
    });
    expect(client.moveArtifact).toHaveBeenCalledWith(artifactId, null);
    expect(navigate).toHaveBeenCalledWith(`/?folder=${plansId}`);
    expect(toast.success).toHaveBeenCalledWith("Moved");
  });

  it("includes organization and private folders for an organization-shared artifact", async () => {
    const client = {
      listFolders: vi.fn(async ({ view }: { view?: string }) => ({
        items: view === "org"
          ? [sharedFolder, folder({ id: otherOrgId, name: "Elsewhere", accessType: "org_shared", organizationId: "other-org" })]
          : [plans]
      })),
      moveArtifact: vi.fn()
    };
    await act(async () => {
      const container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      root.render(
        <MoveArtifactDialog
          open
          artifactId={artifactId}
          accessType="org_shared"
          folderId={null}
          organizationId="local-org"
          returnTo="/?view=org"
          client={client as unknown as FactroveClient}
          onClose={() => undefined}
        />
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    const labels = [...document.querySelectorAll('[data-testid="move-target"]')].map((input) => input.parentElement?.textContent?.trim());
    expect(labels).toEqual(["Handbook", "Plans"]);
    expect(document.body.textContent).not.toContain("Elsewhere");
    expect(document.body.textContent).not.toContain("All unfiled");
  });
});

describe("library folder screen", () => {
  it("shows the tree, breadcrumbs, and the folder's artifacts", () => {
    const html = renderToStaticMarkup(
      <LibraryScreen
        state={{
          status: "ready",
          view: "org",
          context,
          items: [],
          folders: [sharedFolder],
          folder: orgFolderId
        }}
      />
    );
    expect(html).toContain('aria-label="Folders"');
    expect(html).toContain("All artifacts");
    expect(html).toContain("All unfiled");
    expect(html).toContain("Handbook");
    expect(html).toContain('data-testid="folder-breadcrumbs"');
    expect(html).toContain("Nothing in this folder.");
    expect(html).toContain(`/?view=org&amp;folder=${orgFolderId}`);
    expect(html).not.toContain('data-testid="artifact-list"');
  });

  it("loads private folders for My artifacts and org folders for the organization", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/context")) {
        return new Response(JSON.stringify(context), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/folders?")) {
        const items = url.includes("view=org") ? [sharedFolder] : [plans, sharedFolder];
        return new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = createWebClient({ baseUrl: "http://localhost:3001", fetch: fetchImpl as typeof fetch });
    const mine = await loadLibrary(client, "mine", childId);
    const org = await loadLibrary(client, "org", "root");
    expect(mine).toMatchObject({ status: "ready", folder: childId, folders: [plans] });
    expect(org).toMatchObject({ status: "ready", folder: "root", folders: [sharedFolder] });
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls).toContain(`http://localhost:3001/api/v1/artifacts?view=mine&folder=${childId}`);
    expect(urls).toContain("http://localhost:3001/api/v1/artifacts?view=org&folder=root");
  });
});
