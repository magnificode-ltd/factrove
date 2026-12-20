import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ArtifactDto, ContextEnvelope, StoredFormat, StoredMimeType } from "@factrove/contracts";
import { ArtifactCard } from "../src/components/artifact-card";
import { LibraryScreen } from "../src/library/library-screen";
import { ViewerScreen } from "../src/viewer/viewer-screen";

const context: ContextEnvelope = {
  user: { id: "local-user", name: "Local User" },
  organization: { id: "local-org", name: "Local Organization" }
};

const htmlId = "123e4567-e89b-42d3-a456-426614174000";
const markdownId = "223e4567-e89b-42d3-a456-426614174001";

function artifact(
  id: string,
  format: { storedFormat?: StoredFormat; mimeType?: StoredMimeType },
  name: string
): ArtifactDto {
  const mimeType = format.mimeType ?? (format.storedFormat === "markdown" ? "text/markdown" : "text/html");
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    accessType: "private",
    type: "tech_spec",
    filename: `${id}.${mimeType === "text/markdown" ? "md" : "html"}`,
    name,
    mimeType,
    ...(format.storedFormat ? { storedFormat: format.storedFormat } : {}),
    sizeBytes: 128,
    createdAt: "2026-10-11T10:00:00.000Z",
    updatedAt: "2026-10-11T10:00:00.000Z",
    uploadedAt: "2026-10-11T10:00:00.000Z",
    viewerUrl: `http://localhost:3000/artifacts/${id}`,
    contentUrl: `http://localhost:3001/api/v1/artifacts/${id}/content`,
    shared: false,
    passwordProtected: false
  };
}

function formatBadge(html: string): string {
  const match = html.match(/<span\b[^>]*data-testid="artifact-format"[^>]*>[\s\S]*?<\/span>/);
  if (!match) {
    throw new Error("format badge missing");
  }
  return match[0];
}

function accessBadge(html: string): string {
  const match = html.match(/<span\b[^>]*data-testid="artifact-access"[^>]*>[\s\S]*?<\/span>/);
  if (!match) {
    throw new Error("access badge missing");
  }
  return match[0];
}

describe("format badge", () => {
  const now = Date.parse("2026-10-11T10:02:00.000Z");

  it("reads storedFormat and falls back to mimeType", () => {
    const fromStored = renderToStaticMarkup(
      <ArtifactCard artifact={artifact(htmlId, { storedFormat: "markdown", mimeType: "text/html" }, "Notes")} now={now} />
    );
    const fromMime = renderToStaticMarkup(
      <ArtifactCard artifact={artifact(markdownId, { mimeType: "text/markdown" }, "Spec")} now={now} />
    );
    const htmlFile = renderToStaticMarkup(
      <ArtifactCard artifact={artifact(htmlId, { mimeType: "text/html" }, "Page")} now={now} />
    );

    expect(formatBadge(fromStored)).toContain('data-format="markdown"');
    expect(formatBadge(fromStored)).toContain(">Markdown</span>");
    expect(formatBadge(fromMime)).toContain('data-format="markdown"');
    expect(formatBadge(fromMime)).toContain(">Markdown</span>");
    expect(formatBadge(htmlFile)).toContain('data-format="html"');
    expect(formatBadge(htmlFile)).toContain(">HTML</span>");
  });

  it("keeps the format chip separate from the type label and the access pill", () => {
    const html = renderToStaticMarkup(
      <ArtifactCard artifact={artifact(htmlId, { storedFormat: "html" }, "Launch notes")} now={now} />
    );
    const format = formatBadge(html);
    const access = accessBadge(html);
    const type = html.match(/<span\b[^>]*data-testid="artifact-type"[^>]*>[\s\S]*?<\/span>/)?.[0] ?? "";

    expect(format).toContain("ft-format");
    expect(format).toContain(">HTML</span>");
    expect(access).toContain("rounded-4xl");
    expect(access).toContain('data-variant="secondary"');
    expect(access).toContain(">Private</span>");
    expect(access).not.toContain("ft-format");
    expect(type).toContain(">Tech spec</span>");
    expect(type).not.toContain("ft-format");
    expect(type).not.toContain("data-variant");
    // Badge and label text must not wrap inside the meta row.
    expect(format).toContain("whitespace-nowrap");
    expect(access).toContain("whitespace-nowrap");
    expect(type).toContain("whitespace-nowrap");
    expect(format).not.toContain("flex-wrap");
    expect(html.indexOf('class="ft-artifact-title')).toBeLessThan(html.indexOf('data-testid="artifact-format"'));
    expect(html.indexOf(">Launch notes</a>")).toBeLessThan(html.indexOf('class="ft-artifact-meta'));
    expect(html.indexOf('class="ft-artifact-meta')).toBeLessThan(html.indexOf('data-testid="artifact-format"'));
    expect(html.indexOf('data-testid="artifact-type"')).toBeLessThan(html.indexOf('data-testid="artifact-format"'));
    expect(html.indexOf('data-testid="artifact-format"')).toBeLessThan(html.indexOf('data-testid="artifact-access"'));
  });

  it("shows the badge in My artifacts, Organization artifacts, and the viewer header", () => {
    const htmlArtifact = artifact(htmlId, { storedFormat: "html" }, "Launch page");
    const markdownArtifact = {
      ...artifact(markdownId, { storedFormat: "markdown" }, "Launch notes"),
      accessType: "org_shared" as const,
      type: "general" as const
    };
    const mine = renderToStaticMarkup(
      <LibraryScreen state={{ status: "ready", view: "mine", context, items: [htmlArtifact, markdownArtifact] }} />
    );
    const org = renderToStaticMarkup(
      <LibraryScreen state={{ status: "ready", view: "org", context, items: [htmlArtifact, markdownArtifact] }} />
    );
    const viewer = renderToStaticMarkup(
      <ViewerScreen state={{ status: "ready", artifact: markdownArtifact, owner: true, organization: context.organization, share: null }} />
    );

    for (const html of [mine, org]) {
      expect(html).toContain(">Launch page</a>");
      expect(html).toContain(">Launch notes</a>");
      expect(html).toContain('data-format="html"');
      expect(html).toContain('data-format="markdown"');
      expect(html).toContain(">HTML</span>");
      expect(html).toContain(">Markdown</span>");
      expect(html).toContain(">Tech spec</span>");
      expect(html).toContain(">General</span>");
      expect(html).toContain(">Private</span>");
      expect(html).toContain(">Organization shared</span>");
    }
    expect(mine).toContain("My artifacts");
    expect(org).toContain("Organization artifacts");

    expect(viewer).toContain(">Launch notes</h1>");
    const headingEnd = viewer.indexOf(">Launch notes</h1>");
    const badgeAt = viewer.indexOf('data-testid="artifact-format"');
    const metaAt = viewer.indexOf('data-testid="artifact-type"');
    expect(headingEnd).toBeGreaterThan(-1);
    expect(badgeAt).toBeGreaterThan(headingEnd);
    expect(metaAt).toBeGreaterThan(badgeAt);
    expect(formatBadge(viewer)).toContain('data-format="markdown"');
    expect(formatBadge(viewer)).toContain(">Markdown</span>");
    expect(formatBadge(viewer)).toContain('title="Stored as Markdown"');
    expect(viewer).toContain(">General</span>");
    expect(viewer).toContain(">Organization shared</span>");
  });
});
