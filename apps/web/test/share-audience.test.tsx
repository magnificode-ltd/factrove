/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import type { ArtifactDto, ContextEnvelope, ShareState } from "@factrove/contracts";
import { ArtifactCard } from "../src/components/artifact-card";
import { ViewerScreen } from "../src/viewer/viewer-screen";

const id = "123e4567-e89b-42d3-a456-426614174000";
const shareUrl = `https://library.example.com/share/${id}/${"a".repeat(43)}`;
const organization: ContextEnvelope["organization"] = { id: "local-org", name: "Local Organization" };
const closed: ShareState = { shared: false, shareUrl: null, passwordProtected: false };
const open: ShareState = { shared: true, shareUrl, passwordProtected: false };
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

function artifact(overrides: Partial<ArtifactDto> = {}): ArtifactDto {
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    accessType: "private",
    type: "general",
    filename: `${id}.html`,
    name: "Launch notes",
    mimeType: "text/html",
    sizeBytes: 2048,
    createdAt: "2026-11-22T12:00:00.000Z",
    updatedAt: "2026-11-22T12:00:00.000Z",
    uploadedAt: "2026-11-22T12:00:00.000Z",
    viewerUrl: `http://localhost:3000/artifacts/${id}`,
    contentUrl: `http://localhost:3001/api/v1/artifacts/${id}/content`,
    shared: false,
    passwordProtected: false,
    ...overrides
  };
}

/** A share endpoint that keeps state. `fail` answers the next request with an error. */
function shareApi(initial: ShareState = closed) {
  const api = { methods: [] as string[], state: initial, fail: null as string | null, hold: null as Promise<void> | null };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    // The viewer also loads its artifact frame through fetch.
    if (!String(input).endsWith("/share")) return new Response("<p>Hello</p>");
    const method = init?.method ?? "GET";
    api.methods.push(method);
    await api.hold;
    if (api.fail) {
      const message = api.fail;
      api.fail = null;
      return new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message } }), {
        status: 500,
        headers: { "content-type": "application/json" }
      });
    }
    if (method === "POST") api.state = open;
    if (method === "DELETE") api.state = closed;
    return new Response(JSON.stringify({ share: api.state }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });
  return api;
}

function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

function card(item: ArtifactDto, canShare = true) {
  return render(
    <ul>
      <ArtifactCard artifact={item} now={Date.parse("2026-11-22T12:02:00.000Z")} canShare={canShare} organization={organization} />
    </ul>
  );
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
  await settle();
}

function one<T extends Element = HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`${selector} missing`);
  return found;
}

const badge = () => one('[data-testid="artifact-access"]');
const trigger = () => one<HTMLButtonElement>("button[aria-controls]:not([data-testid])");
const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const radio = (index: 0 | 1) => {
  const found = radios()[index];
  if (!found) throw new Error("radio missing");
  return found;
};
const checked = () => radios().map((item) => item.getAttribute("aria-checked"));
const popover = () => document.querySelector('[aria-label="Sharing"]');

