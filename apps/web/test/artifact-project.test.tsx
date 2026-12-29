/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

import { toast } from "sonner";
import type { ArtifactDto, ContextEnvelope, ProjectDto } from "@factrove/contracts";
import { ArtifactCard } from "../src/components/artifact-card";
import { LibraryScreen } from "../src/library/library-screen";
import { ViewerScreen } from "../src/viewer/viewer-screen";

const artifactId = "123e4567-e89b-42d3-a456-426614174000";
const alphaId = "223e4567-e89b-42d3-a456-426614174001";
const betaId = "323e4567-e89b-42d3-a456-426614174002";
const missingId = "423e4567-e89b-42d3-a456-426614174003";

const organization: ContextEnvelope["organization"] = { id: "local-org", name: "Local Organization" };
const now = Date.parse("2026-11-22T12:02:00.000Z");

function artifact(projectId: string | null = null): ArtifactDto {
  return {
    id: artifactId,
    creatorUserId: "local-user",
    organizationId: "local-org",
    projectId,
    accessType: "private",
    type: "general",
    filename: `${artifactId}.html`,
    name: "Launch notes",
    mimeType: "text/html",
    sizeBytes: 2048,
    createdAt: "2026-11-22T12:00:00.000Z",
    updatedAt: "2026-11-22T12:00:00.000Z",
    uploadedAt: "2026-11-22T12:00:00.000Z",
    viewerUrl: `http://localhost:3000/artifacts/${artifactId}`,
    contentUrl: `http://localhost:3001/api/v1/artifacts/${artifactId}/content`,
    shared: false,
    passwordProtected: false
  };
}

function project(
  id: string,
  name: string,
  repositoryProviderDomain: string | null = null,
  repositoryId: string | null = null
): ProjectDto {
  return {
    id,
    organizationId: "local-org",
    createdByUserId: "local-user",
    name,
    repositoryProviderDomain,
    repositoryId,
    createdAt: "2026-11-22T12:00:00.000Z",
    updatedAt: "2026-11-22T12:00:00.000Z"
  };
}

const projects = [
  project(alphaId, "Alpha", "github.com", "acme/alpha"),
  project(betaId, "Beta")
];

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

function render(node: ReactNode) {
  act(() => {
    root?.unmount();
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

async function flush() {
  for (let turn = 0; turn < 5; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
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

async function pressKey(element: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, ...options });
  await act(async () => {
    element.dispatchEvent(event);
  });
  await flush();
  return event;
}

function captureScrollIntoView() {
  const calls: Array<{ id: string; options?: ScrollIntoViewOptions | boolean }> = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function (
    this: HTMLElement,
    options?: ScrollIntoViewOptions | boolean
  ) {
    calls.push({ id: this.id, options });
  };
  return {
    calls,
    restore() {
      HTMLElement.prototype.scrollIntoView = original;
    }
  };
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find((button) => button.textContent?.trim() === name);
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`button ${name} missing`);
  }
  return found;
}

function menuItems(): string[] {
  return [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.replace(/\s+/g, " ").trim() ?? "");
}

async function openMenu(trigger: HTMLButtonElement) {
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

async function chooseMenuItem(name: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent?.replace(/\s+/g, " ").trim() === name
  );
  if (!item) {
    throw new Error(`menu item ${name} missing`);
  }
  await click(item);
}

async function selectProject(value: string) {
  const dialog = document.querySelector('[data-testid="artifact-project-dialog"]');
  const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
  if (!dialog || !control) {
    throw new Error("project select missing");
  }
  if (control.getAttribute("aria-expanded") !== "true") {
    await click(control);
  }
  const option = [...dialog.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (candidate) => candidate.dataset.value === value
  );
  if (!option) {
    throw new Error(`project option ${value} missing`);
  }
  await click(option);
}

function projectSelectTitle(): string | null {
  return document
    .querySelector('[data-testid="artifact-project-select"]')
    ?.getAttribute("title") ?? null;
}

function projectBadgeLabel(): string | undefined {
  return document.querySelector('[data-testid="artifact-project"]')?.textContent ?? undefined;
}

function stubProjectFetch(fail?: { message: string; status?: number; code?: string }) {
  const calls: Array<{ method: string; projectId: string | null }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "PATCH" || !url.includes(`/api/v1/artifacts/${artifactId}/project`)) {
      throw new Error(`unexpected ${method} ${url}`);
    }
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { projectId: string | null };
    calls.push({ method, projectId: parsed.projectId });
    if (fail) {
      return new Response(
        JSON.stringify({ error: { code: fail.code ?? "INVALID_REQUEST", message: fail.message } }),
        { status: fail.status ?? 400, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ artifact: { ...artifact(null), projectId: parsed.projectId } }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  });
  return calls;
}

