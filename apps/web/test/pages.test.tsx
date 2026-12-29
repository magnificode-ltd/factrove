import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";
import type { ArtifactDto } from "@factrove/contracts";
import { artifactReturnPath, authPageHref } from "../src/auth/return-path";
import Loading from "../src/app/(browse)/loading";
import LoadingArtifact from "../src/app/(browse)/artifacts/[id]/loading";
import LibraryError from "../src/app/error";
import HomePage from "../src/app/(browse)/page";
import ArtifactPage from "../src/app/(browse)/artifacts/[id]/page";

const api = vi.hoisted(() => ({
  getContext: vi.fn(),
  listArtifacts: vi.fn(),
  listProjects: vi.fn(),
  getArtifact: vi.fn(),
  getArtifactShare: vi.fn(),
  uploadArtifact: vi.fn()
}));

vi.mock("@/api/server-client", () => ({
  createRequestClient: async () => api
}));

const artifact: ArtifactDto = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  creatorUserId: "local-user",
  organizationId: "local-org",
  projectId: null,
  accessType: "org_shared",
  type: "general",
  filename: "123e4567-e89b-42d3-a456-426614174000.html",
  name: "Quarterly plan",
  mimeType: "text/html",
  sizeBytes: 42,
  createdAt: "2026-10-11T10:00:00.000Z",
  updatedAt: "2026-10-11T10:00:00.000Z",
  uploadedAt: "2026-10-11T10:00:00.000Z",
  viewerUrl: "http://localhost:3000/artifacts/123e4567-e89b-42d3-a456-426614174000",
  contentUrl: "http://localhost:3001/api/v1/artifacts/123e4567-e89b-42d3-a456-426614174000/content",
  shared: false,
  passwordProtected: false
};

beforeEach(() => {
  api.getContext.mockReset();
  api.listArtifacts.mockReset();
  api.listProjects.mockReset();
  api.getArtifact.mockReset();
  api.getArtifactShare.mockReset();
  api.getArtifactShare.mockResolvedValue({ share: { shared: false, shareUrl: null, passwordProtected: false } });
  api.getContext.mockResolvedValue({
    user: { id: "local-user", name: "Local User" },
    organization: { id: "local-org", name: "Local Organization" }
  });
  api.listArtifacts.mockResolvedValue({ items: [] });
  api.listProjects.mockResolvedValue({ items: [] });
});

describe("library page", () => {
  it("fetches the organization list when that tab is selected", async () => {
    api.listArtifacts.mockResolvedValue({ items: [artifact] });
    const html = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({ view: "org" }) }));
    expect(api.listArtifacts).toHaveBeenCalledWith({ view: "org" });
    expect(api.getContext).toHaveBeenCalledOnce();
    expect(html).toContain("Organization artifacts");
    expect(html).toContain(">Quarterly plan</a>");
    expect(html).toContain(artifact.id);
    expect(html).not.toContain(artifact.filename);
    expect(html).toContain("Local Organization");
    expect(html).toContain("Refresh");
  });

  it("fetches my artifacts for the default and unrecognized tabs", async () => {
    await HomePage({ searchParams: Promise.resolve({}) });
    await HomePage({ searchParams: Promise.resolve({ view: ["nope"] }) });
    expect(api.listArtifacts).toHaveBeenNthCalledWith(1, { view: "mine" });
    expect(api.listArtifacts).toHaveBeenNthCalledWith(2, { state: "deletion_pending" });
    expect(api.listArtifacts).toHaveBeenNthCalledWith(3, { view: "mine" });
    expect(api.listArtifacts).toHaveBeenNthCalledWith(4, { state: "deletion_pending" });
  });

  it("shows organization-shared artifacts on my artifacts only for shared=1", async () => {
    api.listArtifacts.mockImplementation(async (query: { view?: string }) => ({
      items: query.view === "mine" ? [artifact] : []
    }));
    const off = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({}) }));
    const ignored = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({ shared: "true" }) }));
    for (const html of [off, ignored]) {
      expect(html).not.toContain(">Quarterly plan</a>");
      expect(html).toContain("Show artifacts I shared with the organization");
    }
    const on = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({ shared: "1" }) }));
    expect(on).toContain(">Quarterly plan</a>");
    expect(on).toContain('href="/?shared=1"');
    expect(api.listArtifacts).not.toHaveBeenCalledWith({ view: "org" });
  });

  it("passes a project filter to the artifact query and renders its tabs", async () => {
    const project = {
      id: "223e4567-e89b-42d3-a456-426614174020",
      organizationId: "local-org",
      createdByUserId: "local-user",
      name: "Alpha",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/alpha",
      createdAt: "2026-10-11T10:00:00.000Z",
      updatedAt: "2026-10-11T10:00:00.000Z"
    };
    api.listProjects.mockResolvedValue({ items: [project] });
    api.listArtifacts.mockImplementation(async (query: { view?: string; projectId?: string }) => ({
      items: query.projectId === project.id
        ? [{ ...artifact, accessType: "private", projectId: project.id }]
        : []
    }));
    const html = renderToStaticMarkup(
      await HomePage({ searchParams: Promise.resolve({ project: project.id }) })
    );
    expect(api.listArtifacts).toHaveBeenCalledWith({ view: "mine", projectId: project.id });
    expect(html).toContain(">Quarterly plan</a>");
    expect(html).toContain(">All artifacts</span>");
    expect(html).toContain(">Unlinked artifacts</span>");
    expect(html).toContain(">Alpha</span>");
    expect(html).toContain('title="Project: Alpha"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain(`href="/?project=${project.id}"`);
  });

  it("filters unlinked artifacts in the app and ignores an invalid project parameter", async () => {
    api.listProjects.mockResolvedValue({
      items: [
        {
          id: "223e4567-e89b-42d3-a456-426614174020",
          organizationId: "local-org",
          createdByUserId: "local-user",
          name: "Alpha",
          repositoryProviderDomain: null,
          repositoryId: null,
          createdAt: "2026-10-11T10:00:00.000Z",
          updatedAt: "2026-10-11T10:00:00.000Z"
        }
      ]
    });
    const unlinked = renderToStaticMarkup(
      await HomePage({ searchParams: Promise.resolve({ project: "unlinked" }) })
    );
    expect(api.listArtifacts).toHaveBeenCalledWith({ view: "mine" });
    expect(unlinked).toContain(">Unlinked artifacts</span>");
    expect(unlinked).toContain('aria-current="page"');
    expect(unlinked).toContain("No unlinked artifacts.");

    api.listArtifacts.mockReset();
    api.listArtifacts.mockResolvedValue({ items: [] });
    const ignored = renderToStaticMarkup(
      await HomePage({ searchParams: Promise.resolve({ project: "not-a-project" }) })
    );
    expect(api.listArtifacts).toHaveBeenCalledWith({ view: "mine" });
    expect(ignored).toContain(">All artifacts</span>");
    expect(ignored).toContain('aria-current="page"');
    expect(ignored).not.toContain(">Current project</span>");
    expect(ignored).not.toContain("not-a-project");
    expect(ignored).toContain("No artifacts yet");
  });

  it("renders the loading and unexpected-error states", () => {
    expect(renderToStaticMarkup(<Loading />)).toContain("Loading artifacts…");
    expect(renderToStaticMarkup(<LoadingArtifact />)).toContain("Loading artifact…");
    const html = renderToStaticMarkup(<LibraryError error={new Error("boom")} reset={() => undefined} />);
    expect(html).toContain("This page could not be loaded.");
    expect(html).toContain("Try again");
  });
});

