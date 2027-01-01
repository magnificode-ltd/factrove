/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const list = vi.fn();
const create = vi.fn();
const remove = vi.fn();
const getOrganizationSettings = vi.fn();
const listOrganizationMembers = vi.fn();
const previewOrganizationSettings = vi.fn();
const updateOrganizationSettings = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getOrganizationSettings,
    listOrganizationMembers,
    previewOrganizationSettings,
    updateOrganizationSettings,
  }),
}));

vi.mock("@/auth/client", () => ({
  authClient: {
    apiKey: {
      list: () => list(),
      create: (input: { name: string; expiresIn?: number | null }) => create(input),
      delete: (input: { keyId: string }) => remove(input)
    }
  }
}));

import { FactroveApiError } from "@factrove/api-client";
import ApiKeysPage from "../src/app/(browse)/account/api-keys/page";
import { expectSecondaryHeader } from "./secondary-header";

let root: Root | undefined;

const DAYS_30 = "2592000";
const DAYS_90 = "7776000";

beforeEach(() => {
  settings(null, "member");
});

function settings(limit: number | null, role: "owner" | "member") {
  getOrganizationSettings.mockResolvedValue({ apiKeyMaxExpiresIn: limit });
  listOrganizationMembers.mockResolvedValue({ caller: { id: "member-ada", role } });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  list.mockReset();
  create.mockReset();
  remove.mockReset();
  getOrganizationSettings.mockReset();
  listOrganizationMembers.mockReset();
  previewOrganizationSettings.mockReset();
  updateOrganizationSettings.mockReset();
});

