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
import { keepLink } from "../src/components/share-control";
import { ViewerScreen } from "../src/viewer/viewer-screen";

const id = "123e4567-e89b-42d3-a456-426614174000";
const projectId = "223e4567-e89b-42d3-a456-426614174020";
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
    projectId: null,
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

/** Share and access endpoints that keep state. `fail` answers the next request with an error. */
function shareApi(initial: ShareState = closed, accessType: ArtifactDto["accessType"] = "private") {
  const api = {
    methods: [] as string[],
    state: initial,
    accessType,
    fail: null as string | null,
    failOn: null as string | null,
    failCode: "INTERNAL_ERROR",
    context: organization,
    hold: null as Promise<void> | null
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    // The viewer also loads its artifact frame through fetch.
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (String(input).endsWith("/context")) {
      return json({ user: { id: "local-user", name: "Local User" }, organization: api.context });
    }
    const body = init?.method === "PATCH" ? JSON.parse(String(init.body)) : null;
    if (!body && !String(input).endsWith("/share")) return new Response("<p>Hello</p>");
    const method = body ? `PATCH ${[body.accessType, body.organizationId].filter(Boolean).join(" ")}` : init?.method ?? "GET";
    api.methods.push(method);
    await api.hold;
    if (api.fail && (!api.failOn || method === api.failOn)) {
      const message = api.fail;
      api.fail = null;
      return new Response(JSON.stringify({ error: { code: api.failCode, message } }), {
        status: api.failCode === "ORGANIZATION_CHANGED" ? 409 : 500,
        headers: { "content-type": "application/json" }
      });
    }
    if (body) {
      api.accessType = body.accessType;
      return json({
        artifact: artifact({ accessType: api.accessType, shared: api.state.shared, passwordProtected: api.state.passwordProtected })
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

function card(item: ArtifactDto, canShare = true, props: Partial<Parameters<typeof ArtifactCard>[0]> = {}) {
  return render(
    <ul>
      <ArtifactCard artifact={item} now={Date.parse("2026-11-22T12:02:00.000Z")} canShare={canShare} organization={organization} {...props} />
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
const trigger = () => one<HTMLButtonElement>("button[aria-controls]");
const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const radio = (index: 0 | 1) => {
  const found = radios()[index];
  if (!found) throw new Error("radio missing");
  return found;
};
const checked = () => radios().map((item) => item.getAttribute("aria-checked"));
const publicLink = () => one<HTMLButtonElement>('[role="switch"]');
const linkOn = () => publicLink().getAttribute("aria-checked") === "true";
const popover = () => document.querySelector('[aria-label="Sharing"]');

async function openMenu() {
  const more = one<HTMLButtonElement>('button[aria-label="More actions"]');
  await act(async () => {
    more.focus();
    more.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

const menuItems = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim() ?? "");

async function chooseFromMenu(name: string) {
  await openMenu();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((found) => found.textContent?.trim() === name);
  if (!item) throw new Error(`${name} missing`);
  await click(item);
}

function dialogButton(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (button) => button.textContent?.trim() === name
  );
  if (!found) throw new Error(`${name} missing`);
  return found;
}

describe("who can open an artifact", () => {
  it("opens without publishing, and turns the public link on and off", async () => {
    const api = shareApi();
    card(artifact());
    expect(badge().textContent).toBe("Private");

    await click(trigger());
    expect(api.methods).toEqual([]);
    const group = one('[role="radiogroup"]');
    expect(document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Who can open this on Factrove");
    expect(radios().map((item) => item.textContent)).toEqual(["PrivateOnly you", "OrganizationMembers of Local Organization"]);
    expect(checked()).toEqual(["true", "false"]);
    expect(document.activeElement).toBe(radio(0));
    expect(linkOn()).toBe(false);
    expect(document.querySelector(`label[for="${publicLink().id}"]`)?.textContent).toBe("Public link");
    expect(document.querySelector('[data-testid="share-url"]')).toBeNull();

    await click(radio(0));
    expect(api.methods).toEqual([]);

    await click(publicLink());
    expect(api.methods).toEqual(["POST"]);
    expect(linkOn()).toBe(true);
    expect(checked()).toEqual(["true", "false"]);
    expect(badge().textContent).toBe("Public link");
    expect(badge().getAttribute("data-access")).toBe("private");
    expect(badge().getAttribute("data-public")).toBe("true");
    expect(trigger().textContent).toBe("Sharing");
    expect(one('[data-testid="share-url"]').textContent).toBe(shareUrl);
    expect(document.body.textContent).toContain("Turning this off ends this link for good.");
    expect(toast.success).toHaveBeenCalledWith("Public link created");

    await click(publicLink());
    expect(api.methods).toEqual(["POST", "DELETE"]);
    expect(popover()).not.toBeNull();
    expect(linkOn()).toBe(false);
    expect(badge().textContent).toBe("Private");
    expect(trigger().textContent).toBe("Share");
    expect(document.querySelector('[data-testid="share-url"]')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Public link revoked");
  });

  it("keeps an organization artifact shared with the organization while its link is on", async () => {
    const api = shareApi(closed, "org_shared");
    card(artifact({ accessType: "org_shared" }));
    await click(trigger());
    await click(publicLink());
    expect(checked()).toEqual(["false", "true"]);
    expect(linkOn()).toBe(true);
    expect(badge().textContent).toBe("Organization + public link");
    expect(document.body.textContent).toContain("Turning this off ends this link for good.");
    await click(publicLink());
    expect(api.methods).toEqual(["POST", "DELETE"]);
    expect(checked()).toEqual(["false", "true"]);
    expect(badge().textContent).toBe("Organization shared");
  });

  it("explains each option in its own help tooltip without choosing it", async () => {
    const api = shareApi();
    card(artifact());
    await click(trigger());
    for (const [name, text] of [
      ["Private", "Only you can open this when you are logged in to Factrove."],
      ["Organization", "People logged in to Factrove can open this if they are members of Local Organization."]
    ]) {
      const help = one<HTMLButtonElement>(`button[aria-label="About ${name}"]`);
      expect(help.closest('[role="radio"]')).toBeNull();
      await click(help);
      expect([...document.querySelectorAll('[role="tooltip"]')].map((tip) => tip.textContent)).toEqual([text]);
    }
    expect(api.methods).toEqual([]);
    expect(checked()).toEqual(["true", "false"]);
  });

  it("does not name an organization that is not the artifact's", async () => {
    shareApi();
    card(artifact({ accessType: "org_shared", organizationId: "other-org" }));
    await click(trigger());
    expect(radio(1).textContent).toBe("OrganizationMembers of your organization");
  });

  for (const [from, linked, to, calls, linkAfter] of [
    ["private", false, "org_shared", ["PATCH org_shared local-org"], false],
    ["private", true, "org_shared", ["GET", "PATCH org_shared local-org", "GET"], true],
    ["org_shared", false, "private", ["PATCH private"], false],
    ["org_shared", true, "private", ["GET", "PATCH private", "GET"], true]
  ] as const) {
    for (const surface of ["library", "viewer"]) {
      it(`goes from ${from} to ${to} in the ${surface} ${linked ? "with" : "without"} a public link`, async () => {
        const share = linked ? open : closed;
        const api = shareApi(share, from);
        const item = artifact({ accessType: from, shared: linked });
        if (surface === "library") card(item);
        else render(<ViewerScreen state={{ status: "ready", artifact: item, organization, owner: true, share }} />);
        await click(trigger());
        await click(radio(to === "private" ? 0 : 1));
        expect(api.methods).toEqual(calls);
        expect(api.accessType).toBe(to);
        expect(api.state.shared).toBe(linkAfter);
        expect(checked()).toEqual([String(to === "private"), String(to === "org_shared")]);
        expect(linkOn()).toBe(linkAfter);
        expect(document.querySelector('[data-testid="share-url"]')?.textContent).toBe(linkAfter ? shareUrl : undefined);
        expect(badge().textContent).toBe(
          linkAfter
            ? to === "private" ? "Public link" : "Organization + public link"
            : to === "private" ? "Private" : "Organization shared"
        );
        expect(radio(0).textContent).toBe(linkAfter ? "PrivateOnly you, plus anyone with the public link" : "PrivateOnly you");
        if (to === "private") {
          expect(vi.mocked(toast.success).mock.calls[0]).toEqual(
            linkAfter ? ["Made private", { description: "The public link still works." }] : ["Made private"]
          );
          await click(one('button[aria-label="About Private"]'));
          expect(one('[role="tooltip"]').textContent?.includes("Anyone with the public link can still open it.")).toBe(linkAfter);
        }
        expect(trigger().textContent).toBe(linkAfter ? "Sharing" : "Share");
        expect(document.querySelector('[role="dialog"][data-testid]')).toBeNull();
        expect(popover()).not.toBeNull();
        expect(toast.success).toHaveBeenCalledTimes(1);
      });
    }
  }

  it("shows a link made on another page once an access change reports it", async () => {
    const api = shareApi(open);
    card(artifact());
    await click(trigger());
    expect(linkOn()).toBe(false);
    await click(radio(1));
    expect(api.methods).toEqual(["PATCH org_shared local-org", "GET"]);
    expect(linkOn()).toBe(true);
    expect(one('[data-testid="share-url"]').textContent).toBe(shareUrl);
  });

  it("shows the live link when it was replaced on another page before an access change", async () => {
    const api = shareApi(open, "org_shared");
    card(artifact({ accessType: "org_shared", shared: true }));
    await click(trigger());
    const replaced = shareUrl.replace(/a+$/, "b".repeat(43));
    api.state = { ...open, shareUrl: replaced };
    await click(radio(0));
    expect(one('[data-testid="share-url"]').textContent).toBe(replaced);
  });

  it("says the access was changed when only reading the link fails", async () => {
    const api = shareApi(open, "org_shared");
    card(artifact({ accessType: "org_shared" }));
    await click(trigger());
    api.fail = "Unavailable.";
    api.failOn = "GET";
    await click(radio(0));
    expect(api.methods).toEqual(["PATCH private", "GET"]);
    expect(checked()).toEqual(["true", "false"]);
    expect(linkOn()).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Access was changed, but the public link could not be loaded. Close this panel and open it again."
    );
  });

  it("keeps the locked-out warning when only the access changes", () => {
    const locked = { ...open, passwordProtected: true, guessesLockedOut: true };
    expect(keepLink(locked, { shared: true, passwordProtected: true })).toEqual(locked);
    expect(keepLink(locked, { shared: false, passwordProtected: false })).toEqual(closed);
  });

  it("keeps the access and the link when an access change fails", async () => {
    const api = shareApi(open);
    card(artifact({ shared: true }));
    await click(trigger());
    api.fail = "Try again later.";
    await click(radio(1));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Try again later.");
    expect(checked()).toEqual(["true", "false"]);
    expect(linkOn()).toBe(true);
    expect(one('[data-testid="share-url"]').textContent).toBe(shareUrl);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("names the new organization and asks again when it changed", async () => {
    const api = shareApi();
    card(artifact());
    await click(trigger());
    api.fail = "Your organization changed.";
    api.failCode = "ORGANIZATION_CHANGED";
    api.context = { id: "next-org", name: "Next Organization" };
    await click(radio(1));
    expect(checked()).toEqual(["true", "false"]);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Your organization changed.");
    expect(radio(1).textContent).toBe("OrganizationMembers of Next Organization");
    await click(radio(1));
    expect(api.methods).toEqual(["PATCH org_shared local-org", "PATCH org_shared next-org"]);
  });

  it("shows Organization but disables it without a current organization", async () => {
    const api = shareApi();
    card(artifact(), true, { organization: null });
    await click(trigger());
    expect(radio(1).textContent).toBe("OrganizationYou are not in an organization");
    expect(radio(1).getAttribute("aria-disabled")).toBe("true");
    await click(radio(1));
    expect(api.methods).toEqual([]);
  });

  it("keeps a row made private in the organization list until the panel closes", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    shareApi(closed, "org_shared");
    card(artifact({ accessType: "org_shared" }), true, { organizationList: true });
    await click(trigger());
    await click(radio(0));
    expect(reload).not.toHaveBeenCalled();
    await click(radio(1));
    await click(trigger());
    expect(reload).not.toHaveBeenCalled();
    await click(trigger());
    await click(radio(0));
    await click(trigger());
    expect(reload).toHaveBeenCalledTimes(1);
    reload.mockRestore();
  });

  it("keeps the badge as text", async () => {
    const api = shareApi(open);
    card(artifact({ shared: true }));
    expect(badge().tagName).toBe("SPAN");
    expect(badge().hasAttribute("aria-expanded")).toBe(false);
    expect(badge().querySelector("svg")).toBeNull();
    await click(badge());
    expect(popover()).toBeNull();
    expect(api.methods).toEqual([]);
  });

  it("reads an already public link with GET", async () => {
    const api = shareApi(open);
    card(artifact({ shared: true }));
    await click(trigger());
    expect(api.methods).toEqual(["GET"]);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(one('[data-testid="share-url"]').textContent).toBe(shareUrl);
    expect(one('[data-testid="share-url"]').getAttribute("title")).toBe(shareUrl);
    await click(trigger());
    expect(popover()).toBeNull();
    expect(api.methods).toEqual(["GET"]);
  });

  it("says the password ends with the link, and hides the link while the password is edited", async () => {
    shareApi({ ...open, passwordProtected: true });
    card(artifact({ shared: true, passwordProtected: true }));
    await click(trigger());
    expect(document.body.textContent).toContain(
      "Turning this off ends this link and its password for good."
    );
    const change = [...document.querySelectorAll("button")].find((button) => button.textContent === "Change password");
    if (!change) throw new Error("change password missing");
    await click(change);
    expect(document.querySelector('input[name="share-password"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="share-url"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Turning this off");
  });

  it("shows the true state when the link was turned off elsewhere", async () => {
    const api = shareApi(closed);
    card(artifact({ shared: true }));
    await click(trigger());
    expect(api.methods).toEqual(["GET"]);
    expect(checked()).toEqual(["true", "false"]);
    expect(badge().textContent).toBe("Private");
    expect(linkOn()).toBe(false);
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
    await click(publicLink());
    expect(radios().map((item) => item.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    expect(publicLink().getAttribute("aria-disabled")).toBe("true");
    await click(radio(1));
    await click(publicLink());
    expect(api.methods).toEqual(["POST"]);

    release();
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Sharing is unavailable right now.");
    expect(radios().map((item) => item.getAttribute("aria-disabled"))).toEqual([null, null]);
    expect(linkOn()).toBe(false);
    expect(badge().textContent).toBe("Private");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("stays public when revoking fails", async () => {
    const api = shareApi(open);
    card(artifact({ shared: true }));
    await click(trigger());
    api.fail = "Try again later.";
    await click(publicLink());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Try again later.");
    expect(linkOn()).toBe(true);
    expect(badge().textContent).toBe("Public link");
  });

  it("makes an organization artifact private from the row menu and updates everything", async () => {
    const methods: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(`${init?.method ?? "GET"} ${String(init?.body ?? "")}`);
      return new Response(JSON.stringify({ artifact: artifact({ shared: true, passwordProtected: true }) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });
    card(artifact({ accessType: "org_shared", shared: true, passwordProtected: true }));
    await chooseFromMenu("Make private");
    const dialog = one('[role="dialog"]');
    expect(dialog.textContent).toContain(
      "Members of Local Organization will no longer be able to open it. Its public link stays on, so anyone with the link and its password can still open it. You can turn the link off in Share."
    );
    await click(dialogButton("Make private"));
    expect(methods).toEqual(['PATCH {"accessType":"private"}']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(badge().textContent).toBe("Public password protected link");
    expect(badge().getAttribute("data-access")).toBe("private");
    expect(trigger().textContent).toContain("Sharing");
    expect(toast.success).toHaveBeenCalledWith("Made private", { description: "The public link still works." });
    await openMenu();
    expect(menuItems()).toContain("Share with Local Organization");
    expect(menuItems()).not.toContain("Make private");
  });

  it("clears the viewer project badge when organization sharing moves the artifact into the active organization", async () => {
    const api = shareApi(closed, "private");
    render(
      <ViewerScreen
        state={{
          status: "ready",
          artifact: artifact({ organizationId: "source-org", projectId }),
          organization,
          owner: true,
          share: closed
        }}
      />
    );
    expect(document.querySelector('[data-testid="artifact-project"]')).not.toBeNull();

    await click(trigger());
    await click(radio(1));

    expect(api.methods).toEqual(["PATCH org_shared local-org"]);
    expect(badge().getAttribute("data-access")).toBe("org_shared");
    expect(document.querySelector('[data-testid="artifact-project"]')).toBeNull();
  });

  it("clears the viewer project badge from the menu share flow and reports the moved organization", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/context")) {
        return json({ user: { id: "local-user", name: "Local User" }, organization });
      }
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        calls.push({ method: init.method, body });
        return json({
          artifact: artifact({
            accessType: "org_shared",
            organizationId: organization.id,
            projectId: null
          })
        });
      }
      return new Response("<p>Hello</p>");
    });
    render(
      <ViewerScreen
        state={{
          status: "ready",
          artifact: artifact({ organizationId: "source-org", projectId }),
          organization,
          owner: true,
          share: closed
        }}
      />
    );
    expect(document.querySelector('[data-testid="artifact-project"]')).not.toBeNull();

    await chooseFromMenu("Share with Local Organization");
    await click(dialogButton("Share with Local Organization"));

    expect(calls).toEqual([
      { method: "PATCH", body: { accessType: "org_shared", organizationId: organization.id } }
    ]);
    expect(toast.success).toHaveBeenCalledWith("Shared with ⁨Local Organization⁩");
    expect(badge().getAttribute("data-access")).toBe("org_shared");
    expect(document.querySelector('[data-testid="artifact-project"]')).toBeNull();
  });

  it("keeps the dialog and the true state when making private fails, from the viewer", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "PATCH") return new Response("<p>Hello</p>");
      return new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Try again later." } }), {
        status: 500,
        headers: { "content-type": "application/json" }
      });
    });
    render(
      <ViewerScreen
        state={{ status: "ready", artifact: artifact({ accessType: "org_shared" }), organization, owner: true, share: closed }}
      />
    );
    await chooseFromMenu("Make private");
    expect(one('[role="dialog"]').textContent).not.toContain("public link");
    await click(dialogButton("Make private"));
    expect(one('[role="dialog"] [role="alert"]').textContent).toBe("Try again later.");
    expect(badge().textContent).toBe("Organization shared");
  });

  it("offers no access change to someone who is not the owner", async () => {
    render(
      <ViewerScreen
        state={{ status: "ready", artifact: artifact({ accessType: "org_shared" }), organization, owner: false, share: null }}
      />
    );
    expect(document.querySelector("button[aria-controls]")).toBeNull();
    await openMenu();
    expect(menuItems()).not.toContain("Make private");
    expect(menuItems().join()).not.toContain("Share with");
  });

  it("shows someone who is not the owner that it is public, as text", () => {
    card(artifact({ accessType: "org_shared", shared: true }), false);
    expect(badge().tagName).toBe("SPAN");
    expect(badge().textContent).toBe("Organization + public link");
    expect(badge().getAttribute("data-access")).toBe("org_shared");
  });

  it.each([
    [false, "Public link"],
    [true, "Public password protected link"]
  ])("keeps one button icon and names the link in the badge, with password %s", (passwordProtected, label) => {
    const share = { ...open, passwordProtected };
    render(
      <ViewerScreen
        state={{ status: "ready", artifact: artifact({ shared: true, passwordProtected }), organization, owner: true, share }}
      />
    );
    expect(badge().textContent).toBe(label);
    expect(trigger().querySelector("svg")?.classList.contains("lucide-link-2")).toBe(true);
  });

  it.each([
    [false, "anyone with the direct link can open it."],
    [true, "anyone with the direct link and its password can open it."]
  ])("explains a private artifact's public link in a tooltip, with password %s", async (passwordProtected, ending) => {
    card(artifact({ shared: true, passwordProtected }));
    expect(badge().tabIndex).toBe(0);
    expect(badge().classList.contains("decoration-dotted")).toBe(true);
    await click(badge());
    expect(one('[role="tooltip"]').textContent).toBe(
      `People in your organization can't open this artifact with their Factrove login. Only you or ${ending}`
    );
  });

  it("says in a tooltip that only the creator can open a private artifact", async () => {
    card(artifact());
    expect(badge().textContent).toBe("Private");
    expect(badge().tabIndex).toBe(0);
    expect(badge().classList.contains("decoration-dotted")).toBe(true);
    await click(badge());
    expect(one('[role="tooltip"]').textContent).toBe("Only you can open this artifact.");
  });

  it.each([
    { accessType: "org_shared", shared: false },
    { accessType: "org_shared", shared: true }
  ] as const)("has no badge tooltip for $accessType with shared $shared", async (access) => {
    card(artifact(access));
    expect(badge().tabIndex).toBe(-1);
    expect(badge().classList.contains("decoration-dotted")).toBe(false);
    await click(badge());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("does not show a tooltip by itself when a pressed organization badge becomes private", async () => {
    shareApi(closed, "org_shared");
    card(artifact({ accessType: "org_shared" }));
    await click(badge());
    await click(trigger());
    await click(radio(0));
    expect(badge().textContent).toBe("Private");
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("keeps naming the organization when its link has a password", () => {
    card(artifact({ accessType: "org_shared", shared: true, passwordProtected: true }), false);
    expect(badge().textContent).toBe("Organization + password link");
  });

  it("keeps the viewer badge and Share button together", async () => {
    const api = shareApi();
    render(<ViewerScreen state={{ status: "ready", artifact: artifact(), organization, owner: true, share: closed }} />);
    expect(badge().tagName).toBe("SPAN");
    await click(trigger());
    expect(api.methods).toEqual([]);
    await click(publicLink());
    expect(badge().textContent).toBe("Public link");
    expect(trigger().textContent).toBe("Sharing");
    await click(publicLink());
    expect(badge().textContent).toBe("Private");
    expect(trigger().textContent).toBe("Share");
  });

  it("keeps the viewer badge static for a reader", () => {
    render(<ViewerScreen state={{ status: "ready", artifact: artifact({ shared: true }), organization, owner: false, share: null }} />);
    expect(badge().tagName).toBe("SPAN");
    expect(badge().textContent).toBe("Public link");
  });
});
