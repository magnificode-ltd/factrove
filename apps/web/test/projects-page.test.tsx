/**
 * @vitest-environment happy-dom
 */
import { act } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

const getContext = vi.fn();
const listProjects = vi.fn();
const createProject = vi.fn();
const updateProject = vi.fn();
const deleteProject = vi.fn();
const getEntitlements = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getContext,
    listProjects,
    createProject,
    updateProject,
    deleteProject,
    getEntitlements
  })
}));

import { toast } from "sonner";
import { FactroveApiError } from "@factrove/api-client";
import type { ContextEnvelope, ProjectDto } from "@factrove/contracts";
import ProjectsPage from "../src/app/(browse)/account/projects/page";
import { expectSecondaryHeader } from "./secondary-header";

const context: ContextEnvelope = {
  user: { id: "user-ada", name: "Ada" },
  organization: { id: "org-1", name: "Engines" }
};

const ownId = "123e4567-e89b-42d3-a456-426614174000";
const otherId = "123e4567-e89b-42d3-a456-426614174001";

function project(
  id: string,
  name: string,
  createdByUserId: string,
  repositoryProviderDomain: string | null = null,
  repositoryId: string | null = null
): ProjectDto {
  return {
    id,
    organizationId: "org-1",
    createdByUserId,
    name,
    repositoryProviderDomain,
    repositoryId,
    createdAt: "2026-11-22T12:00:00.000Z",
    updatedAt: "2026-11-22T12:00:00.000Z"
  };
}

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  getContext.mockReset();
  listProjects.mockReset();
  createProject.mockReset();
  updateProject.mockReset();
  deleteProject.mockReset();
  getEntitlements.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

async function flush() {
  for (let turn = 0; turn < 4; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderPage(): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ProjectsPage />);
  });
  await flush();
  return container;
}

async function click(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) {
    throw new Error("nothing to click");
  }
  await act(async () => {
    element.click();
  });
  await flush();
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find((button) => button.textContent?.trim() === name);
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`button ${name} missing`);
  }
  return found;
}