describe("API keys page", () => {
  it("renders the shared secondary header with one back control and sign out", async () => {
    list.mockResolvedValue({ data: { apiKeys: [] }, error: null });
    const container = await render(<ApiKeysPage />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(container.querySelector("main")?.className).toBe(
      "mx-auto w-full max-w-6xl px-5 py-10 sm:px-8 sm:py-14",
    );
  });

  it("sends a signed-in user with no organization to onboarding", async () => {
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    list.mockResolvedValue({
      data: null,
      error: { status: 403, code: "ORGANIZATION_SETUP_REQUIRED", message: "Create an organization to continue." }
    });
    await render(<ApiKeysPage />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(assigned).toHaveBeenCalledWith("/onboarding");
    assigned.mockRestore();
  });

  it("says keys belong to the organization and that earlier keys were removed", async () => {
    list.mockResolvedValue({ data: { apiKeys: [] }, error: null });
    const container = await render(<ApiKeysPage />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("API keys belong to this organization");
    expect(container.textContent).toContain("Any member can create, see, and revoke them");
    expect(container.textContent).toContain("removed keys created before they belonged to an organization");
    expect(container.textContent).toContain("expires in 90 days");
    const expiry = container.querySelector("select");
    expect(expiry?.value).toBe("7776000");
  });

  it("sends the selected lifetime and shows when a key expires", async () => {
    list.mockResolvedValue({
      data: {
        apiKeys: [{ id: "key-1", name: "cli", start: "ftrv_example1", expiresAt: "2026-06-12T00:00:00.000Z" }],
      },
      error: null,
    });
    create.mockResolvedValue({ data: { key: "ftrv_created" }, error: null });
    const container = await render(<ApiKeysPage />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const formatted = new Intl.DateTimeFormat("en", {
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(new Date("2026-06-12T00:00:00.000Z"));
    expect(container.textContent).toContain(`Expires ${formatted}`);
    const name = container.querySelector<HTMLInputElement>("input[name='name']");
    const expiry = container.querySelector<HTMLSelectElement>("select[name='expiresIn']");
    const form = container.querySelector("form");
    if (!name || !expiry || !form) {
      throw new Error("API key form is missing");
    }
    name.value = "cli";
    expiry.value = "none";
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(create).toHaveBeenCalledWith({ name: "cli", expiresIn: null });
  });

  it("hides choices over the limit, picks a valid default, and tells a member the limit", async () => {
    settings(2_592_000, "member");
    list.mockResolvedValue({ data: { apiKeys: [] }, error: null });
    create.mockResolvedValue({ data: { key: "ftrv_created" }, error: null });
    const container = await render(<ApiKeysPage />);
    await flush();
    const expiry = container.querySelector<HTMLSelectElement>("select[name='expiresIn']");
    expect([...(expiry?.options ?? [])].map((option) => option.value)).toEqual([DAYS_30]);
    expect(expiry?.value).toBe(DAYS_30);
    expect(container.textContent).toContain("This organization limits API keys to 30 days.");
    expect(container.textContent).not.toContain("no expiry");
    expect(container.querySelector("#key-limit")).toBeNull();
    const name = container.querySelector<HTMLInputElement>("input[name='name']");
    if (name) {
      name.value = "cli";
    }
    await submit(container.querySelector("form"));
    expect(create).toHaveBeenCalledWith({ name: "cli", expiresIn: 2_592_000 });
  });

  it("keeps 90 days as the default under a 365 day limit", async () => {
    settings(31_536_000, "member");
    list.mockResolvedValue({ data: { apiKeys: [] }, error: null });
    const container = await render(<ApiKeysPage />);
    await flush();
    const expiry = container.querySelector<HTMLSelectElement>("select[name='expiresIn']");
    expect([...(expiry?.options ?? [])].map((option) => option.value)).toEqual([DAYS_30, DAYS_90, "31536000"]);
    expect(expiry?.value).toBe(DAYS_90);
  });

  it("previews the shortened keys before an owner saves a limit", async () => {
    settings(null, "owner");
    list.mockResolvedValue({ data: { apiKeys: [] }, error: null });
    previewOrganizationSettings.mockResolvedValue({
      apiKeyMaxExpiresIn: 2_592_000,
      count: 2,
      expiresAt: "2027-01-31T12:00:00.000Z",
      apiKeys: [
        { id: "k1", name: "ci", creatorName: "Bea" },
        { id: "k2", name: "laptop", creatorName: "Ada" },
      ],
    });
    updateOrganizationSettings.mockResolvedValue({ settings: { apiKeyMaxExpiresIn: 2_592_000 }, shortenedApiKeys: 2 });
    const container = await render(<ApiKeysPage />);
    await flush();
    await choose(container, DAYS_30);
    await submit(container.querySelector("form[aria-label='Maximum key lifetime']"));
    expect(previewOrganizationSettings).toHaveBeenCalledWith({ apiKeyMaxExpiresIn: 2_592_000 });
    expect(updateOrganizationSettings).not.toHaveBeenCalled();
    const dialog = document.querySelector("[data-testid='api-key-limit-dialog']");
    const date = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" })
      .format(new Date("2027-01-31T12:00:00.000Z"));
    expect(dialog?.textContent).toContain(`2 keys will be shortened to expire on ${date}.`);
    expect(dialog?.textContent).toContain("Shortening is permanent. Turning the limit off does not restore the old dates.");
    expect(dialog?.textContent).toContain("ci");
    expect(dialog?.textContent).toContain("Created by Bea");
    expect(dialog?.textContent).toContain("laptop");
    await click(button(dialog, "Save and shorten 2 keys"));
    expect(updateOrganizationSettings).toHaveBeenCalledWith({ apiKeyMaxExpiresIn: 2_592_000 });
    expect(document.querySelector("[data-testid='api-key-limit-dialog']")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLSelectElement>("select[name='expiresIn']")?.options).toHaveLength(1);
  });

  it("saves nothing when the owner cancels, and removes a limit without a preview", async () => {
    settings(2_592_000, "owner");
    list.mockResolvedValue({ data: { apiKeys: [] }, error: null });
    previewOrganizationSettings.mockResolvedValue({
      apiKeyMaxExpiresIn: 7_776_000, count: 0, expiresAt: "2027-01-31T12:00:00.000Z", apiKeys: [],
    });
    updateOrganizationSettings.mockResolvedValue({ settings: { apiKeyMaxExpiresIn: null }, shortenedApiKeys: 0 });
    const container = await render(<ApiKeysPage />);
    await flush();
    await choose(container, DAYS_90);
    await submit(container.querySelector("form[aria-label='Maximum key lifetime']"));
    const dialog = document.querySelector("[data-testid='api-key-limit-dialog']");
    expect(dialog?.textContent).toContain("No existing keys will be shortened.");
    await click(button(dialog, "Cancel"));
    expect(updateOrganizationSettings).not.toHaveBeenCalled();
    await choose(container, "none");
    await submit(container.querySelector("form[aria-label='Maximum key lifetime']"));
    expect(previewOrganizationSettings).toHaveBeenCalledTimes(1);
    expect(updateOrganizationSettings).toHaveBeenCalledWith({ apiKeyMaxExpiresIn: null });
    expect(container.querySelector<HTMLSelectElement>("select[name='expiresIn']")?.options).toHaveLength(4);
  });

  it("still lists keys when the settings are refused for a suspended organization", async () => {
    getOrganizationSettings.mockRejectedValue(
      new FactroveApiError("Access to this organization is suspended.", { status: 403, code: "ACCESS_SUSPENDED" }),
    );
    list.mockResolvedValue({ data: { apiKeys: [{ id: "k", name: "cli", start: "ftrv_a" }] }, error: null });
    const container = await render(<ApiKeysPage />);
    await flush();
    expect(container.textContent).toContain("Revoke");
    expect(container.querySelector("[data-slot='alert']")).toBeNull();
  });
});


async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function submit(form: Element | null): Promise<void> {
  if (!form) {
    throw new Error("The form is missing");
  }
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
}

async function choose(container: HTMLElement, value: string): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>("#key-limit");
  if (!select) {
    throw new Error("The limit control is missing");
  }
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function button(scope: Element | null, label: string): HTMLButtonElement {
  const match = [...(scope?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label);
  if (!match) {
    throw new Error(`No button ${label}`);
  }
  return match;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
  await flush();
}

async function render(node: ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  return container;
}
