/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getEntitlements = vi.fn();
const getCheckoutConfig = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getEntitlements,
    getCheckoutConfig,
  }),
}));

import BillingPayPage from "../src/app/(browse)/billing/pay/page";

const PADDLE_SCRIPT_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";

let root: Root | undefined;

function flush() {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderPage(search = "") {
  window.location.search = search;
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(<BillingPayPage />);
  await flush();
  return container;
}

function mockPaddle() {
  const environmentSet = vi.fn();
  const initialize = vi.fn();
  const checkoutOpen = vi.fn();
  (window as unknown as { Paddle?: unknown }).Paddle = {
    Environment: { set: environmentSet },
    Initialize: initialize,
    Checkout: { open: checkoutOpen },
  };
  return { environmentSet, initialize, checkoutOpen };
}

async function firePaddleOnload() {
  const script = document.querySelector<HTMLScriptElement>(
    `script[src="${PADDLE_SCRIPT_URL}"]`,
  );
  expect(script).not.toBeNull();
  await act(async () => {
    script?.onload?.(new Event("load"));
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  document
    .querySelectorAll('script[src*="paddle"]')
    .forEach((script) => script.remove());
  delete (window as unknown as { Paddle?: unknown }).Paddle;
  window.location.search = "";
});

describe("BillingPayPage", () => {
  it("renders Page not found without checkout config or Paddle when billing is disabled", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: false },
    });

    const container = await renderPage();

    expect(container.textContent).toContain("Page not found");
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
  });

  it("renders Page not found when entitlements cannot be loaded", async () => {
    getEntitlements.mockRejectedValue(new Error("network"));

    const container = await renderPage();

    expect(container.textContent).toContain("Page not found");
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
  });

  it("does not show a link to /billing while entitlements are still loading", async () => {
    getEntitlements.mockImplementationOnce(
      () => new Promise(() => {}),
    );

    const container = await renderPage();

    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("Loading checkout");
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
  });

  it("shows an error with Back to billing for missing or invalid _ptxn without loading Paddle", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });

    for (const search of ["", "?_ptxn=bad"]) {
      const container = await renderPage(search);

      expect(container.textContent).toContain(
        "Missing or invalid checkout transaction.",
      );
      expect(container.querySelector('a[href="/billing"]')?.textContent).toBe(
        "Back to billing",
      );
      expect(getCheckoutConfig).not.toHaveBeenCalled();
      expect(document.querySelector('script[src*="paddle"]')).toBeNull();
    }
  });

  it("rejects malformed or duplicate _ptxn values without loading Paddle", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });

    for (const search of [
      "?_ptxn=txn_0123456789ABCDEFGHJKMNPQRS",
      "?_ptxn=%20txn_0123456789abcdefghjkmnpqrs%20",
      "?_ptxn=txn_01abc",
      "?_ptxn=txn_0123456789abcdefghjkmnpqrs&_ptxn=txn_0123456789abcdefghjkmnpqrs",
    ]) {
      const container = await renderPage(search);

      expect(container.textContent).toContain(
        "Missing or invalid checkout transaction.",
      );
      expect(getCheckoutConfig).not.toHaveBeenCalled();
      expect(document.querySelector('script[src*="paddle"]')).toBeNull();
    }
  });

  it("loads Paddle with the checkout config and opens the transaction", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getCheckoutConfig.mockResolvedValue({
      environment: "sandbox",
      clientToken: "test_tok_123",
    });

    await renderPage("?_ptxn=txn_0123456789abcdefghjkmnpqrs");

    expect(getCheckoutConfig).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector<HTMLScriptElement>(
        `script[src="${PADDLE_SCRIPT_URL}"]`,
      ),
    ).not.toBeNull();

    const paddle = mockPaddle();
    await firePaddleOnload();

    expect(paddle.environmentSet).toHaveBeenCalledWith("sandbox");
    expect(paddle.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ token: "test_tok_123" }),
    );
    expect(paddle.checkoutOpen).toHaveBeenCalledWith({
      transactionId: "txn_0123456789abcdefghjkmnpqrs",
    });
  });

  it("handles Paddle checkout events", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getCheckoutConfig.mockResolvedValue({
      environment: "production",
      clientToken: "test_tok_123",
    });

    const container = await renderPage("?_ptxn=txn_0123456789abcdefghjkmnpqrs");
    const paddle = mockPaddle();
    await firePaddleOnload();

    const initializeOptions = paddle.initialize.mock.calls[0]?.[0] as {
      eventCallback?: (event: { name?: string }) => void;
    } | undefined;
    const eventCallback = initializeOptions?.eventCallback;
    expect(eventCallback).toBeTypeOf("function");

    act(() => {
      eventCallback?.({ name: "checkout.closed" });
    });
    expect(container.textContent).toContain("Checkout closed");
    const buttonLabels = [...container.querySelectorAll("button")].map(
      (button) => button.textContent?.trim(),
    );
    expect(buttonLabels).toContain("Reopen checkout");

    act(() => {
      eventCallback?.({ name: "checkout.completed" });
    });
    expect(container.textContent).toContain("Payment completed");
    expect(
      container.querySelector('a[href="/billing?checkout=completed"]'),
    ).not.toBeNull();
  });
});
