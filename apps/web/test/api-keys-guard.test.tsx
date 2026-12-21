/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const list = vi.fn();
const create = vi.fn();
const remove = vi.fn();

vi.mock("@/auth/client", () => ({
  authClient: {
    apiKey: {
      list: () => list(),
      create: (input: { name: string; expiresIn?: number | null }) => create(input),
      delete: (input: { keyId: string }) => remove(input)
    }
  }
}));

import ApiKeysPage from "../src/app/(browse)/account/api-keys/page";
import { expectSecondaryHeader } from "./secondary-header";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  list.mockReset();
  create.mockReset();
  remove.mockReset();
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
});

async function render(node: ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  return container;
}
