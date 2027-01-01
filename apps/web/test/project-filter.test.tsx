/** @vitest-environment happy-dom */
import { act } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactDto, ContextEnvelope, ProjectDto } from "@factrove/contracts";
import { createWebClient } from "../src/api/client";
import { LibraryScreen } from "../src/library/library-screen";
import { loadLibrary } from "../src/library/load-library";
import { filterArtifactsByProject, libraryProjectFilterFromParam } from "../src/library/project-filter";
import { ProjectFilterTabs } from "../src/library/project-filter-tabs";
import { SharedSwitchProvider } from "../src/library/shared-switch";

const context: ContextEnvelope = {
  user: { id: "local-user", name: "Local User" },
  organization: { id: "local-org", name: "Local Organization" }
};

const alphaArtifactId = "123e4567-e89b-42d3-a456-426614174000";
const betaArtifactId = "123e4567-e89b-42d3-a456-426614174001";
const unlinkedArtifactId = "123e4567-e89b-42d3-a456-426614174002";
const alphaProjectId = "223e4567-e89b-42d3-a456-426614174020";
const betaProjectId = "323e4567-e89b-42d3-a456-426614174021";
const unknownProjectId = "423e4567-e89b-42d3-a456-426614174022";

function artifact(id: string, name: string, projectId: string | null): ArtifactDto {
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    projectId,
    accessType: "private",
    type: "general",
    filename: `${id}.html`,
    name,
    mimeType: "text/html",
    sizeBytes: 2048,
    createdAt: "2026-11-22T12:00:00.000Z",
    updatedAt: "2026-11-22T12:00:00.000Z",
    uploadedAt: "2026-11-22T12:00:00.000Z",
    viewerUrl: `http://localhost:3000/artifacts/${id}`,
    contentUrl: `http://localhost:3001/api/v1/artifacts/${id}/content`,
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

const items = [
  artifact(alphaArtifactId, "Alpha notes", alphaProjectId),
  artifact(betaArtifactId, "Beta notes", betaProjectId),
  artifact(unlinkedArtifactId, "Loose notes", null)
];
const projects = [
  project(alphaProjectId, "Alpha", "github.com", "acme/alpha"),
  project(betaProjectId, "Beta")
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
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function loadFiltered(
  filter: "all" | "unlinked" | string,
  options: {
    view?: "mine" | "org";
    projectsFail?: boolean;
    filterUnavailable?: boolean;
    projects?: ProjectDto[];
  } = {}
) {
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.cache).toBe("no-store");
    const url = String(input);
    urls.push(url);
    if (url.endsWith("/context")) return jsonResponse(context);
    if (url.includes("state=deletion_pending")) return jsonResponse({ items: [] });
    if (url.endsWith("/projects")) {
      return options.projectsFail
        ? jsonResponse({ error: { code: "STORAGE_UNAVAILABLE", message: "Projects are unavailable" } }, 503)
        : jsonResponse({ items: options.projects ?? projects });
    }
    const query = new URL(url).searchParams.get("projectId") ?? "";
    if (options.filterUnavailable && query !== "") {
      return jsonResponse({ error: { code: "PROJECT_NOT_FOUND", message: "Project was not found." } }, 404);
    }
    const list = query ? items.filter((item) => item.projectId === query) : items;
    return jsonResponse({ items: list });
  }) as typeof fetch;
  const client = createWebClient({ baseUrl: "http://localhost:3001", fetch: fetchImpl });
  const state = await loadLibrary(client, options.view ?? "mine", filter);
  return { state, urls };
}

function filterLabelHtml(html: string): string {
  return html.match(/<label\b[^>]*>Project<\/label>/)?.[0] ?? "";
}

function filterTriggerHtml(html: string): string {
  return html.match(/<button\b[^>]*data-testid="library-project-filter"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
}

function expectProjectFilter(html: string, choice: string) {
  const label = filterLabelHtml(html);
  const trigger = filterTriggerHtml(html);
  expect(label).not.toBe("");
  expect(trigger).not.toBe("");
  expect(trigger).toContain('role="combobox"');
  expect(trigger).toContain(`>${choice}</span>`);
  const labelId = label.match(/\bid="([^"]+)"/)?.[1] ?? "";
  const triggerId = trigger.match(/\bid="([^"]+)"/)?.[1] ?? "";
  expect(labelId).not.toBe("");
  expect(triggerId).not.toBe("");
  expect(trigger).toContain(`aria-labelledby="${labelId}"`);
  expect(label).toContain(`for="${triggerId}"`);
  expect(label).toContain("min-w-0");
  expect(label).toContain("max-w-full");
  expect(trigger).toContain("w-full");
  expect(trigger).toContain("min-w-0");
  expect(trigger).toContain("max-w-full");
  const triggerControl = trigger.match(/<button\b[^>]*>/)?.[0] ?? "";
  expect(triggerControl).toContain("truncate");
  expect(triggerControl).toContain("*:data-[slot=select-value]:min-w-0");
  expect(triggerControl).toContain("*:data-[slot=select-value]:max-w-full");
  expect(triggerControl).toContain("*:data-[slot=select-value]:truncate");
  expect(triggerControl).not.toContain("whitespace-normal");
}

