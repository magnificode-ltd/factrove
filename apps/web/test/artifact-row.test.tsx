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
      expect(row.querySelector("button")?.textContent).toContain("Share");
      expect(row.textContent).not.toContain("Share with Local Organization");
      expect(row.textContent).not.toContain("Rename");
      expect(row.textContent).not.toContain("Delete");
    }

    const privateLink = rows[0]?.querySelector("a");
    expect(privateLink?.getAttribute("title")).toBe(longName);
    expect(privateLink?.className).toContain("truncate");
    expect(rows[0]?.querySelector("code")?.textContent).toBe(privateId.slice(0, 8));
    expect(rows[1]?.querySelector("code")?.textContent).toBe(sharedId.slice(0, 8));

    await openMenu(rows[0] ?? container);
    expect(itemNames()).toEqual(["Rename", "Change type", "Copy ID", "Share with Local Organization", "Delete"]);

    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await openMenu(rows[1] ?? container);
    expect(itemNames()).toEqual(["Rename", "Change type", "Copy ID", "Delete"]);
  });

  it("keeps the type and access badges on one line so date and size stay aligned", () => {
    const techSpec = { ...artifact(sharedId, "org_shared", "Platform technical specification"), type: "tech_spec" as const };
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
      const badges = row.querySelector(".ft-meta-badge");
      expect(title?.classList.contains("flex-nowrap")).toBe(true);
      expect(title?.querySelector("a")?.classList.contains("truncate")).toBe(true);
      expect(title?.querySelector("[data-testid='artifact-format']")).toBeTruthy();
      expect(badges?.classList.contains("flex-nowrap")).toBe(true);
      expect(badges?.classList.contains("whitespace-nowrap")).toBe(true);
      expect(badges?.classList.contains("min-w-56")).toBe(true);
      expect(badges?.classList.contains("flex-wrap")).toBe(false);
      expect(badges?.querySelector("[data-testid='artifact-type']")?.className).toContain("whitespace-nowrap");
      expect(badges?.querySelector("[data-testid='artifact-access']")?.className).toContain("whitespace-nowrap");
    }
    expect(rows[0]?.querySelector("[data-testid='artifact-access']")?.textContent).toBe("Private");
    expect(rows[1]?.querySelector("[data-testid='artifact-access']")?.textContent).toBe("Organization shared");
    expect(rows[1]?.querySelector("[data-testid='artifact-type']")?.textContent).toBe("Tech spec");

    const cssPath = existsSync(join(process.cwd(), "src/app/globals.css"))
      ? join(process.cwd(), "src/app/globals.css")
      : join(process.cwd(), "apps/web/src/app/globals.css");
    const css = readFileSync(cssPath, "utf8");
    const badgeRule = css.slice(css.indexOf(".ft-meta-badge {"), css.indexOf(".ft-meta-time {"));
    const timeRule = css.slice(css.indexOf(".ft-meta-time {"), css.indexOf(".ft-meta-size {"));
    const sizeRule = css.slice(css.indexOf(".ft-meta-size {"), css.indexOf(".ft-format {"));
    expect(badgeRule).toContain("flex: 0 0 14rem");
    expect(badgeRule).toContain("min-width: 14rem");
    expect(badgeRule).toContain("flex-wrap: nowrap");
    expect(badgeRule).toContain("white-space: nowrap");
    expect(timeRule).toContain("flex: 0 0 11rem");
    expect(sizeRule).toContain("flex: 0 0 4.75rem");
    expect(css).not.toContain("grid-template-columns: 9ch 1.75rem 10rem");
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
    expect(itemNames()).toEqual(["Rename", "Change type", "Copy ID", "Delete"]);
  });
});