describe("who can open an artifact", () => {
  it("opens without publishing, goes public, and comes back", async () => {
    const api = shareApi();
    card(artifact());
    expect(badge().textContent).toBe("Private");

    await click(trigger());
    expect(api.methods).toEqual([]);
    expect(document.querySelector('[role="radiogroup"]')?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(radios().map((item) => item.textContent)).toEqual(["PrivateOnly you", "PublicAnyone with the link, no account needed"]);
    expect(checked()).toEqual(["true", "false"]);
    expect(document.querySelector('[data-testid="share-url"]')).toBeNull();

    await click(radio(0));
    expect(api.methods).toEqual([]);

    radio(1).focus();
    await click(radio(1));
    expect(api.methods).toEqual(["POST"]);
    expect(checked()).toEqual(["false", "true"]);
    expect(badge().textContent).toBe("Public");
    expect(badge().getAttribute("data-access")).toBe("private");
    expect(badge().getAttribute("data-public")).toBe("true");
    expect(trigger().textContent).toBe("Sharing");
    expect(one('[data-testid="share-url"]').textContent).toBe(shareUrl);
    expect(document.body.textContent).toContain("Switching back turns this link off for good. Going public again creates a new link.");
    expect(document.body.textContent).not.toContain("Stop sharing");
    expect(document.activeElement?.textContent).toBe("Copy link");
    expect(toast.success).toHaveBeenCalledWith("Public link created");

    await click(radio(0));
    expect(api.methods).toEqual(["POST", "DELETE"]);
    expect(popover()).not.toBeNull();
    expect(checked()).toEqual(["true", "false"]);
    expect(badge().textContent).toBe("Private");
    expect(badge().getAttribute("data-public")).toBe("false");
    expect(trigger().textContent).toBe("Share");
    expect(document.querySelector('[data-testid="share-url"]')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Public link revoked");
  });

  it("returns an organization artifact to the organization", async () => {
    const api = shareApi();
    card(artifact({ accessType: "org_shared" }));
    await click(trigger());
    expect(radio(0).textContent).toBe("OrganizationMembers of Local Organization");
    await click(radio(1));
    expect(badge().textContent).toBe("Public");
    expect(badge().getAttribute("data-access")).toBe("org_shared");
    await click(radio(0));
    expect(api.methods).toEqual(["POST", "DELETE"]);
    expect(badge().textContent).toBe("Organization shared");
    expect(radio(0).textContent).toBe("OrganizationMembers of Local Organization");
  });

  it("does not name an organization that is not the artifact's", async () => {
    shareApi();
    card(artifact({ accessType: "org_shared", organizationId: "other-org" }));
    await click(trigger());
    expect(radio(0).textContent).toBe("OrganizationMembers of your organization");
  });

  it("opens from the badge and reads an already public link with GET", async () => {
    const api = shareApi(open);
    card(artifact({ shared: true }));
    expect(badge().tagName).toBe("BUTTON");
    expect(badge().textContent).toBe("Public");
    expect(badge().getAttribute("aria-expanded")).toBe("false");

    await click(badge());
    expect(api.methods).toEqual(["GET"]);
    expect(badge().getAttribute("aria-expanded")).toBe("true");
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(one('[data-testid="share-url"]').textContent).toBe(shareUrl);

    await click(badge());
    expect(popover()).toBeNull();
    expect(api.methods).toEqual(["GET"]);
  });

  it("shows the true state when the link was turned off elsewhere", async () => {
    const api = shareApi(closed);
    card(artifact({ shared: true }));
    await click(trigger());
    expect(api.methods).toEqual(["GET"]);
    expect(checked()).toEqual(["true", "false"]);
    expect(badge().textContent).toBe("Private");
    expect(document.body.textContent).toContain("The public link was already turned off.");
  });

  it("moves focus with arrow keys without changing anything", async () => {
    const api = shareApi();
    card(artifact());
    await click(trigger());
    radio(0).focus();
    for (const key of ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "ArrowDown"]) {
      await act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
    }
    await settle();
    expect(document.activeElement).toBe(radio(1));
    expect(api.methods).toEqual([]);
    expect(checked()).toEqual(["true", "false"]);
    expect(radios().map((item) => item.tabIndex)).toEqual([0, -1]);
  });

  it("disables the options while pending and keeps the true state after an error", async () => {
    const api = shareApi();
    card(artifact());
    await click(trigger());

    let release = () => {};
    api.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.fail = "Sharing is unavailable right now.";
    await click(radio(1));
    expect(radios().map((item) => item.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    await click(radio(1));
    expect(api.methods).toEqual(["POST"]);

    release();
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Sharing is unavailable right now.");
    expect(radios().map((item) => item.getAttribute("aria-disabled"))).toEqual([null, null]);
    expect(checked()).toEqual(["true", "false"]);
    expect(badge().textContent).toBe("Private");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("stays public when revoking fails", async () => {
    const api = shareApi(open);
    card(artifact({ shared: true }));
    await click(trigger());
    api.fail = "Try again later.";
    await click(radio(0));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Try again later.");
    expect(checked()).toEqual(["false", "true"]);
    expect(badge().textContent).toBe("Public");
  });

  it("shows someone who is not the owner that it is public, as text", () => {
    card(artifact({ accessType: "org_shared", shared: true }), false);
    expect(badge().tagName).toBe("SPAN");
    expect(badge().textContent).toBe("Public");
    expect(badge().getAttribute("data-access")).toBe("org_shared");
  });

  it("keeps the viewer badge and Share button together", async () => {
    const api = shareApi();
    render(<ViewerScreen state={{ status: "ready", artifact: artifact(), organization, owner: true, share: closed }} />);
    await click(badge());
    expect(api.methods).toEqual([]);
    await click(radio(1));
    expect(badge().textContent).toBe("Public");
    expect(one('button[data-share-opener][data-slot="button"]').textContent).toBe("Sharing");
    await click(radio(0));
    expect(badge().textContent).toBe("Private");
    expect(one('button[data-share-opener][data-slot="button"]').textContent).toBe("Share");
  });

  it("keeps the viewer badge static for a reader", () => {
    render(<ViewerScreen state={{ status: "ready", artifact: artifact({ shared: true }), organization, owner: false, share: null }} />);
    expect(badge().tagName).toBe("SPAN");
    expect(badge().textContent).toBe("Public");
  });
});