function setInput(input: HTMLInputElement | null, value: string) {
  if (!input) {
    throw new Error("input missing");
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Projects page", () => {
  it("renders the secondary header and shows edit and delete only for the creator's projects", async () => {
    getContext.mockResolvedValue(context);
    listProjects.mockResolvedValue({
      items: [
        project(ownId, "Alpha", "user-ada", "github.com", "acme/alpha"),
        project(otherId, "Beta", "user-bea")
      ]
    });
    const container = await renderPage();
    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(container.querySelector("main")?.className).toBe(
      "mx-auto w-full max-w-6xl px-5 py-10 sm:px-8 sm:py-14"
    );
    const rows = [...container.querySelectorAll('[data-testid="project-list"] li')];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Alpha");
    expect(rows[0]?.textContent).toContain("github.com · acme/alpha");
    expect(rows[0]?.textContent).toContain("Created by you");
    expect(rows[0]?.querySelector('[data-testid="edit-project"]')).toBeTruthy();
    expect(rows[0]?.querySelector('[data-testid="delete-project"]')).toBeTruthy();
    expect(rows[1]?.textContent).toContain("Beta");
    expect(rows[1]?.textContent).toContain("Created by another member");
    expect(rows[1]?.querySelector('[data-testid="edit-project"]')).toBeNull();
    expect(rows[1]?.querySelector('[data-testid="delete-project"]')).toBeNull();
  });

  it("creates a project with normalized repository fields and refreshes the list", async () => {
    const created = project(ownId, "Alpha", "user-ada", "github.com", "acme/alpha");
    getContext.mockResolvedValue(context);
    listProjects.mockResolvedValueOnce({ items: [] });
    listProjects.mockResolvedValueOnce({ items: [created] });
    createProject.mockResolvedValue({ project: created });
    const container = await renderPage();
    expect(container.textContent).toContain("No projects yet.");

    setInput(container.querySelector<HTMLInputElement>("#project-name"), "  Alpha  ");
    setInput(container.querySelector<HTMLInputElement>("#project-repository-domain"), " GitHub.COM ");
    setInput(container.querySelector<HTMLInputElement>("#project-repository-id"), " Acme/Alpha ");
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(createProject).toHaveBeenCalledWith({
      name: "Alpha",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/alpha"
    });
    expect(toast.success).toHaveBeenCalledWith("Project created");
    expect(listProjects).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="project-list"]')?.textContent).toContain("Alpha");
  });

  it("sends null for blank repository fields and shows validation, pair, and conflict errors", async () => {
    getContext.mockResolvedValue(context);
    listProjects.mockResolvedValue({ items: [] });
    createProject.mockResolvedValueOnce({ project: project(ownId, "Plain", "user-ada") });
    const container = await renderPage();
    setInput(container.querySelector<HTMLInputElement>("#project-name"), "Plain");
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(createProject).toHaveBeenCalledWith({
      name: "Plain",
      repositoryProviderDomain: null,
      repositoryId: null
    });

    createProject.mockRejectedValueOnce(new FactroveApiError("repositoryProviderDomain and repositoryId must both be set or both are empty.", {
      status: 400,
      code: "INVALID_REQUEST"
    }));
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "repositoryProviderDomain and repositoryId must both be set or both are empty."
    );

    createProject.mockRejectedValueOnce(new FactroveApiError("A project with this repository already exists in the organization.", {
      status: 409,
      code: "PROJECT_CONFLICT"
    }));
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "A project with this repository already exists in the organization."
    );

    createProject.mockRejectedValueOnce(new FactroveApiError("name must be one line of 1 to 120 characters.", {
      status: 400,
      code: "INVALID_REQUEST"
    }));
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "name must be one line of 1 to 120 characters."
    );
  });

  it("edits a creator's project and shows API conflicts in the dialog", async () => {
    const original = project(ownId, "Alpha", "user-ada", "github.com", "acme/alpha");
    const updated = project(ownId, "Beta", "user-ada", "gitlab.com", "acme/beta");
    getContext.mockResolvedValue(context);
    listProjects.mockResolvedValue({ items: [original] });
    updateProject.mockResolvedValueOnce({ project: updated });
    const container = await renderPage();

    await click(container.querySelector('[data-testid="edit-project"]'));
    const dialog = document.querySelector('[data-testid="project-edit-dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.getAttribute("class")).toContain("max-h-[min(40rem,calc(100dvh-2rem))]");
    expect(dialog?.getAttribute("class")).toContain("overflow-y-auto");
    expect(dialog?.textContent).toContain("Edit project");
    setInput(
      dialog?.querySelector<HTMLInputElement>('[data-testid="project-edit-name"]') ?? null,
      "Beta"
    );
    setInput(
      dialog?.querySelector<HTMLInputElement>('[data-testid="project-edit-repository-domain"]') ?? null,
      "GitLab.com"
    );
    setInput(
      dialog?.querySelector<HTMLInputElement>('[data-testid="project-edit-repository-id"]') ?? null,
      "Acme/Beta"
    );
    await act(async () => {
      dialog?.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(updateProject).toHaveBeenCalledWith(ownId, {
      name: "Beta",
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/beta"
    });
    expect(toast.success).toHaveBeenCalledWith("Project updated");
    expect(document.querySelector('[data-testid="project-edit-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="edit-project"]'));
    expect(container.querySelector('[data-testid="project-list"]')?.textContent).toContain("Beta");
    expect(container.querySelector('[data-testid="project-list"]')?.textContent).toContain("gitlab.com · acme/beta");

    updateProject.mockRejectedValueOnce(new FactroveApiError("A project with this repository already exists in the organization.", {
      status: 409,
      code: "PROJECT_CONFLICT"
    }));
    await click(container.querySelector('[data-testid="edit-project"]'));
    const conflictDialog = document.querySelector('[data-testid="project-edit-dialog"]');
    await act(async () => {
      conflictDialog?.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(document.querySelector('[data-testid="project-edit-dialog"]')?.textContent).toContain(
      "A project with this repository already exists in the organization."
    );
  });

  it("asks before deleting, cancels cleanly, and removes the project after confirmation", async () => {
    const item = project(ownId, "Alpha", "user-ada");
    getContext.mockResolvedValue(context);
    listProjects.mockResolvedValue({ items: [item] });
    deleteProject.mockResolvedValue(undefined);
    const container = await renderPage();

    await click(container.querySelector('[data-testid="delete-project"]'));
    expect(document.querySelector('[data-testid="project-delete-dialog"]')?.textContent).toContain("Delete this project?");
    expect(document.querySelector('[data-testid="project-delete-dialog"]')?.textContent).toContain(
      "Artifacts linked to it stay in the organization and become unlinked."
    );
    await click(buttonNamed(document.querySelector('[data-testid="project-delete-dialog"]') ?? document, "Cancel"));
    expect(document.querySelector('[data-testid="project-delete-dialog"]')).toBeNull();
    expect(deleteProject).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="project-list"]')?.textContent).toContain("Alpha");

    await click(container.querySelector('[data-testid="delete-project"]'));
    await click(buttonNamed(document.querySelector('[data-testid="project-delete-dialog"]') ?? document, "Delete project"));
    await flush();
    expect(deleteProject).toHaveBeenCalledWith(ownId);
    expect(toast.success).toHaveBeenCalledWith("Project deleted");
    expect(document.querySelector('[data-testid="project-delete-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-list"]')).toBeNull();
    expect(container.textContent).toContain("No projects yet.");
    expect(document.activeElement).toBe(buttonNamed(container, "Create project"));
  });

  it("shows a delete error and sends signed-out or unconfigured users to the right page", async () => {
    getContext.mockResolvedValue(context);
    listProjects.mockResolvedValue({ items: [project(ownId, "Alpha", "user-ada")] });
    deleteProject.mockRejectedValue(new FactroveApiError("Project was not found.", {
      status: 404,
      code: "PROJECT_NOT_FOUND"
    }));
    const container = await renderPage();
    await click(container.querySelector('[data-testid="delete-project"]'));
    await click(buttonNamed(document.querySelector('[data-testid="project-delete-dialog"]') ?? document, "Delete project"));
    await flush();
    expect(document.querySelector('[data-testid="project-delete-dialog"]')?.textContent).toContain("Project was not found.");
    expect(container.querySelector('[data-testid="project-list"]')?.textContent).toContain("Alpha");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    getContext.mockReset();
    getContext.mockRejectedValue(new FactroveApiError("Sign in to continue.", {
      status: 401,
      code: "UNAUTHENTICATED"
    }));
    listProjects.mockReset();
    listProjects.mockRejectedValue(new FactroveApiError("Sign in to continue.", {
      status: 401,
      code: "UNAUTHENTICATED"
    }));
    await renderPage();
    expect(assigned).toHaveBeenCalledWith("/login?next=%2Faccount%2Fprojects");
    assigned.mockRestore();
  });
});
