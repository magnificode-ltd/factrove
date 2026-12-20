/**
 * @vitest-environment happy-dom
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ArtifactDto, ContextEnvelope } from "@factrove/contracts";
import { ArtifactCard } from "../src/components/artifact-card";

const organization: ContextEnvelope["organization"] = { id: "local-org", name: "Local Organization" };

function artifact(id: string, accessType: ArtifactDto["accessType"], name: string): ArtifactDto {
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    accessType,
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

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
});

function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

async function openMenu(scope: ParentNode) {
  const trigger = [...scope.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "More actions");
  if (!(trigger instanceof HTMLButtonElement)) {
    throw new Error("row menu missing");
  }
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

function follows(earlier: Element, later: Element): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function itemNames(): string[] {
  return [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.replace(/\s+/g, " ").trim() ?? "");
}

describe("artifact row menu", () => {
  const now = Date.parse("2026-11-22T12:02:00.000Z");
  const privateId = "123e4567-e89b-42d3-a456-426614174000";
  const sharedId = "223e4567-e89b-42d3-a456-426614174001";

  it("keeps the same row structure and puts secondary actions in the menu", async () => {
    const longName = "Quarterly launch review for the north region board pack, the stakeholder archive, and the November appendix";
    const container = render(
      <ul>
        <ArtifactCard
          artifact={artifact(privateId, "private", longName)}
          now={now}
          canShare
          organization={organization}
        />
        <ArtifactCard
          artifact={artifact(sharedId, "org_shared", "Library notes")}
          now={now}
          canShare
          organization={organization}
        />
      </ul>
    );

    const rows = [...container.querySelectorAll("li")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector(".ft-artifact-row")).toBeTruthy();
      expect(row.querySelector(".ft-artifact-meta")).toBeTruthy();
      expect(row.querySelector(".ft-artifact-actions")).toBeTruthy();
      const share = [...row.querySelectorAll("button")].find((button) => button.textContent?.includes("Share"));
      expect(share).toBeTruthy();
      expect(row.textContent).not.toContain("Share with Local Organization");
      expect(row.textContent).not.toContain("Rename");
      expect(row.textContent).not.toContain("Delete");
    }

    const privateLink = rows[0]?.querySelector("a");
    expect(privateLink?.getAttribute("title")).toBe(longName);
    expect(privateLink?.className).toContain("line-clamp-2");
    expect(rows[0]?.querySelector("code")?.textContent).toBe(privateId.slice(0, 8));
    expect(rows[1]?.querySelector("code")?.textContent).toBe(sharedId.slice(0, 8));

    await openMenu(rows[0] ?? container);
    expect(itemNames()).toEqual(["Rename", "Change type", "Move to folder", "Copy ID", "Share with Local Organization", "Delete"]);

    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await openMenu(rows[1] ?? container);
    expect(itemNames()).toEqual(["Rename", "Change type", "Move to folder", "Copy ID", "Delete"]);
  });

  it("keeps type, format, access, time, and size together on the meta line", () => {
    const techSpec = {
      ...artifact(sharedId, "org_shared", "Platform technical specification"),
      type: "tech_spec" as const,
      mimeType: "text/markdown" as const,
      storedFormat: "markdown" as const
    };
    const container = render(
      <ul>
        <ArtifactCard artifact={artifact(privateId, "private", "Launch notes")} now={now} canShare organization={organization} />
        <ArtifactCard artifact={techSpec} now={now} canShare organization={organization} />
      </ul>
    );

    const rows = [...container.querySelectorAll("li")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const title = row.querySelector(".ft-artifact-title");
      const meta = row.querySelector(".ft-artifact-meta");
      expect(title?.classList.contains("flex-nowrap")).toBe(false);
      expect(title?.querySelector("a")?.classList.contains("line-clamp-2")).toBe(true);
      expect(title?.querySelector("[data-testid='artifact-format']")).toBeNull();
      expect(meta?.className).toContain("text-[13px]");
      const type = meta?.querySelector("[data-testid='artifact-type']");
      const format = meta?.querySelector("[data-testid='artifact-format']");
      const access = meta?.querySelector("[data-testid='artifact-access']");
      const time = meta?.querySelector("time");
      const size = meta?.querySelector(".ft-meta-size");
      expect(type?.className).toContain("whitespace-nowrap");
      expect(access?.className).toContain("whitespace-nowrap");
      expect(time?.className).toContain("whitespace-nowrap");
      expect(size?.className).toContain("whitespace-nowrap");
      expect(meta && type && format && access && time && size).toBeTruthy();
      if (type && format && access && time && size) {
        expect(follows(type, format)).toBe(true);
        expect(follows(format, access)).toBe(true);
        expect(follows(access, time)).toBe(true);
        expect(follows(time, size)).toBe(true);
      }
    }
    expect(rows[0]?.querySelector("[data-testid='artifact-access']")?.textContent).toBe("Private");
    expect(rows[0]?.querySelector("[data-testid='artifact-file']")?.getAttribute("data-file")).toBe("html");
    expect(rows[1]?.querySelector("[data-testid='artifact-access']")?.textContent).toBe("Organization shared");
    expect(rows[1]?.querySelector("[data-testid='artifact-type']")?.textContent).toBe("Tech spec");
    expect(rows[1]?.querySelector("[data-testid='artifact-file']")?.getAttribute("data-file")).toBe("markdown");

    const cssPath = existsSync(join(process.cwd(), "src/app/globals.css"))
      ? join(process.cwd(), "src/app/globals.css")
      : join(process.cwd(), "apps/web/src/app/globals.css");
    const css = readFileSync(cssPath, "utf8");
    const metaRule = css.slice(css.indexOf(".ft-artifact-meta {"), css.indexOf(".ft-meta-part {"));
    expect(metaRule).toContain("flex-wrap: wrap");
    expect(css).not.toContain("flex: 0 0 14rem");
    expect(css).not.toContain("grid-template-columns: 9ch 1.75rem 10rem");
    expect(css).toContain("translate3d(var(--ft-page-x), var(--ft-page-y), 0) rotate(-8deg)");
    expect(css).toContain("220ms cubic-bezier(0.22, 1, 0.36, 1)");
    const rowRule = css.slice(css.indexOf(".ft-artifact-row {"), css.indexOf(".ft-file {"));
    expect(rowRule).toContain("grid-template-columns: 3.125rem minmax(0, 1fr) auto");
    expect(rowRule).toContain("column-gap: 0.875rem");
    expect(rowRule).toContain("padding: 0.875rem");
    const fileRule = css.slice(css.indexOf(".ft-file {"), css.indexOf(".ft-artifact-title {"));
    expect(fileRule).toContain("position: relative");
    expect(fileRule).toContain("align-self: stretch");
    const tileRule = css.slice(css.indexOf(".ft-file-tile,\n.ft-file-page {"), css.indexOf(".ft-file-tile svg"));
    expect(tileRule).toContain("left: 0");
    expect(tileRule).toContain("margin-top: auto");
    expect(tileRule).toContain("margin-bottom: auto");
    expect(tileRule).toContain("place-items: center");
    expect(tileRule).not.toContain("::before");
    expect(tileRule).not.toContain("padding-left");
    expect(tileRule).not.toContain("align-items: flex-start");
    expect(css).not.toContain(".ft-file-tile::before");
    expect(css).not.toContain("bottom: -0.72rem");
    const reduceStart = css.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    const reduceEnd = css.indexOf("@media", reduceStart + 10);
    const reduce = css.slice(reduceStart, reduceEnd);
    expect(reduce).toContain(".ft-file-page");
    expect(reduce).toContain("transform: none");
    expect(reduce).not.toContain("translate3d");
    const quiet = css.slice(css.indexOf("@media (hover: hover) and (pointer: fine)"));
    expect(quiet).toContain(".ft-artifact-actions");
    expect(quiet).toContain("opacity: 1");
  });

  it("uses a generic file tile when the format is unknown", () => {
    const unknown = {
      ...artifact(privateId, "private", "Loose notes"),
      storedFormat: "pdf",
      mimeType: "application/pdf"
    } as unknown as ReturnType<typeof artifact>;
    const container = render(<ArtifactCard artifact={unknown} now={now} />);
    expect(container.querySelector("[data-testid='artifact-file']")?.getAttribute("data-file")).toBe("file");
  });

  it("hides owner actions when the viewer cannot share", async () => {
    const container = render(
      <ArtifactCard artifact={artifact(privateId, "private", "Library notes")} now={now} organization={organization} />
    );
    expect(container.textContent).not.toContain("Share");
    await openMenu(container);
    expect(itemNames()).toEqual(["Copy ID"]);
  });

  it("omits organization sharing when the artifact is private and the account has no organization", async () => {
    const container = render(
      <ArtifactCard artifact={artifact(privateId, "private", "Library notes")} now={now} canShare organization={null} />
    );
    await openMenu(container);
    expect(itemNames()).toEqual(["Rename", "Change type", "Move to folder", "Copy ID", "Delete"]);
  });
});
