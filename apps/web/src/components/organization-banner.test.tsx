/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const getEntitlements = vi.fn();
const getContext = vi.fn<
  () => Promise<{ organization: { id: string; name: string } | null }>
>(() => Promise.resolve({ organization: { id: "org-1", name: "Example" } }));
const navigationState = vi.hoisted(() => ({ pathname: "/billing" }));

vi.mock("@/api/client", () => ({
  createWebClient: () => ({ getEntitlements, getContext }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => navigationState.pathname,
}));

import { OrganizationBanner } from "./organization-banner";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  navigationState.pathname = "/billing";
  getEntitlements.mockReset();
  getContext.mockReset();
  getContext.mockResolvedValue({ organization: { id: "org-1", name: "Example" } });
});

describe("organization banner", () => {
  it("renders the banner text", async () => {
    getEntitlements.mockResolvedValue({ banner: { text: "Maintenance on Saturday." } });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).toContain("Maintenance on Saturday.");
  });

  it("renders the link only for a valid same-origin href", async () => {
    getEntitlements.mockResolvedValue({
      banner: { text: "Maintenance on Saturday.", href: "/maintenance" },
    });
    const container = await render(<OrganizationBanner />);
    const link = container.querySelector('a[href="/maintenance"]');
    expect(link?.textContent).toBe("View details");
  });

  it("hides the redundant link when the banner points to the current billing page", async () => {
    getEntitlements.mockResolvedValue({
      banner: { text: "Your free trial ends soon.", href: "/billing" },
    });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).toContain("Your free trial ends soon.");
    expect(container.querySelector("a")).toBeNull();
  });

  it("drops the trial call to action on the billing page and keeps it elsewhere", async () => {
    getEntitlements.mockResolvedValue({
      banner: {
        text: "Your free trial ends in 14 days. Choose a plan in Billing.",
        href: "/billing",
      },
    });
    navigationState.pathname = "/billing";
    const billingContainer = await render(<OrganizationBanner />);
    expect(billingContainer.textContent).toContain(
      "Your free trial ends in 14 days.",
    );
    expect(billingContainer.textContent).not.toContain(
      "Choose a plan in Billing.",
    );

    navigationState.pathname = "/";
    const libraryContainer = await render(<OrganizationBanner />);
    expect(libraryContainer.textContent).toContain(
      "Your free trial ends in 14 days. Choose a plan in Billing.",
    );
  });

  it("renders no link for an external href", async () => {
    getEntitlements.mockResolvedValue({
      banner: { text: "Maintenance on Saturday.", href: "https://evil.example" },
    });
    const container = await render(<OrganizationBanner />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("Maintenance on Saturday.");
  });

  it("renders nothing when banner is null", async () => {
    getEntitlements.mockResolvedValue({ banner: null });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).not.toContain("Maintenance");
  });

  it("renders nothing when getEntitlements rejects", async () => {
    getEntitlements.mockRejectedValue({ status: 401 });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).not.toContain("Maintenance");
  });

  it("retries a failed entitlement refresh and shows the updated banner", async () => {
    vi.useFakeTimers();
    getEntitlements
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({ banner: { text: "Paid plan active" } });
    try {
      const container = await render(<OrganizationBanner />);
      expect(container.textContent).not.toContain("Paid plan active");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(container.textContent).toContain("Paid plan active");
      expect(getEntitlements).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a stale banner and does not retry a signed-out context response", async () => {
    vi.useFakeTimers();
    getEntitlements.mockResolvedValue({ banner: { text: "Previously active" } });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).toContain("Previously active");
    getContext.mockRejectedValueOnce(new FactroveApiError("Signed out", { status: 401, code: "UNAUTHORIZED" }));
    await act(async () => { window.dispatchEvent(new Event("factrove:entitlements-refresh")); });
    expect(container.textContent).not.toContain("Previously active");
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(getContext).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("reads entitlements after a suspended context response", async () => {
    getContext.mockRejectedValueOnce(new FactroveApiError("Suspended", { status: 403, code: "ACCESS_SUSPENDED" }));
    getEntitlements.mockResolvedValue({ banner: { text: "Suspended billing notice" } });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).toContain("Suspended billing notice");
    expect(getEntitlements).toHaveBeenCalledOnce();
  });

  it("does not request entitlements for the actual organization setup response", async () => {
    getContext.mockRejectedValueOnce(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED",
    }));
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).not.toContain("Maintenance");
    expect(getEntitlements).not.toHaveBeenCalled();
  });

  it("refreshes entitlements after billing checkout updates the subscription", async () => {
    getEntitlements
      .mockResolvedValueOnce({ banner: { text: "Trial ends soon" } })
      .mockResolvedValueOnce({ banner: null });
    const container = await render(<OrganizationBanner />);
    expect(container.textContent).toContain("Trial ends soon");
    await act(async () => {
      window.dispatchEvent(new Event("factrove:entitlements-refresh"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).not.toContain("Trial ends soon");
    expect(getEntitlements).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest banner when entitlement requests resolve out of order", async () => {
    let resolveInitial!: (value: { banner: { text: string } }) => void;
    getEntitlements
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }))
      .mockResolvedValueOnce({ banner: null });
    const container = await render(<OrganizationBanner />);
    await act(async () => {
      window.dispatchEvent(new Event("factrove:entitlements-refresh"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Trial ends soon");
    await act(async () => {
      resolveInitial({ banner: { text: "Trial ends soon" } });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Trial ends soon");
  });
});

async function render(node: ReactNode): Promise<HTMLElement> {
  act(() => {
    root?.unmount();
  });
  document.body.innerHTML = "";
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}
