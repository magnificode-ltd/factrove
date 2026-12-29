import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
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

function filterTabHtml(html: string, filter: string): string {
  const escaped = filter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return html.match(new RegExp(`<a\\b[^>]*data-filter="${escaped}"[^>]*>[\\s\\S]*?</a>`))?.[0] ?? "";
}

function filterLabelClasses(tab: string): string[] {
  const label = tab.match(/<span class="([^"]*)">[^<]*<\/span>/)?.[1] ?? "";
  return label.split(" ").filter(Boolean);
}

describe("library project filtering", () => {
  it("lists every artifact by default and keeps the All artifacts tab current", async () => {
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
    expect(filterTabHtml(html, "all")).toContain('aria-current="page"');
    expect(filterTabHtml(html, "all")).toContain(">All artifacts</span>");
    expect(filterTabHtml(html, "unlinked")).not.toContain("aria-current");
    expect(filterTabHtml(html, alphaProjectId)).not.toContain("aria-current");
    expect(filterTabHtml(html, alphaProjectId)).toContain(">Alpha</span>");
    expect(filterTabHtml(html, alphaProjectId)).toContain(`href="/?project=${alphaProjectId}"`);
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
    expect(filterTabHtml(html, "unlinked")).toContain('aria-current="page"');
    expect(filterTabHtml(html, "all")).not.toContain("aria-current");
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
    expect(filterTabHtml(mineHtml, alphaProjectId)).toContain('aria-current="page"');
    expect(filterTabHtml(mineHtml, alphaProjectId)).toContain(">Alpha</span>");
    expect(mineHtml).toContain(`href="/?project=${alphaProjectId}"`);

    const org = await loadFiltered(alphaProjectId, { view: "org" });
    expect(org.urls).toContain(`http://localhost:3001/api/v1/artifacts?view=org&projectId=${alphaProjectId}`);
    expect(org.state.status).toBe("ready");
    if (org.state.status !== "ready") return;
    expect(org.state.items.map((item) => item.id)).toEqual([alphaArtifactId]);
    const orgHtml = renderToStaticMarkup(<LibraryScreen state={org.state} />);
    expect(filterTabHtml(orgHtml, alphaProjectId)).toContain(`href="/?view=org&amp;project=${alphaProjectId}"`);
    expect(filterTabHtml(orgHtml, alphaProjectId)).toContain('aria-current="page"');
    expect(orgHtml).toContain(`href="/?view=org&amp;project=${alphaProjectId}"`);
  });

  it("shows a Current project tab when the filtered project is not in the projects list", async () => {
    const { state } = await loadFiltered(alphaProjectId, { projectsFail: true });
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.projects).toEqual([]);
    expect(state.filter).toBe(alphaProjectId);
    expect(state.items.map((item) => item.id)).toEqual([alphaArtifactId]);

    const html = renderToStaticMarkup(<LibraryScreen state={state} />);
    expect(filterTabHtml(html, alphaProjectId)).toContain('aria-current="page"');
    expect(filterTabHtml(html, alphaProjectId)).toContain(">Current project</span>");
    expect(filterTabHtml(html, alphaProjectId)).toContain(`href="/?project=${alphaProjectId}"`);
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
      expect(filterTabHtml(html, "all")).toContain('aria-current="page"');
      expect(filterTabHtml(html, "all")).toContain(">All artifacts</span>");
      expect(filterTabHtml(html, filter)).toBe("");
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
    expect(filterTabHtml(unknown, unknownProjectId)).toContain(">Current project</span>");
    expect(filterTabHtml(unknown, unknownProjectId)).toContain('aria-current="page"');
    expect(filterTabHtml(unknown, unknownProjectId)).toContain(`href="/?project=${unknownProjectId}"`);
    expect(filterTabHtml(unknown, "all")).not.toContain("aria-current");
    expect(filterTabHtml(unknown, alphaProjectId)).not.toContain("aria-current");

    const known = renderToStaticMarkup(
      <SharedSwitchProvider initial={false} filter={alphaProjectId}>
        <ProjectFilterTabs view="mine" filter={alphaProjectId} projects={projects} />
      </SharedSwitchProvider>
    );
    expect(filterTabHtml(known, alphaProjectId)).toContain(">Alpha</span>");
    expect(filterTabHtml(known, alphaProjectId)).toContain('aria-current="page"');
    expect(filterTabHtml(known, alphaProjectId)).not.toContain("Current project");
  });

  it("names the filtered empty state for known projects and falls back for unknown ones", () => {
    const emptyKnown = renderToStaticMarkup(
      <LibraryScreen
        state={{ status: "empty", view: "mine", context, projects, filter: alphaProjectId }}
      />
    );
    expect(emptyKnown).toContain("No artifacts linked to Alpha.");
    expect(filterTabHtml(emptyKnown, alphaProjectId)).toContain('aria-current="page"');
    expect(filterTabHtml(emptyKnown, alphaProjectId)).toContain(">Alpha</span>");
    expect(filterTabHtml(emptyKnown, unknownProjectId)).toBe("");

    const emptyUnknown = renderToStaticMarkup(
      <LibraryScreen
        state={{ status: "empty", view: "mine", context, projects, filter: unknownProjectId }}
      />
    );
    expect(emptyUnknown).toContain("No artifacts linked to this project.");
    expect(filterTabHtml(emptyUnknown, unknownProjectId)).toContain(">Current project</span>");
    expect(filterTabHtml(emptyUnknown, unknownProjectId)).toContain('aria-current="page"');

    const emptyUnlinked = renderToStaticMarkup(
      <LibraryScreen
        state={{ status: "empty", view: "mine", context, projects, filter: "unlinked" }}
      />
    );
    expect(emptyUnlinked).toContain("No unlinked artifacts.");
    expect(filterTabHtml(emptyUnlinked, "unlinked")).toContain('aria-current="page"');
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
    expect(filterTabHtml(html, alphaProjectId)).toContain('aria-current="page"');
    expect(html).toContain(">Alpha notes</a>");
    expect(html).not.toContain(">Beta notes</a>");
  });

  it("positions the selected filter label above its pill in both views", () => {
    for (const view of ["mine", "org"] as const) {
      for (const filter of ["all", "unlinked", alphaProjectId, unknownProjectId] as const) {
        const html = renderToStaticMarkup(
          <SharedSwitchProvider initial={false} filter={filter}>
            <ProjectFilterTabs view={view} filter={filter} projects={projects} />
          </SharedSwitchProvider>
        );
        const tab = filterTabHtml(html, filter);
        expect(tab, `${view}/${filter}`).toContain('aria-current="page"');
        expect(tab, `${view}/${filter}`).toContain('<span aria-hidden="true" class="ft-tab-pill"></span>');
        expect(filterLabelClasses(tab), `${view}/${filter}`).toContain("relative");
      }
    }
  });
});
