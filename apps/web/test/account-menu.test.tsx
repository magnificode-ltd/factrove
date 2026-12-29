/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const signOut = vi.fn(() => Promise.resolve());
const assign = vi.fn();
const defaultEntitlements = {
  status: "active",
  limits: {},
  billing: { enabled: false },
};
const getEntitlements = vi.fn(() => Promise.resolve(defaultEntitlements));

vi.mock("@/auth/client", () => ({
  authClient: {
    signOut: () => signOut()
  }
}));

const listOrganizationMembers = vi.fn(() => Promise.resolve({ caller: { role: "owner" } }));

vi.mock("@/api/client", () => ({
  createWebClient: () => ({ getEntitlements, listOrganizationMembers })
}));

import { AccountMenu } from "../src/components/account-menu";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  signOut.mockClear();
  assign.mockClear();
  getEntitlements.mockReset();
  getEntitlements.mockResolvedValue(defaultEntitlements);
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

function openMenu() {
  const trigger = document.querySelector("button");
  if (!trigger) {
    throw new Error("Missing account menu trigger");
  }
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Account menu", () => {
  it("shows the account, organization, API keys, and sign out", () => {
    render(<AccountMenu name="Local User" organization={null} />);
    const trigger = document.querySelector("button");
    expect(trigger?.getAttribute("aria-label")).toBe("Account menu for Local User");
    expect(trigger?.textContent).toBe("LU");
    expect(document.body.textContent).not.toContain("Sign out");

    openMenu();

    expect(document.body.textContent).toContain("Local User");
    expect(document.body.textContent).toContain("No organization");
    const projects = document.querySelector('a[href="/account/projects"]');
    expect(projects?.textContent).toBe("Projects");
    const members = document.querySelector('a[href="/account/members"]');
    expect(members?.textContent).toBe("Members");
    const keys = document.querySelector('a[href="/account/api-keys"]');
    expect(keys?.textContent).toBe("API keys");
    expect(document.body.textContent).toContain("Sign out");

    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.textContent).not.toContain("Sign out");
  });

  it("signs out and returns home", () => {
    vi.spyOn(window.location, "assign").mockImplementation(assign);
    render(<AccountMenu name="Ada Lovelace" organization="Analytical Engines" />);
    expect(document.querySelector("button")?.textContent).toBe("AL");
    openMenu();
    const signOutItem = [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Sign out");
    expect(signOutItem).toBeTruthy();
    act(() => {
      signOutItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(signOut).toHaveBeenCalledOnce();
    return signOut.mock.results[0]?.value.then(() => {
      expect(assign).toHaveBeenCalledWith("/");
    });
  });

  it("hides the Billing item when billing is disabled or entitlements fail", async () => {
    render(<AccountMenu name="Local User" organization="Example organization" />);
    await flush();
    openMenu();
    expect(document.querySelector('a[href="/billing"]')).toBeNull();

    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";

    getEntitlements.mockRejectedValueOnce(new Error("Entitlements unavailable"));
    render(<AccountMenu name="Local User" organization="Example organization" />);
    await flush();
    openMenu();
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
  });

  it("shows the Billing item when billing is enabled", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true }
    });
    render(<AccountMenu name="Local User" organization="Example organization" />);
    await flush();
    openMenu();
    expect(document.querySelector('a[href="/billing"]')?.textContent).toBe("Billing");
  });

  it("hides the Billing item from members", async () => {
    getEntitlements.mockResolvedValue({ status: "active", limits: {}, billing: { enabled: true } });
    listOrganizationMembers.mockResolvedValueOnce({ caller: { role: "member" } });
    render(<AccountMenu name="Local User" organization="Example organization" />);
    await flush();
    openMenu();
    expect(listOrganizationMembers).toHaveBeenCalled();
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
  });
});