describe("artifact page", () => {
  it("requests the deep-linked artifact and withholds the iframe until content is confirmed", async () => {
    api.getArtifact.mockResolvedValue({ artifact });
    const html = renderToStaticMarkup(await ArtifactPage({ params: Promise.resolve({ id: artifact.id }) }));
    expect(api.getArtifact).toHaveBeenCalledWith(artifact.id);
    expect(html).toContain("Checking artifact content…");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("allow-same-origin");
  });

  it("renders a useful missing state when the artifact request fails", async () => {
    api.getArtifact.mockRejectedValue(
      new FactroveApiError("Artifact was not found.", { status: 404, code: "ARTIFACT_NOT_FOUND" })
    );
    const missing = renderToStaticMarkup(await ArtifactPage({ params: Promise.resolve({ id: "missing" }) }));
    expect(missing).toContain("Artifact not found");
    expect(missing).toContain(
      "This artifact may have been deleted, or it may belong to an organization you&#x27;re not signed in to."
    );
    expect(missing).toContain('role="status"');
    expect(missing).toContain(">Back to library</a>");
    expect(missing).toContain('href="/"');
    expect(missing).not.toContain("Artifact was not found.");
    expect(missing).not.toContain("private");
    expect(missing).not.toContain("another organization");
    expect(missing).not.toContain("<iframe");
    expect(missing.match(/<h1\b/g)).toHaveLength(1);

    api.getArtifact.mockRejectedValue(new FactroveApiError("connect ECONNREFUSED", { status: null, code: "NETWORK_ERROR" }));
    const unavailable = renderToStaticMarkup(await ArtifactPage({ params: Promise.resolve({ id: artifact.id }) }));
    expect(unavailable).toContain("The Factrove API is unavailable");
    expect(unavailable).toContain('role="alert"');
    expect(unavailable).not.toContain("This artifact may have been deleted");
    expect(unavailable).not.toContain("<iframe");
  });

  it("offers sign-in when a logged-out read of an existing artifact is hidden", async () => {
    api.getContext.mockRejectedValue(
      new FactroveApiError("Sign in to continue.", { status: 401, code: "UNAUTHENTICATED" })
    );
    api.getArtifact.mockRejectedValue(
      new FactroveApiError("Artifact was not found.", { status: 404, code: "ARTIFACT_NOT_FOUND" })
    );
    const html = renderToStaticMarkup(await ArtifactPage({ params: Promise.resolve({ id: artifact.id }) }));
    expect(html).toContain("Sign in to continue.");
    expect(html).toContain(`href="${authPageHref("login", artifactReturnPath(artifact.id))}"`);
    expect(html).not.toContain("Artifact not found");
    expect(html).not.toContain("<iframe");
  });
});