function renderRow(
  item: ArtifactDto,
  options: {
    canShare?: boolean;
    projects?: readonly ProjectDto[];
    organization?: ContextEnvelope["organization"];
    onMove?: (artifact: ArtifactDto) => void;
  } = {}
): { container: HTMLElement; trigger: HTMLButtonElement; onProjectChanged: ReturnType<typeof vi.fn> } {
  const onProjectChanged = vi.fn();
  const container = render(
    <ArtifactCard
      artifact={item}
      now={now}
      canShare={options.canShare ?? true}
      organization={options.organization ?? organization}
      projects={options.projects ?? projects}
      onMove={options.onMove}
      onProjectChanged={onProjectChanged}
    />
  );
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
  if (!trigger) {
    throw new Error("row menu trigger missing");
  }
  return { container, trigger, onProjectChanged };
}

function renderViewer(
  item: ArtifactDto,
  options: { owner?: boolean; projects?: ProjectDto[] } = {}
): { container: HTMLElement; trigger: HTMLButtonElement } {
  const container = render(
    <ViewerScreen
      state={{
        status: "ready",
        artifact: item,
        owner: options.owner ?? true,
        organization,
        share: { shared: false, shareUrl: null, passwordProtected: false },
        projects: options.projects ?? projects
      }}
    />
  );
  const trigger = container.querySelector<HTMLButtonElement>('[data-testid="viewer-more-actions"]');
  if (!trigger) {
    throw new Error("viewer menu trigger missing");
  }
  return { container, trigger };
}

