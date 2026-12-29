/**
 * @vitest-environment happy-dom
 */
import { act } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import type { ArtifactDto, ContextEnvelope } from "@factrove/contracts";
import { MyArtifacts } from "../src/library/my-artifacts";
import { LibraryRefreshLink, SharedSwitchProvider } from "../src/library/shared-switch";

const context: ContextEnvelope = {
  user: { id: "local-user", name: "Local User" },
  organization: { id: "local-org", name: "Local Organization" }
};
const firstId = "123e4567-e89b-42d3-a456-426614174000";
const secondId = "123e4567-e89b-42d3-a456-426614174001";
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

function artifact(id: string, name: string, overrides: Partial<ArtifactDto> = {}): ArtifactDto {
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    projectId: null,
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
    passwordProtected: false,
    ...overrides
  };
}

/** Access changes answer with the listed artifact and its new access. */
function accessApi(items: ArtifactDto[]) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const item = items.find((entry) => url.includes(entry.id));
    const body = url.endsWith("/context")
      ? context
      : init?.method === "PATCH"
        ? { artifact: { ...item, accessType: JSON.parse(String(init.body)).accessType } }
        : { share: { shared: item?.shared, shareUrl: null, passwordProtected: false } };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
}

function render(items: ArtifactDto[], showShared = false) {
  accessApi(items);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const draw = (next: ArtifactDto[]) =>
    act(() => {
      root?.render(
        <SharedSwitchProvider initial={showShared}>
          <LibraryRefreshLink view="mine" />
          <MyArtifacts context={context} now={Date.parse("2026-11-22T12:02:00.000Z")} items={next} />
        </SharedSwitchProvider>
      );
    });
  draw(items);
  return draw;
}

async function settle() {
  for (let turn = 0; turn < 3; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error("nothing to click");
  await act(async () => {
    element.click();
  });
  await settle();
}

const row = (id: string) => document.getElementById(`artifact-access-${id}`)?.closest("li") ?? null;
const toggle = () => document.getElementById("org-shared-switch");
const toggleLabel = () => document.querySelector('label[for="org-shared-switch"]')?.textContent;
const refreshHref = () => document.querySelector('a[aria-label="Refresh"]')?.getAttribute("href");
const names = (list: Element | null | undefined) =>
  [...(list?.querySelectorAll(".ft-artifact-title a") ?? [])].map((link) => link.textContent);
const sharedNames = () => names(document.getElementById("org-shared"));
const privateNames = () => names(document.querySelector("ul"));
const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.trim() === text);

async function chooseFromMenu(id: string, name: string) {
  const more = row(id)?.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
  await act(async () => {
    more?.focus();
    more?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await click(byText('[role="menuitem"]', name));
}

const confirm = (name: string) => click(byText('[role="dialog"] button', name));

describe("moving rows between the My artifacts lists", () => {
  it("moves a shared row out of sight, shows the toggle, and focuses it", async () => {
    render([artifact(firstId, "Plan"), artifact(secondId, "Notes")]);
    expect(toggle()).toBeNull();

    await chooseFromMenu(firstId, "Share with Local Organization");
    await confirm("Share with Local Organization");

    expect(privateNames()).toEqual(["Notes"]);
    expect(toggleLabel()).toBe("Show artifacts I shared with the organization1");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(toggle());
    expect(toast.success).toHaveBeenCalledWith("Shared with \u2068Local Organization\u2069");
  });

  it("moves a shared row into the visible second list and follows it with focus", async () => {
    render([artifact(firstId, "Plan"), artifact(secondId, "Notes", { accessType: "org_shared" })], true);

    await chooseFromMenu(firstId, "Share with Local Organization");
    await confirm("Share with Local Organization");

    expect(sharedNames()).toEqual(["Plan", "Notes"]);
    expect(document.body.textContent).toContain("You have no private artifacts.");
    expect(document.body.textContent).not.toContain("Upload your first artifact");
    expect(toggleLabel()).toContain("organization2");
    expect(document.activeElement).toBe(document.getElementById(`artifact-access-${firstId}`));
  });

  it("moves a row made private up, keeping its public link and the toast about it", async () => {
    render([artifact(firstId, "Plan", { accessType: "org_shared", shared: true })], true);

    await chooseFromMenu(firstId, "Make private");
    await confirm("Make private");

    expect(privateNames()).toEqual(["Plan"]);
    expect(document.getElementById("org-shared")).toBeNull();
    expect(toggle()).toBeNull();
    expect(row(firstId)?.textContent).toContain("Private + public link");
    expect(toast.success).toHaveBeenCalledWith("Made private", { description: "The public link still works." });
    expect(document.activeElement).toBe(document.getElementById(`artifact-access-${firstId}`));
  });

  it("leaves the row where it is until the Share panel closes", async () => {
    render([artifact(firstId, "Plan"), artifact(secondId, "Notes")]);
    const share = () => row(firstId)?.querySelector<HTMLButtonElement>("button[aria-controls]");

    await click(share());
    await click(document.querySelectorAll('[role="radio"]')[1]);

    expect(document.querySelector('[aria-label="Sharing"]')).not.toBeNull();
    expect(privateNames()).toEqual(["Plan", "Notes"]);
    expect(toggle()).toBeNull();

    await click(share());

    expect(privateNames()).toEqual(["Notes"]);
    expect(document.activeElement).toBe(toggle());
  });

  it("shows and hides the shared list at once, keeping focus, the URL, history state, and Refresh in step", async () => {
    window.history.replaceState(null, "", "/");
    const replace = vi.spyOn(window.history, "replaceState");
    render([artifact(firstId, "Plan"), artifact(secondId, "Notes", { accessType: "org_shared" })]);
    const control = toggle();
    expect(control?.getAttribute("role")).toBe("switch");
    expect(sharedNames()).toEqual([]);
    control?.focus();

    await click(control);
    expect(control?.getAttribute("aria-checked")).toBe("true");
    expect(sharedNames()).toEqual(["Notes"]);
    expect(toggleLabel()).toBe("Show artifacts I shared with the organization1");
    expect(document.activeElement).toBe(control);
    expect(replace).toHaveBeenLastCalledWith(null, "", "/?shared=1");
    expect(refreshHref()).toBe("/?shared=1");

    await click(document.querySelector('label[for="org-shared-switch"]'));
    expect(control?.getAttribute("aria-checked")).toBe("false");
    expect(sharedNames()).toEqual([]);
    expect(replace).toHaveBeenLastCalledWith(null, "", "/");
    expect(refreshHref()).toBe("/");
    replace.mockRestore();
  });

  it("takes a newer list from the server over its own moves", async () => {
    const items = [artifact(firstId, "Plan")];
    const draw = render(items);
    await chooseFromMenu(firstId, "Share with Local Organization");
    await confirm("Share with Local Organization");
    expect(toggle()).not.toBeNull();

    draw([artifact(firstId, "Renamed elsewhere")]);

    expect(privateNames()).toEqual(["Renamed elsewhere"]);
    expect(toggle()).toBeNull();
  });
});
