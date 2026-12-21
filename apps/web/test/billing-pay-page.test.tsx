/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const getEntitlements = vi.fn();
const getCheckoutConfig = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getEntitlements,
    getCheckoutConfig,
  }),
}));

import BillingPayPage from "../src/app/(browse)/billing/pay/page";
import { authPageHref } from "../src/auth/return-path";
import { browserApiUrl } from "../src/public-config";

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

function availabilityResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

  it("renders Page not found without probing availability when entitlements fail for another reason", async () => {
    getEntitlements.mockRejectedValue(new Error("network"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const container = await renderPage();

    expect(container.textContent).toContain("Page not found");
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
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

  it("does not redirect or load Paddle for signed-out visitors when availability is disabled, unavailable, or inexact", async () => {
    getEntitlements.mockRejectedValue(
      new FactroveApiError("Sign in to continue.", {
        status: 401,
        code: "UNAUTHENTICATED",
      }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const assignSpy = vi
      .spyOn(window.location, "assign")
      .mockImplementation(() => undefined);
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const probes: Array<() => Promise<Response>> = [
      async () => availabilityResponse({ enabled: true }, 404),
      async () => {
        throw new Error("network");
      },
      async () => availabilityResponse({ enabled: "true" }),
      async () => availabilityResponse({ enabled: true, extra: true }),
    ];

    for (const probe of probes) {
      fetchMock.mockImplementationOnce(probe);
      const container = await renderPage(`?_ptxn=${transactionId}`);

      expect(container.textContent).toContain("Page not found");
      expect(document.querySelector('a[href="/billing"]')).toBeNull();
      expect(assignSpy).not.toHaveBeenCalled();
      expect(getCheckoutConfig).not.toHaveBeenCalled();
      expect(document.querySelector('script[src*="paddle"]')).toBeNull();
    }

    expect(fetchMock).toHaveBeenCalledTimes(probes.length);
    expect(fetchMock).toHaveBeenCalledWith(
      `${browserApiUrl()}/api/v1/billing/availability`,
      {
        credentials: "omit",
        cache: "no-store",
      },
    );
  });

  it("redirects signed-out visitors with a valid transaction when billing is enabled", async () => {
    getEntitlements.mockRejectedValue(
      new FactroveApiError("Sign in to continue.", {
        status: 401,
        code: "UNAUTHENTICATED",
      }),
    );
    const fetchMock = vi.fn(async () =>
      availabilityResponse({ enabled: true }));
    vi.stubGlobal("fetch", fetchMock);
    const assignSpy = vi
      .spyOn(window.location, "assign")
      .mockImplementation(() => undefined);
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";

    await renderPage(`?_ptxn=${transactionId}`);

    expect(fetchMock).toHaveBeenCalledWith(
      `${browserApiUrl()}/api/v1/billing/availability`,
      {
        credentials: "omit",
        cache: "no-store",
      },
    );
    expect(assignSpy).toHaveBeenCalledWith(
      authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
    );
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
  });

  it("shows invalid transaction for signed-out visitors when billing is enabled and _ptxn is invalid", async () => {
    getEntitlements.mockRejectedValue(
      new FactroveApiError("Sign in to continue.", {
        status: 401,
        code: "UNAUTHENTICATED",
      }),
    );
    const fetchMock = vi.fn(async () =>
      availabilityResponse({ enabled: true }));
    vi.stubGlobal("fetch", fetchMock);
    const assignSpy = vi
      .spyOn(window.location, "assign")
      .mockImplementation(() => undefined);

    const container = await renderPage("?_ptxn=bad");

    expect(container.textContent).toContain(
      "Missing or invalid checkout transaction.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(assignSpy).not.toHaveBeenCalled();
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
  });

  it("redirects checkout-config 401s to login with the validated transaction", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getCheckoutConfig.mockRejectedValue(
      new FactroveApiError("Sign in to continue.", {
        status: 401,
        code: "UNAUTHENTICATED",
      }),
    );
    const assignSpy = vi
      .spyOn(window.location, "assign")
      .mockImplementation(() => undefined);
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";

    await renderPage(`?_ptxn=${transactionId}`);

    expect(getCheckoutConfig).toHaveBeenCalledTimes(1);
    expect(assignSpy).toHaveBeenCalledWith(
      authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
    );
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
  });

  it("loads Paddle with the checkout config and does not open the checkout explicitly", async () => {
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
    expect(paddle.initialize).toHaveBeenCalledTimes(1);
    expect(paddle.checkoutOpen).not.toHaveBeenCalled();
  });

  it("reopens checkout when the button is clicked after checkout closes", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getCheckoutConfig.mockResolvedValue({
      environment: "production",
      clientToken: "test_tok_123",
    });

    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const container = await renderPage(`?_ptxn=${transactionId}`);
    const paddle = mockPaddle();
    await firePaddleOnload();

    expect(paddle.checkoutOpen).not.toHaveBeenCalled();

    const initializeOptions = paddle.initialize.mock.calls[0]?.[0] as {
      eventCallback?: (event: { name?: string }) => void;
    } | undefined;
    const eventCallback = initializeOptions?.eventCallback;
    expect(eventCallback).toBeTypeOf("function");

    act(() => {
      eventCallback?.({ name: "checkout.closed" });
    });

    const reopenButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Reopen checkout",
    );
    expect(reopenButton).not.toBeUndefined();

    act(() => {
      reopenButton?.click();
    });

    expect(paddle.checkoutOpen).toHaveBeenCalledTimes(1);
    expect(paddle.checkoutOpen).toHaveBeenCalledWith({ transactionId });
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