describe("artifact project linking", () => {
  it("links a library row to a project and updates its badge", async () => {
    const calls = stubProjectFetch();
    const { container, trigger, onProjectChanged } = renderRow(artifact(null));
    await openMenu(trigger);
    expect(menuItems()).toContain("Link to project");
    await chooseMenuItem("Link to project");

    const dialog = document.querySelector('[data-testid="artifact-project-dialog"]');
    expect(dialog?.textContent).toContain("Link to project");
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    expect(control?.getAttribute("aria-haspopup")).toBe("listbox");
    expect(control?.getAttribute("aria-expanded")).toBe("false");
    await click(control);
    expect(control?.getAttribute("aria-expanded")).toBe("true");
    const options = [...(dialog?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].map((option) =>
      [...option.querySelectorAll("span")]
        .map((span) => span.textContent?.trim())
        .filter(Boolean)
    );
    expect(options).toEqual([
      ["Unlinked"],
      ["Alpha", "github.com · acme/alpha"],
      ["Beta"]
    ]);
    expect(buttonNamed(dialog ?? document, "Link to project").disabled).toBe(true);

    await selectProject(alphaId);
    await click(buttonNamed(dialog ?? document, "Link to project"));
    expect(calls).toEqual([{ method: "PATCH", projectId: alphaId }]);
    expect(toast.success).toHaveBeenCalledWith("Linked to Alpha");
    expect(onProjectChanged).toHaveBeenCalledWith(
      expect.objectContaining({ id: artifactId, projectId: alphaId })
    );
    expect(projectBadgeLabel()).toBe("Alpha");
    const badge = container.querySelector('[data-testid="artifact-project"]');
    expect(badge?.getAttribute("data-project")).toBe(alphaId);
    expect(badge?.getAttribute("title")).toBe("Project: Alpha");
    expect(badge?.getAttribute("data-variant")).toBe("outline");
    expect(badge?.className).toContain("ft-project");
    expect(document.querySelector('[data-testid="artifact-project-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps the trigger compact while wrapping full labels and exposing a stable combobox name", async () => {
    stubProjectFetch();
    const longName = "A project name that is far too long for a narrow dialog";
    const repositoryId = "acme/a-repository-with-a-name-that-is-also-far-too-long";
    const repository = `github.com · ${repositoryId}`;
    const longLabel = `${longName} (${repository})`;
    const longProjects = [
      project(alphaId, longName, "github.com", repositoryId),
      project(betaId, "Beta")
    ];
    const { trigger } = renderRow(artifact(null), { projects: longProjects });
    await openMenu(trigger);
    await chooseMenuItem("Link to project");

    const dialog = document.querySelector<HTMLElement>('[data-testid="artifact-project-dialog"]');
    const label = dialog?.querySelector<HTMLLabelElement>("label");
    const field = dialog?.querySelector("label")?.parentElement;
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    if (!dialog || !label || !field || !control) {
      throw new Error("project dialog fields missing");
    }

    expect(field.className).toContain("grid");
    expect(field.className).toContain("w-full");
    expect(field.className).toContain("min-w-0");
    expect(field.className).toContain("max-w-full");
    expect(control.className).toContain("w-full");
    expect(control.className).toContain("min-w-0");
    expect(control.className).toContain("max-w-full");
    expect(control.getAttribute("role")).toBe("combobox");
    expect(control.getAttribute("aria-haspopup")).toBe("listbox");
    expect(control.getAttribute("aria-labelledby")).toBe(label.id);
    expect(control.getAttribute("aria-label")).toBeNull();
    expect(control.getAttribute("title")).toBe("Unlinked");

    await selectProject(alphaId);
    expect(control.getAttribute("title")).toBe(longLabel);
    expect(control.getAttribute("aria-labelledby")).toBe(label.id);
    expect(control.getAttribute("aria-label")).toBeNull();
    const selectedLines = [...control.querySelectorAll("span")];
    expect(selectedLines.map((span) => span.textContent?.trim())).toEqual([longName, repository]);
    expect(
      selectedLines.every(
        (span) =>
          span.className.includes("min-w-0") &&
          span.className.includes("max-w-full") &&
          span.className.includes("truncate")
      )
    ).toBe(true);
    expect(selectedLines[1]?.className).toContain("text-xs");

    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    const listbox = dialog.querySelector<HTMLElement>('[role="listbox"]');
    const option = dialog.querySelector<HTMLElement>(`[role="option"][data-value="${alphaId}"]`);
    if (!listbox || !option) {
      throw new Error("project options missing");
    }
    expect(listbox.className).toContain("w-full");
    expect(listbox.className).toContain("min-w-0");
    expect(listbox.className).toContain("max-w-full");
    expect(listbox.className).toContain("overflow-y-auto");
    expect(listbox.className).toContain("max-h-[min(20rem,calc(100dvh-2rem))]");
    expect(option.className).toContain("w-full");
    expect(option.className).toContain("min-w-0");
    expect(option.className).toContain("max-w-full");
    expect(option.getAttribute("title")).toBe(longLabel);
    expect(option.getAttribute("aria-label")).toBe(longLabel);
    const optionLines = [...option.querySelectorAll("span")];
    expect(optionLines.map((span) => span.textContent?.trim())).toEqual([longName, repository]);
    expect(
      optionLines.every(
        (span) =>
          span.className.includes("min-w-0") &&
          span.className.includes("max-w-full") &&
          span.className.includes("break-words") &&
          !span.className.includes("truncate")
      )
    ).toBe(true);
  });

  it("lets keyboard users move through and choose project options", async () => {
    stubProjectFetch();
    const { trigger } = renderRow(artifact(null));
    await openMenu(trigger);
    await chooseMenuItem("Link to project");

    const dialog = document.querySelector<HTMLElement>('[data-testid="artifact-project-dialog"]');
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    if (!dialog || !control) {
      throw new Error("project dialog fields missing");
    }
    expect(document.activeElement).toBe(control);

    act(() => {
      control.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(control.getAttribute("aria-expanded")).toBe("true");
    const listboxId = control.getAttribute("aria-controls");
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-0`);

    act(() => {
      control.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);

    act(() => {
      control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(control.getAttribute("title")).toBe("Alpha (github.com · acme/alpha)");
    expect(buttonNamed(dialog, "Link to project").disabled).toBe(false);
  });

  it("bounds the dialog and picker and reveals the active option", async () => {
    stubProjectFetch();
    const manyProjects = Array.from({ length: 30 }, (_, index) =>
      project(`project-${index}`, `Project ${index}`)
    );
    const { trigger } = renderRow(artifact(null), { projects: manyProjects });
    await openMenu(trigger);
    await chooseMenuItem("Link to project");

    const dialog = document.querySelector<HTMLElement>('[data-testid="artifact-project-dialog"]');
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    if (!dialog || !control) {
      throw new Error("project dialog fields missing");
    }
    expect(dialog.className).toContain("max-h-[min(40rem,calc(100dvh-2rem))]");
    expect(dialog.className).toContain("overflow-y-auto");

    const scroll = captureScrollIntoView();
    try {
      await click(control);
      const listboxId = control.getAttribute("aria-controls");
      const listbox = dialog.querySelector<HTMLElement>('[role="listbox"]');
      expect(control.getAttribute("aria-expanded")).toBe("true");
      expect(listbox?.className).toContain("overflow-y-auto");
      expect(listbox?.className).toContain("max-h-[min(20rem,calc(100dvh-2rem))]");
      expect(scroll.calls.at(-1)).toEqual({
        id: `${listboxId}-option-0`,
        options: { block: "nearest" }
      });

      await pressKey(control, "ArrowDown");
      expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);
      expect(scroll.calls.at(-1)).toEqual({
        id: `${listboxId}-option-1`,
        options: { block: "nearest" }
      });
    } finally {
      scroll.restore();
    }
  });

  it("restores prefix type-ahead, commits the active choice on Tab, and marks active rows distinctly", async () => {
    stubProjectFetch();
    const prefixProjects = [
      project(alphaId, "Alpha", "github.com", "acme/alpha"),
      project(betaId, "Alpine")
    ];
    const { trigger } = renderRow(artifact(null), { projects: prefixProjects });
    await openMenu(trigger);
    await chooseMenuItem("Link to project");

    const dialog = document.querySelector<HTMLElement>('[data-testid="artifact-project-dialog"]');
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    if (!dialog || !control) {
      throw new Error("project dialog fields missing");
    }
    const listboxId = control.getAttribute("aria-controls");

    await pressKey(control, "a");
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);
    expect(document.activeElement).toBe(control);

    await pressKey(control, "l");
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);

    await pressKey(control, "p");
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);
    expect(document.activeElement).toBe(control);

    await pressKey(control, "i");
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-2`);
    expect(document.activeElement).toBe(control);

    const selectedOption = dialog.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    const activeOption = dialog.querySelector<HTMLElement>('[role="option"][data-active="true"]');
    if (!selectedOption || !activeOption) {
      throw new Error("project options missing");
    }
    expect(selectedOption.dataset.value).toBe("");
    expect(activeOption.dataset.value).toBe(betaId);
    expect(selectedOption.className).toContain("aria-selected:bg-lilac");
    expect(activeOption.className).toContain("data-[active=true]:outline-peri-d");
    expect(activeOption.className).not.toContain("data-[active=true]:bg-lilac");

    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true });
    const tabPreventDefault = vi.spyOn(tabEvent, "preventDefault");
    await act(async () => {
      control.dispatchEvent(tabEvent);
    });
    await flush();
    expect(tabPreventDefault).not.toHaveBeenCalled();
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(control.getAttribute("title")).toBe("Alpine");
  });

  it("dismisses the picker outside the field or when focus leaves, and closes only the picker on Escape", async () => {
    stubProjectFetch();
    const { trigger } = renderRow(artifact(null));
    await openMenu(trigger);
    await chooseMenuItem("Link to project");

    const dialog = document.querySelector<HTMLElement>('[data-testid="artifact-project-dialog"]');
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    if (!dialog || !control) {
      throw new Error("project dialog fields missing");
    }

    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    const heading = dialog.querySelector<HTMLElement>("h2");
    if (!heading) {
      throw new Error("dialog heading missing");
    }
    await click(heading);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(dialog.isConnected).toBe(true);

    act(() => control.focus());
    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    const overlay = dialog.parentElement;
    if (!overlay) {
      throw new Error("dialog overlay missing");
    }
    await act(async () => {
      overlay.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    await flush();
    expect(control.getAttribute("aria-expanded")).toBe("false");

    act(() => control.focus());
    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    const cancel = buttonNamed(dialog, "Cancel");
    act(() => cancel.focus());
    await flush();
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(cancel);

    act(() => control.focus());
    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    const listboxId = control.getAttribute("aria-controls");
    await pressKey(control, "ArrowDown");
    expect(control.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);
    expect(document.activeElement).toBe(control);

    const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    const escapePreventDefault = vi.spyOn(escapeEvent, "preventDefault");
    await act(async () => {
      control.dispatchEvent(escapeEvent);
    });
    await flush();
    expect(escapePreventDefault).toHaveBeenCalled();
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(dialog.isConnected).toBe(true);
    expect(document.activeElement).toBe(control);

    await pressKey(control, "Escape");
    expect(document.querySelector('[data-testid="artifact-project-dialog"]')).toBeNull();
  });

  it("closes the picker on save and blocks selection changes while pending", async () => {
    const calls: Array<string | null> = [];
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { projectId: string | null };
      calls.push(parsed.projectId);
      return new Promise<Response>(() => {});
    });

    const { trigger } = renderRow(artifact(null));
    await openMenu(trigger);
    await chooseMenuItem("Link to project");
    await selectProject(alphaId);

    const dialog = document.querySelector<HTMLElement>('[data-testid="artifact-project-dialog"]');
    const control = dialog?.querySelector<HTMLButtonElement>('[data-testid="artifact-project-select"]');
    if (!dialog || !control) {
      throw new Error("project dialog fields missing");
    }
    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    await click(buttonNamed(dialog, "Link to project"));

    expect(calls).toEqual([alphaId]);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(dialog.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);
    expect(buttonNamed(dialog, "Saving…").disabled).toBe(true);

    await click(control);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    const betaOption = dialog.querySelector<HTMLElement>(`[role="option"][data-value="${betaId}"]`);
    if (!betaOption) {
      throw new Error("project option missing");
    }
    await click(betaOption);
    await pressKey(control, "Enter");
    expect(control.getAttribute("title")).toBe("Alpha (github.com · acme/alpha)");
    expect(buttonNamed(dialog, "Saving…").disabled).toBe(true);
  });

  it("builds project choices only while the dialog is open", async () => {
    let reads = 0;
    const trackedProjects = projects.map((source) => {
      const tracked = { ...source };
      Object.defineProperties(tracked, {
        name: {
          enumerable: true,
          get: () => {
            reads += 1;
            return source.name;
          }
        },
        repositoryProviderDomain: {
          enumerable: true,
          get: () => {
            reads += 1;
            return source.repositoryProviderDomain;
          }
        },
        repositoryId: {
          enumerable: true,
          get: () => {
            reads += 1;
            return source.repositoryId;
          }
        }
      });
      return tracked;
    });

    const { trigger } = renderRow(artifact(null), { projects: trackedProjects });
    expect(reads).toBe(0);
    await openMenu(trigger);
    await chooseMenuItem("Link to project");
    expect(reads).toBeGreaterThan(0);
  });

  it("changes and clears a library row's project from the row menu", async () => {
    const calls = stubProjectFetch();
    const { container, trigger, onProjectChanged } = renderRow(artifact(alphaId), {
      projects: projects
    });
    await openMenu(trigger);
    expect(menuItems()).toContain("Change project");
    await chooseMenuItem("Change project");

    let dialog = document.querySelector('[data-testid="artifact-project-dialog"]');
    expect(projectSelectTitle()).toBe("Alpha (github.com · acme/alpha)");
    expect(buttonNamed(dialog ?? document, "Change project").disabled).toBe(true);
    await selectProject(betaId);
    await click(buttonNamed(dialog ?? document, "Change project"));
    expect(calls).toEqual([{ method: "PATCH", projectId: betaId }]);
    expect(toast.success).toHaveBeenCalledWith("Changed to Beta");
    expect(projectBadgeLabel()).toBe("Beta");
    expect(onProjectChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: artifactId, projectId: betaId })
    );
    expect(document.activeElement).toBe(trigger);

    await openMenu(trigger);
    expect(menuItems()).toContain("Change project");
    await chooseMenuItem("Change project");
    dialog = document.querySelector('[data-testid="artifact-project-dialog"]');
    expect(projectSelectTitle()).toBe("Beta");
    await selectProject("");
    await click(buttonNamed(dialog ?? document, "Unlink"));
    expect(calls).toEqual([
      { method: "PATCH", projectId: betaId },
      { method: "PATCH", projectId: null }
    ]);
    expect(toast.success).toHaveBeenCalledWith("Unlinked from Beta");
    expect(projectBadgeLabel()).toBeUndefined();
    expect(onProjectChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: artifactId, projectId: null })
    );
    expect(document.activeElement).toBe(trigger);
    expect(container.querySelector('[data-testid="artifact-project-dialog"]')).toBeNull();
  });

  it("changes and unlinks a project from the viewer menu", async () => {
    const calls = stubProjectFetch();
    const { container, trigger } = renderViewer(artifact(alphaId));

    await openMenu(trigger);
    expect(menuItems()).toContain("Change project");
    await chooseMenuItem("Change project");
    const dialog = document.querySelector('[data-testid="artifact-project-dialog"]');
    expect(projectSelectTitle()).toBe("Alpha (github.com · acme/alpha)");
    await selectProject(betaId);
    await click(buttonNamed(dialog ?? document, "Change project"));
    expect(calls).toEqual([{ method: "PATCH", projectId: betaId }]);
    expect(toast.success).toHaveBeenCalledWith("Changed to Beta");
    expect(projectBadgeLabel()).toBe("Beta");
    const badge = container.querySelector('[data-testid="artifact-project"]');
    expect(badge?.getAttribute("data-project")).toBe(betaId);
    expect(badge?.getAttribute("title")).toBe("Project: Beta");
    expect(badge?.getAttribute("data-variant")).toBeNull();
    expect(badge?.className).toContain("bg-lilac");
    expect(badge?.className).toContain("rounded-md");
    expect(document.activeElement).toBe(trigger);

    await openMenu(trigger);
    await chooseMenuItem("Change project");
    await selectProject("");
    await click(buttonNamed(document.querySelector('[data-testid="artifact-project-dialog"]') ?? document, "Unlink"));
    expect(calls).toEqual([
      { method: "PATCH", projectId: betaId },
      { method: "PATCH", projectId: null }
    ]);
    expect(toast.success).toHaveBeenCalledWith("Unlinked from Beta");
    expect(projectBadgeLabel()).toBeUndefined();
    expect(document.activeElement).toBe(trigger);
  });

  it("clears a library row's project when organization sharing moves it into the active organization", async () => {
    const calls: Array<{ method: string; organizationId: string }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/context")) {
        return new Response(
          JSON.stringify({
            user: { id: "local-user", name: "Local User" },
            organization
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (init?.method !== "PATCH" || !url.includes(`/api/v1/artifacts/${artifactId}`)) {
        throw new Error(`unexpected ${init?.method ?? "GET"} ${url}`);
      }
      const body = JSON.parse(String(init.body)) as { accessType: string; organizationId: string };
      calls.push({ method: init.method, organizationId: body.organizationId });
      return new Response(
        JSON.stringify({
          artifact: {
            ...artifact(null),
            accessType: body.accessType,
            organizationId: body.organizationId,
            projectId: null
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const onMove = vi.fn();
    const moved = { ...artifact(alphaId), organizationId: "source-org" };
    const { container, trigger } = renderRow(moved, { projects: projects, onMove });
    expect(projectBadgeLabel()).toBe("Alpha");

    await openMenu(trigger);
    await chooseMenuItem("Share with Local Organization");
    const dialog = document.querySelector('[data-testid="org-share-dialog"]');
    await click(buttonNamed(dialog ?? document, "Share with Local Organization"));

    expect(calls).toEqual([{ method: "PATCH", organizationId: organization.id }]);
    expect(toast.success).toHaveBeenCalledWith("Shared with ⁨Local Organization⁩");
    expect(container.querySelector('[data-testid="artifact-project"]')).toBeNull();
    expect(onMove).toHaveBeenCalledWith(
      expect.objectContaining({
        id: artifactId,
        accessType: "org_shared",
        organizationId: organization.id,
        projectId: null
      })
    );
  });

  it("keeps project actions away from readers and shows API errors inside the dialog", async () => {
    const calls = stubProjectFetch({
      message: "Project was not found.",
      status: 404,
      code: "PROJECT_NOT_FOUND"
    });
    const readerContainer = renderViewer(artifact(alphaId), { owner: false }).container;
    const readerTrigger = readerContainer.querySelector<HTMLButtonElement>('[data-testid="viewer-more-actions"]');
    if (!readerTrigger) {
      throw new Error("viewer menu trigger missing");
    }
    await openMenu(readerTrigger);
    expect(menuItems()).not.toContain("Link to project");
    expect(menuItems()).not.toContain("Change project");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";

    const readerRow = renderRow(artifact(alphaId), { canShare: false });
    await openMenu(readerRow.trigger);
    expect(menuItems()).toEqual(["Copy ID"]);

    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";

    const { trigger } = renderRow(artifact(null));
    await openMenu(trigger);
    await chooseMenuItem("Link to project");
    await selectProject(alphaId);
    await click(buttonNamed(document.querySelector('[data-testid="artifact-project-dialog"]') ?? document, "Link to project"));
    expect(calls).toEqual([{ method: "PATCH", projectId: alphaId }]);
    expect(toast.success).not.toHaveBeenCalled();
    const dialog = document.querySelector('[data-testid="artifact-project-dialog"]');
    expect(dialog?.querySelector('[role="alert"]')?.textContent).toBe("Project was not found.");
    expect(document.querySelector('[data-testid="artifact-project-dialog"]')).toBeTruthy();
  });

  it("falls back to the short project id when the project name is unavailable", () => {
    stubProjectFetch();
    renderViewer(artifact(missingId), { projects: projects });
    const badge = document.querySelector('[data-testid="artifact-project"]');
    expect(badge?.textContent).toBe(missingId.slice(0, 8));
    expect(badge?.getAttribute("title")).toBe(missingId);
    expect(badge?.getAttribute("data-project")).toBe(missingId);
  });

  it("restores focus to the current filter tab when a project edit removes the row from the filtered list", async () => {
    stubProjectFetch();
    const container = render(
      <LibraryScreen
        state={{
          status: "ready",
          view: "mine",
          context: { user: { id: "local-user", name: "Local User" }, organization },
          items: [artifact(alphaId)],
          projects,
          filter: alphaId
        }}
      />
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    if (!trigger) throw new Error("row menu trigger missing");
    await openMenu(trigger);
    await chooseMenuItem("Change project");
    await selectProject(betaId);
    await click(buttonNamed(document.querySelector('[data-testid="artifact-project-dialog"]') ?? document, "Change project"));
    await flush();

    expect(container.querySelector('[data-testid="artifact-access"]')).toBeNull();
    const currentFilter = document.querySelector<HTMLElement>(
      'nav[aria-label="Filter artifacts by project"] [aria-current="page"]'
    );
    expect(currentFilter?.textContent).toContain("Alpha");
    expect(document.activeElement).toBe(currentFilter);
    expect(document.querySelector('[data-testid="artifact-project-dialog"]')).toBeNull();
  });

  it("announces an empty organization filter and restores focus after removing its last row", async () => {
    stubProjectFetch();
    const container = render(
      <LibraryScreen
        state={{
          status: "ready",
          view: "org",
          context: { user: { id: "local-user", name: "Local User" }, organization },
          items: [{ ...artifact(alphaId), accessType: "org_shared" }],
          projects,
          filter: alphaId
        }}
      />
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    if (!trigger) throw new Error("row menu trigger missing");
    await openMenu(trigger);
    await chooseMenuItem("Change project");
    await selectProject(betaId);
    await click(buttonNamed(document.querySelector('[data-testid="artifact-project-dialog"]') ?? document, "Change project"));
    await flush();

    expect(container.querySelector("ul")).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("No artifacts linked to Alpha.");
    const currentFilter = document.querySelector<HTMLElement>(
      'nav[aria-label="Filter artifacts by project"] [aria-current="page"]'
    );
    expect(currentFilter?.textContent).toContain("Alpha");
    expect(document.activeElement).toBe(currentFilter);
  });
});
