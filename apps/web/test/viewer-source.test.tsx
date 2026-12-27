/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactDto } from "@factrove/contracts";
import { ViewerScreen } from "../src/viewer/viewer-screen";

const id = "123e4567-e89b-42d3-a456-426614174000";
const grant = "v2.grant-secret.sig";

function artifact(format: "html" | "markdown"): ArtifactDto {
  const markdown = format === "markdown";
  const base = `http://localhost:3001/api/v1/artifacts/${id}/content?access=${encodeURIComponent(grant)}`;
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    projectId: null,
    accessType: "private",
    type: "general",
    filename: `${id}.${markdown ? "md" : "html"}`,
    name: "Launch notes",
    mimeType: markdown ? "text/markdown" : "text/html",
    storedFormat: format,
    sizeBytes: 42,
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    uploadedAt: "2026-12-11T10:00:00.000Z",
    viewerUrl: `http://localhost:3000/artifacts/${id}`,
    contentUrl: markdown ? `${base}&format=html` : base,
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
  vi.restoreAllMocks();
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

async function openMenu() {
  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="viewer-more-actions"]');
  if (!trigger) {
    throw new Error("viewer menu missing");
  }
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

function menuItem(name: string): HTMLElement {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((candidate) => candidate.textContent?.trim() === name);
  if (!item) {
    throw new Error(`${name} missing`);
  }
  return item;
}

describe("viewer source actions", () => {
  it("opens stored markdown in a new tab without presentation or a visible access grant", async () => {
    const opened: HTMLAnchorElement[] = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this.target === "_blank") {
        opened.push(this);
      }
    };
    render(<ViewerScreen state={{ status: "ready", artifact: artifact("markdown"), owner: true }} />);
    await openMenu();
    expect(document.body.textContent).not.toContain(grant);
    expect(document.body.textContent).not.toContain("access=");
    await act(async () => {
      menuItem("View raw").click();
    });
    HTMLAnchorElement.prototype.click = click;
    expect(opened).toHaveLength(1);
    const link = opened[0];
    if (!link) {
      throw new Error("raw link missing");
    }
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(link.referrerPolicy).toBe("no-referrer");
    expect(link.href).toContain("format=markdown");
    expect(link.href).not.toContain("presentation");
    expect(link.href).not.toContain("format=html");
    expect(document.querySelector("a[href*='grant-secret']")).toBeNull();
    expect(document.body.textContent).not.toContain(grant);
    expect(document.body.textContent).not.toContain("access=");
  });

  it("opens stored HTML as plain text and downloads the stored file", async () => {
    const fetched: string[] = [];
    const blobs: Blob[] = [];
    const replaced: string[] = [];
    const preview = {
      opener: window,
      close() {},
      location: {
        replace(url: string) {
          replaced.push(url);
        }
      }
    };
    vi.spyOn(window, "open").mockImplementation(() => preview as unknown as Window);
    vi.spyOn(URL, "createObjectURL").mockImplementation((value) => {
      blobs.push(value as Blob);
      return "blob:source";
    });
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      fetched.push(String(input));
      const markdown = String(input).includes("format=markdown");
      return new Response(markdown ? "# notes\n" : "<script>alert(1)</script>", {
        status: 200,
        headers: { "content-type": markdown ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8" }
      });
    });
    render(<ViewerScreen state={{ status: "ready", artifact: artifact("html"), owner: false }} />);
    await openMenu();
    await act(async () => {
      menuItem("View raw").click();
    });
    await vi.waitFor(() => {
      expect(replaced).toEqual(["blob:source"]);
    });
    expect(preview.opener).toBeNull();
    const rawFetch = fetched.find((url) => !url.includes("presentation"));
    expect(rawFetch).toBe(`http://localhost:3001/api/v1/artifacts/${id}/content?access=${encodeURIComponent(grant)}`);
    expect(rawFetch).not.toContain("format=");
    expect(rawFetch).not.toContain("presentation");
    expect(blobs[0]?.type).toBe("text/plain;charset=utf-8");
    expect(document.body.innerHTML).not.toContain("<script>alert(1)</script>");
    expect(document.body.textContent).not.toContain(grant);
    expect(document.querySelector("a[href*='grant-secret']")).toBeNull();

    await openMenu();
    const downloads: HTMLAnchorElement[] = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this.hasAttribute("download")) {
        downloads.push(this);
      }
    };
    await act(async () => {
      menuItem("Download").click();
    });
    await vi.waitFor(() => {
      expect(downloads).toHaveLength(1);
    });
    HTMLAnchorElement.prototype.click = click;
    expect(downloads[0]?.download).toBe(`${id}.html`);
    expect(downloads[0]?.href).toBe("blob:source");
    expect(blobs.at(-1)?.type).toBe("application/octet-stream");
    expect(document.querySelector("a[href*='grant-secret']")).toBeNull();
    expect(document.body.textContent).not.toContain(grant);
  });
});
