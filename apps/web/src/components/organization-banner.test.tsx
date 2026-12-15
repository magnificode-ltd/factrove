/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const getEntitlements = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({ getEntitlements }),
}));

import { OrganizationBanner } from "./organization-banner";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  getEntitlements.mockReset();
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
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}