async function renderFilterControl({
  view = "mine",
  filter = "all",
  on = false,
  filterProjects = projects
}: {
  view?: "mine" | "org";
  filter?: "all" | "unlinked" | string;
  on?: boolean;
  filterProjects?: readonly ProjectDto[];
} = {}) {
  act(() => {
    root?.unmount();
  });
  document.body.innerHTML = "";
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <SharedSwitchProvider initial={on} filter={filter}>
        <ProjectFilterTabs view={view} filter={filter} projects={filterProjects} />
      </SharedSwitchProvider>
    );
  });
  return container;
}

function filterTrigger(container: HTMLElement): HTMLButtonElement {
  const trigger = container.querySelector<HTMLButtonElement>('[data-testid="library-project-filter"]');
  if (!trigger) {
    throw new Error("project filter trigger missing");
  }
  return trigger;
}

async function openFilterSelect(container: HTMLElement): Promise<HTMLButtonElement> {
  const trigger = filterTrigger(container);
  await act(async () => {
    trigger.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return trigger;
}

function filterOptions(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

function optionNamed(name: string): HTMLElement {
  const option = filterOptions().find((item) => item.textContent?.trim() === name);
  if (!option) {
    throw new Error(`project filter option ${name} missing`);
  }
  return option;
}

describe("library project filtering", () => {
  it("lists every artifact by default and shows All projects as the selected filter", async () => {
    const { state, urls } = await loadFiltered("all");
    expect(urls).toContain("http://localhost:3001/api/v1/artifacts?view=mine");
    expect(urls.some((url) => url.includes("projectId"))).toBe(false);
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.filter).toBe("all");
    expect(state.items).toEqual(items);
    expect(state.projects).toEqual(projects);

    const html = renderToStaticMarkup(<LibraryScreen state={state} />);
    expect(html).toContain(">Alpha notes</a>");
    expect(html).toContain(">Beta notes</a>");
    expect(html).toContain(">Loose notes</a>");
    expectProjectFilter(html, "All projects");
    expect(html).toContain('data-testid="artifact-project"');
    expect(html).toContain(">Alpha</span>");
  });

  it("keeps only unlinked artifacts when that filter is selected", async () => {
    const { state, urls } = await loadFiltered("unlinked");
    expect(urls).toContain("http://localhost:3001/api/v1/artifacts?view=mine");
    expect(urls.some((url) => url.includes("projectId"))).toBe(false);
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.filter).toBe("unlinked");
    expect(state.items.map((item) => item.id)).toEqual([unlinkedArtifactId]);

    const html = renderToStaticMarkup(<LibraryScreen state={state} />);
    expect(html).toContain(">Loose notes</a>");
    expect(html).not.toContain(">Alpha notes</a>");
    expect(html).not.toContain(">Beta notes</a>");
    expectProjectFilter(html, "Unlinked");
  });

  it("asks the API for one project in both views and keeps only its artifacts", async () => {
    const mine = await loadFiltered(alphaProjectId, { view: "mine" });
    expect(mine.urls).toContain(`http://localhost:3001/api/v1/artifacts?view=mine&projectId=${alphaProjectId}`);
    expect(mine.state.status).toBe("ready");
    if (mine.state.status !== "ready") return;
    expect(mine.state.filter).toBe(alphaProjectId);
    expect(mine.state.items.map((item) => item.id)).toEqual([alphaArtifactId]);

    const mineHtml = renderToStaticMarkup(<LibraryScreen state={mine.state} />);
    expect(mineHtml).toContain(">Alpha notes</a>");
    expect(mineHtml).not.toContain(">Beta notes</a>");
    expect(mineHtml).not.toContain(">Loose notes</a>");
    expectProjectFilter(mineHtml, "Alpha");

    const org = await loadFiltered(alphaProjectId, { view: "org" });
    expect(org.urls).toContain(`http://localhost:3001/api/v1/artifacts?view=org&projectId=${alphaProjectId}`);
    expect(org.state.status).toBe("ready");
    if (org.state.status !== "ready") return;
    expect(org.state.items.map((item) => item.id)).toEqual([alphaArtifactId]);
    const orgHtml = renderToStaticMarkup(<LibraryScreen state={org.state} />);
    expectProjectFilter(orgHtml, "Alpha");
  });

  it("shows Current project when the filtered project is not in the projects list", async () => {
    const { state } = await loadFiltered(alphaProjectId, { projectsFail: true });
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.projects).toEqual([]);
    expect(state.filter).toBe(alphaProjectId);
    expect(state.items.map((item) => item.id)).toEqual([alphaArtifactId]);

    const html = renderToStaticMarkup(<LibraryScreen state={state} />);
    expectProjectFilter(html, "Current project");
    expect(html).toContain(alphaProjectId.slice(0, 8));
    expect(html).toContain(`title="${alphaProjectId}"`);
  });

  it("falls back to all artifacts when the selected project filter is unavailable", async () => {
    for (const [view, filter] of [
      ["mine", unknownProjectId],
      ["org", alphaProjectId],
    ] as const) {
      const { state, urls } = await loadFiltered(filter, { view, filterUnavailable: true });
      expect(urls.some((url) => url.includes(`projectId=${filter}`))).toBe(true);
      expect(urls).toContain(`http://localhost:3001/api/v1/artifacts?view=${view}`);
      expect(state.status).toBe("ready");
      if (state.status !== "ready") continue;
      expect(state.filter).toBe("all");
      expect(state.filterUnavailable).toBe(filter);
      expect(state.items).toEqual(items);

      const html = renderToStaticMarkup(<LibraryScreen state={state} />);
      expect(html).toContain("That project filter is unavailable. Showing all artifacts instead.");
      expectProjectFilter(html, "All projects");
      expect(filterTriggerHtml(html)).not.toContain(filter);
      expect(html).toContain(">Alpha notes</a>");
      expect(html).toContain(">Beta notes</a>");
      expect(html).toContain(">Loose notes</a>");
    }
  });

  it("shows Current project for an unknown filter and hides it when the project is known", () => {
    const unknown = renderToStaticMarkup(
      <SharedSwitchProvider initial={false} filter={unknownProjectId}>
        <ProjectFilterTabs view="mine" filter={unknownProjectId} projects={projects} />
      </SharedSwitchProvider>
    );
    expectProjectFilter(unknown, "Current project");
    expect(filterTriggerHtml(unknown)).not.toContain(">All projects</span>");

    const known = renderToStaticMarkup(
      <SharedSwitchProvider initial={false} filter={alphaProjectId}>
        <ProjectFilterTabs view="mine" filter={alphaProjectId} projects={projects} />
      </SharedSwitchProvider>
    );
    expectProjectFilter(known, "Alpha");
    expect(filterTriggerHtml(known)).not.toContain("Current project");
  });

  it("names the filtered empty state for known projects and falls back for unknown ones", () => {
    const emptyKnown = renderToStaticMarkup(
      <LibraryScreen
        state={{ status: "empty", view: "mine", context, projects, filter: alphaProjectId }}
      />
    );
    expect(emptyKnown).toContain("No artifacts linked to Alpha.");
    expectProjectFilter(emptyKnown, "Alpha");
    expect(filterTriggerHtml(emptyKnown)).not.toContain("Current project");

    const emptyUnknown = renderToStaticMarkup(
      <LibraryScreen
        state={{ status: "empty", view: "mine", context, projects, filter: unknownProjectId }}
      />
    );
    expect(emptyUnknown).toContain("No artifacts linked to this project.");
    expectProjectFilter(emptyUnknown, "Current project");

    const emptyUnlinked = renderToStaticMarkup(
      <LibraryScreen
        state={{ status: "empty", view: "mine", context, projects, filter: "unlinked" }}
      />
    );
    expect(emptyUnlinked).toContain("No unlinked artifacts.");
    expectProjectFilter(emptyUnlinked, "Unlinked");
  });

  it("parses the project query parameter and applies the same filter to artifacts", () => {
    expect(libraryProjectFilterFromParam(undefined)).toBe("all");
    expect(libraryProjectFilterFromParam("")).toBe("all");
    expect(libraryProjectFilterFromParam("all")).toBe("all");
    expect(libraryProjectFilterFromParam("unlinked")).toBe("unlinked");
    expect(libraryProjectFilterFromParam(alphaProjectId)).toBe(alphaProjectId);
    expect(libraryProjectFilterFromParam(unknownProjectId)).toBe(unknownProjectId);
    expect(libraryProjectFilterFromParam("not-a-project")).toBe("all");
    expect(libraryProjectFilterFromParam([alphaProjectId, betaProjectId])).toBe(alphaProjectId);
    expect(libraryProjectFilterFromParam(["unlinked", alphaProjectId])).toBe("unlinked");

    expect(filterArtifactsByProject(items, "all")).toEqual(items);
    expect(filterArtifactsByProject(items, "unlinked").map((item) => item.id)).toEqual([unlinkedArtifactId]);
    expect(filterArtifactsByProject(items, alphaProjectId).map((item) => item.id)).toEqual([alphaArtifactId]);
  });

  it("canonicalizes an uppercase bookmarked project UUID before querying and filtering", async () => {
    const filter = libraryProjectFilterFromParam(alphaProjectId.toUpperCase());
    expect(filter).toBe(alphaProjectId);
    expect(filterArtifactsByProject(items, filter).map((item) => item.id)).toEqual([alphaArtifactId]);

    const { state, urls } = await loadFiltered(filter);
    expect(urls).toContain(
      `http://localhost:3001/api/v1/artifacts?view=mine&projectId=${alphaProjectId}`
    );
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.filter).toBe(alphaProjectId);
    expect(state.items.map((item) => item.id)).toEqual([alphaArtifactId]);

    const html = renderToStaticMarkup(<LibraryScreen state={state} />);
    expectProjectFilter(html, "Alpha");
    expect(html).toContain(">Alpha notes</a>");
    expect(html).not.toContain(">Beta notes</a>");
  });

  it("labels the Select above the trigger and keeps its controls within narrow layouts", () => {
    for (const view of ["mine", "org"] as const) {
      for (const filter of ["all", "unlinked", alphaProjectId, unknownProjectId] as const) {
        const choice = filter === "all"
          ? "All projects"
          : filter === "unlinked"
            ? "Unlinked"
            : filter === alphaProjectId
              ? "Alpha"
              : "Current project";
        const html = renderToStaticMarkup(
          <SharedSwitchProvider initial={false} filter={filter}>
            <ProjectFilterTabs view={view} filter={filter} projects={projects} />
          </SharedSwitchProvider>
        );
        expectProjectFilter(html, choice);
        expect(html, `${view}/${filter}`).toContain(
          "mt-6 flex w-full min-w-0 max-w-full flex-col gap-1"
        );
        expect(
          html.indexOf(">Project</label>"),
          `${view}/${filter}`
        ).toBeLessThan(html.indexOf('data-testid="library-project-filter"'));
      }
    }
  });

  it("renders grouped options, marks the current project, and opens from the keyboard", async () => {
    const container = await renderFilterControl({ filter: alphaProjectId });
    const trigger = filterTrigger(container);
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
    expect(listbox).not.toBeNull();
    expect(listbox?.className).toContain("overflow-x-hidden");
    expect(listbox?.className).toContain("overflow-y-auto");
    expect(listbox?.getAttribute("data-align-trigger")).toBe("false");
    expect(listbox?.className).toContain("min-w-[var(--radix-select-trigger-width)]");
    expect(listbox?.className).toContain("max-w-[min(28rem,calc(100vw-2rem))]");
    expect(listbox?.className).toContain("max-h-[min(var(--radix-select-content-available-height),calc(100dvh-2rem))]!");
    expect(listbox?.querySelector('[data-slot="select-separator"]')).not.toBeNull();

    const [scopeGroup, group] = [...(listbox?.querySelectorAll<HTMLElement>('[role="group"]') ?? [])];
    expect(scopeGroup?.getAttribute("aria-label")).toBe("Library scope");
    expect(scopeGroup?.hasAttribute("aria-labelledby")).toBe(false);
    expect([...(scopeGroup?.querySelectorAll('[role="option"]') ?? [])].map((option) => option.textContent?.trim()))
      .toEqual(["All projects", "Unlinked"]);
    const label = group?.querySelector<HTMLElement>('[data-slot="select-label"]');
    expect(label?.textContent?.trim()).toBe("Projects");
    expect(group?.getAttribute("aria-labelledby")).toBe(label?.id);

    const options = filterOptions();
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      "All projects",
      "Unlinked",
      "Alpha",
      "Beta"
    ]);
    expect(
      options.filter((option) => option.getAttribute("data-state") === "checked")
        .map((option) => option.textContent?.trim())
    ).toEqual(["Alpha"]);
    const alphaOption = optionNamed("Alpha");
    expect(alphaOption.className).toContain("min-w-0");
    expect(alphaOption.className).toContain("max-w-full");
    expect(alphaOption.className).toContain("h-auto");
    expect(alphaOption.className).toContain("whitespace-normal");
    expect(alphaOption.className).toContain("break-words");
    expect(alphaOption.className).toContain("wrap-anywhere");
    expect(alphaOption.className).toContain("*:[span]:last:min-w-0");
    expect(alphaOption.className).toContain("*:[span]:last:max-w-full");
    expect(alphaOption.className).toContain("*:[span]:last:h-auto");
    expect(alphaOption.className).toContain("*:[span]:last:whitespace-normal");
    expect(alphaOption.className).toContain("*:[span]:last:break-words");
    expect(alphaOption.className).toContain("*:[span]:last:wrap-anywhere");
    expect(alphaOption.className).not.toContain("truncate");
    expect(alphaOption.className).toContain("in-data-keyboard:focus:outline-2");
    expect(alphaOption.className).toContain("in-data-keyboard:focus:-outline-offset-2");
    expect(alphaOption.className).not.toContain("data-[highlighted]:outline");
    expect(label?.className).not.toContain("outline");
  });

  it("marks the open list for the focus outline only while the keyboard is in use", async () => {
    const container = await renderFilterControl();
    await openFilterSelect(container);
    const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
    if (!listbox) throw new Error("project filter listbox missing");
    expect(listbox.hasAttribute("data-keyboard")).toBe(false);
    await act(async () => {
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(listbox.hasAttribute("data-keyboard")).toBe(true);
    await act(async () => {
      listbox.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true }));
    });
    expect(listbox.hasAttribute("data-keyboard")).toBe(false);
  });

  it("does not navigate when typing on the closed filter trigger", async () => {
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    try {
      const filterProjects = [
        project(alphaProjectId, "Alpha"),
        project(betaProjectId, "Alpine")
      ];
      const container = await renderFilterControl({ filter: "all", filterProjects });
      const trigger = filterTrigger(container);
      await act(async () => {
        trigger.focus();
        for (const key of "Alpine") {
          trigger.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        }
      });
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      expect(assigned).not.toHaveBeenCalled();
    } finally {
      assigned.mockRestore();
    }
  });

  it("keeps typeahead in the open list and navigates when the highlighted option is selected", async () => {
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    try {
      const filterProjects = [
        project(alphaProjectId, "Alpha"),
        project(betaProjectId, "Alpine")
      ];
      const container = await renderFilterControl({ filter: "all", filterProjects });
      await openFilterSelect(container);
      const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
      if (!listbox) throw new Error("project filter listbox missing");
      for (const key of "Alpine") {
        await act(async () => {
          listbox.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
      const highlighted = document.activeElement as HTMLElement | null;
      expect(highlighted?.textContent?.trim()).toBe("Alpine");
      expect(highlighted?.getAttribute("data-highlighted")).toBe("");
      await act(async () => {
        highlighted?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(assigned).toHaveBeenCalledWith(`/?project=${betaProjectId}`);
    } finally {
      assigned.mockRestore();
    }
  });

  it("navigates to the URL libraryHref produces when an option is selected", async () => {
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const cases = [
      { view: "mine", filter: "unlinked", on: false, option: "All projects", href: "/" },
      { view: "mine", filter: "all", on: false, option: "Unlinked", href: "/?project=unlinked" },
      {
        view: "mine",
        filter: "all",
        on: true,
        option: "Alpha",
        href: `/?shared=1&project=${alphaProjectId}`
      },
      {
        view: "org",
        filter: "all",
        on: false,
        option: "Beta",
        href: `/?view=org&project=${betaProjectId}`
      }
    ] as const;
    try {
      for (const entry of cases) {
        const container = await renderFilterControl({
          view: entry.view,
          filter: entry.filter,
          on: entry.on
        });
        await openFilterSelect(container);
        await act(async () => {
          optionNamed(entry.option).click();
        });
      }
      expect(assigned.mock.calls.map(([href]) => href)).toEqual(cases.map((entry) => entry.href));
    } finally {
      assigned.mockRestore();
    }
  });

  it("shows Current project as the selected fallback option and keeps its URL", async () => {
    const container = await renderFilterControl({ filter: unknownProjectId });
    await openFilterSelect(container);

    const options = filterOptions();
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      "All projects",
      "Unlinked",
      "Alpha",
      "Beta",
      "Current project"
    ]);
    expect(optionNamed("Current project").getAttribute("data-state")).toBe("checked");
  });
});
