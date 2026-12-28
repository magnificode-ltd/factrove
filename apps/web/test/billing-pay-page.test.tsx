/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const getEntitlements = vi.fn();
const getContext = vi.fn();
const getCheckoutConfig = vi.fn();
const getPayTransaction = vi.fn();
const cancelCheckoutSession = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getContext,
    getEntitlements,
    getCheckoutConfig,
    getPayTransaction,
    cancelCheckoutSession,
  }),
}));

import BillingPayPage from "../src/app/(browse)/billing/pay/page";
import { authPageHref } from "../src/auth/return-path";
import { browserApiUrl } from "../src/public-config";
import { expectSecondaryHeader } from "./secondary-header";

const PADDLE_SCRIPT_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";
const VALID_TRANSACTION_ID = "txn_0123456789abcdefghjkmnpqrs";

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

function headerLabels(container: HTMLElement) {
  const header = container.querySelector("header");
  return header
    ? [...header.querySelectorAll("a, button")]
        .map((element) => element.textContent?.trim())
        .filter((label): label is string => Boolean(label))
    : [];
}

function anchorsByText(container: HTMLElement, label: string) {
  return [...container.querySelectorAll("a")].filter(
    (anchor) => anchor.textContent?.trim() === label,
  );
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
  getContext.mockResolvedValue({ organization: { id: "org-1", name: "Test organization" } });
  getPayTransaction.mockResolvedValue({ kind: "purchase", confirmed: false });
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
  it("sends a signed-in user without an organization to onboarding", async () => {
    getContext.mockResolvedValueOnce({ organization: null });
    const assign = vi.fn();
    const originalAssign = window.location.assign;
    Object.defineProperty(window.location, "assign", { configurable: true, value: assign });

    try {
      await renderPage("?_ptxn=txn_0123456789abcdefghjkmnpqrs");

      expect(assign).toHaveBeenCalledWith("/onboarding");
      expect(getEntitlements).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window.location, "assign", { configurable: true, value: originalAssign });
    }
  });

  it("renders Page not found without checkout config or Paddle when billing is disabled", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: false },
    });

    const container = await renderPage();

    expect(container.textContent).toContain("Page not found");
    expect(headerLabels(container)).toEqual(["factrove", "Sign out"]);
    expectSecondaryHeader(container, null);
    expect(anchorsByText(container, "Back to library")).toHaveLength(1);
    expect(anchorsByText(container, "Docs")).toHaveLength(0);
    expect(anchorsByText(container, "Source code")).toHaveLength(0);
    expect(container.querySelector("main")?.className).not.toContain("px-5");
    expect(
      container.querySelector('[data-testid="not-found-notice"]')?.parentElement
        ?.className,
    ).toContain("px-5 py-10 sm:px-8");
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
    expect(headerLabels(container)).toEqual(["factrove", "Sign out"]);
    expectSecondaryHeader(container, null);
    expect(anchorsByText(container, "Back to library")).toHaveLength(1);
    expect(document.querySelector('a[href="/billing"]')).toBeNull();
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
  });

  it("shows one Back to library link with a spaced loading card while entitlements load", async () => {
    getEntitlements.mockImplementationOnce(
      () => new Promise(() => {}),
    );

    const container = await renderPage();

    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("Loading checkout");
    expect(headerLabels(container)).toEqual([
      "factrove",
      "Back to library",
      "Sign out",
    ]);
    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(anchorsByText(container, "Back to library")).toHaveLength(1);
    expect(anchorsByText(container, "Back to billing")).toHaveLength(0);
    expect(
      anchorsByText(container, "Back to library")[0]?.getAttribute("href"),
    ).toBe("/");
    expect(container.querySelector('header a[href="/billing"]')).toBeNull();
    expect(anchorsByText(container, "Docs")).toHaveLength(0);
    expect(anchorsByText(container, "Source code")).toHaveLength(0);
    expect(container.querySelector("main")?.className).toContain(
      "mx-auto w-full max-w-4xl px-5 py-10 sm:px-8 sm:py-14",
    );
    const card = container.querySelector('[data-slot="card"]');
    expect(card?.className).toContain("py-6");
    expect(
      card?.querySelector('[data-slot="card-content"]')?.className,
    ).toContain("px-6");
  });

  it("shows one header Back to billing link for missing or invalid _ptxn without loading Paddle", async () => {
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
      expect(headerLabels(container)).toEqual([
        "factrove",
        "Back to billing",
        "Sign out",
      ]);
      expectSecondaryHeader(container, { href: "/billing", label: "Back to billing" });
      expect(anchorsByText(container, "Back to billing")).toHaveLength(1);
      expect(anchorsByText(container, "Back to library")).toHaveLength(0);
      expect(container.querySelector('main a[href="/billing"]')).toBeNull();
      const heading = container.querySelector('[data-slot="card"] h1');
      expect(heading?.textContent?.trim()).toBe("Checkout unavailable");
      expect(heading?.className).toContain("text-lg font-semibold");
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
      expect(headerLabels(container)).toEqual(["factrove", "Sign out"]);
      expectSecondaryHeader(container, null);
      expect(anchorsByText(container, "Back to library")).toHaveLength(1);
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
    expect(headerLabels(container)).toEqual([
      "factrove",
      "Back to billing",
      "Sign out",
    ]);
    expectSecondaryHeader(container, { href: "/billing", label: "Back to billing" });
    expect(anchorsByText(container, "Back to billing")).toHaveLength(1);
    expect(container.querySelector('main a[href="/billing"]')).toBeNull();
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

  it.each([
    [
      "the caller cannot manage billing",
      new FactroveApiError("Only an owner can manage billing.", {
        status: 403,
        code: "FORBIDDEN",
      }),
    ],
    [
      "there is no open checkout",
      new FactroveApiError("No open checkout was found for that transaction.", {
        status: 404,
        code: "CHECKOUT_NOT_FOUND",
      }),
    ],
    [
      "the transaction belongs to a different checkout",
      new FactroveApiError("No open checkout was found for that transaction.", {
        status: 404,
        code: "CHECKOUT_NOT_FOUND",
      }),
    ],
  ])("does not load or open Paddle when %s", async (_reason, payError) => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getPayTransaction.mockRejectedValue(payError);
    const paddle = mockPaddle();

    const container = await renderPage(`?_ptxn=${VALID_TRANSACTION_ID}`);

    expect(getPayTransaction).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
    expect(paddle.initialize).not.toHaveBeenCalled();
    expect(paddle.checkoutOpen).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Checkout unavailable");
    expect(container.textContent).toContain(
      "This checkout is not available for your organization.",
    );
  });

  it("does not load or open Paddle when the pay endpoint rejects an unverified owner", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getPayTransaction.mockRejectedValue(
      new FactroveApiError(
        "Verify your email address before starting checkout.",
        {
          status: 403,
          code: "EMAIL_VERIFICATION_REQUIRED",
        },
      ),
    );
    const paddle = mockPaddle();

    const container = await renderPage(`?_ptxn=${VALID_TRANSACTION_ID}`);

    expect(getPayTransaction).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
    expect(paddle.initialize).not.toHaveBeenCalled();
    expect(paddle.checkoutOpen).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Checkout unavailable");
    expect(container.textContent).toContain(
      "Verify your email address before starting checkout.",
    );
  });

  it("renders a recovery checkout without a cancel button", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getPayTransaction.mockResolvedValue({ kind: "recovery", confirmed: false });
    getCheckoutConfig.mockResolvedValue({
      environment: "production",
      clientToken: "test_tok_123",
    });
    const paddle = mockPaddle();
    const container = await renderPage(`?_ptxn=${VALID_TRANSACTION_ID}`);

    expect(getPayTransaction).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(getCheckoutConfig).toHaveBeenCalledTimes(1);
    expect(paddle.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ token: "test_tok_123" }),
    );
    expect(container.textContent).toContain("Checkout is open");

    const initializeOptions = paddle.initialize.mock.calls[0]?.[0] as {
      eventCallback?: (event: { name?: string }) => void;
    } | undefined;
    act(() => {
      initializeOptions?.eventCallback?.({ name: "checkout.closed" });
    });

    expect(container.textContent).toContain("Checkout closed");
    const buttonLabels = [...container.querySelectorAll("button")].map(
      (button) => button.textContent?.trim(),
    );
    expect(buttonLabels).toContain("Reopen checkout");
    expect(buttonLabels).not.toContain("Cancel checkout");
    expect(cancelCheckoutSession).not.toHaveBeenCalled();
  });

  it("accepts a purchase confirmed by the pay-transaction route", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getPayTransaction.mockResolvedValue({ kind: "purchase", confirmed: false });
    getCheckoutConfig.mockResolvedValue({
      environment: "production",
      clientToken: "test_tok_123",
    });
    const paddle = mockPaddle();
    const container = await renderPage(`?_ptxn=${VALID_TRANSACTION_ID}`);

    expect(getPayTransaction).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(getCheckoutConfig).toHaveBeenCalledTimes(1);
    expect(paddle.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ token: "test_tok_123" }),
    );

    const initializeOptions = paddle.initialize.mock.calls[0]?.[0] as {
      eventCallback?: (event: { name?: string }) => void;
    } | undefined;
    act(() => {
      initializeOptions?.eventCallback?.({ name: "checkout.closed" });
    });

    const buttonLabels = [...container.querySelectorAll("button")].map(
      (button) => button.textContent?.trim(),
    );
    expect(buttonLabels).toContain("Cancel checkout");
    expect(container.textContent).toContain("Checkout closed");
  });

  it("rejects a transaction the server does not recognize", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getPayTransaction.mockRejectedValue(
      new FactroveApiError("No open checkout was found for that transaction.", {
        status: 404,
        code: "CHECKOUT_NOT_FOUND",
      }),
    );
    const paddle = mockPaddle();

    const container = await renderPage(`?_ptxn=${VALID_TRANSACTION_ID}`);

    expect(getPayTransaction).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(getCheckoutConfig).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="paddle"]')).toBeNull();
    expect(paddle.initialize).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Checkout unavailable");
    expect(container.textContent).toContain(
      "This checkout is not available for your organization.",
    );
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

  it("shows a ready checkout card with one header back control when Paddle is already loaded", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getCheckoutConfig.mockResolvedValue({
      environment: "sandbox",
      clientToken: "test_tok_123",
    });

    const paddle = mockPaddle();
    const container = await renderPage(
      "?_ptxn=txn_0123456789abcdefghjkmnpqrs",
    );

    expect(paddle.environmentSet).toHaveBeenCalledWith("sandbox");
    expect(paddle.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ token: "test_tok_123" }),
    );
    expect(paddle.checkoutOpen).not.toHaveBeenCalled();
    expect(container.querySelector('script[src*="paddle"]')).toBeNull();
    expect(container.textContent).toContain("Checkout is open");
    expect(headerLabels(container)).toEqual([
      "factrove",
      "Back to billing",
      "Sign out",
    ]);
    expectSecondaryHeader(container, { href: "/billing", label: "Back to billing" });
    expect(anchorsByText(container, "Back to billing")).toHaveLength(1);
    expect(anchorsByText(container, "Docs")).toHaveLength(0);
    expect(anchorsByText(container, "Source code")).toHaveLength(0);
    expect(container.querySelector('main a[href="/billing"]')).toBeNull();
    const heading = container.querySelector('[data-slot="card"] h1');
    expect(heading?.textContent?.trim()).toBe("Checkout is open");
    expect(heading?.className).toContain("text-lg font-semibold");
    expect(heading?.nextElementSibling?.textContent?.trim()).toBe(
      "Complete your purchase in the checkout window.",
    );
    expect(heading?.nextElementSibling?.className).toContain(
      "text-muted-foreground",
    );
    const reopenButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Reopen checkout",
    );
    expect(reopenButton?.parentElement?.className).toContain("gap-3");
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

    expect(container.textContent).toContain("Checkout closed");
    expect(headerLabels(container)).toEqual([
      "factrove",
      "Back to billing",
      "Sign out",
    ]);
    expectSecondaryHeader(container, { href: "/billing", label: "Back to billing" });
    expect(anchorsByText(container, "Back to billing")).toHaveLength(1);
    expect(container.querySelector('main a[href="/billing"]')).toBeNull();
    const heading = container.querySelector('[data-slot="card"] h1');
    expect(heading?.className).toContain("text-lg font-semibold");
    expect(heading?.nextElementSibling?.className).toContain(
      "text-muted-foreground",
    );

    const reopenButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Reopen checkout",
    );
    expect(reopenButton).not.toBeUndefined();
    expect(reopenButton?.parentElement?.className).toContain("gap-3");

    act(() => {
      reopenButton?.click();
    });

    expect(paddle.checkoutOpen).toHaveBeenCalledTimes(1);
    expect(paddle.checkoutOpen).toHaveBeenCalledWith({ transactionId });
  });

  it("shows one Back to billing header link after checkout.error", async () => {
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
      eventCallback?.({ name: "checkout.error" });
    });

    expect(container.textContent).toContain("Checkout unavailable");
    expect(container.textContent).toContain(
      "Checkout encountered an error. Please try again.",
    );
    expect(headerLabels(container)).toEqual([
      "factrove",
      "Back to billing",
      "Sign out",
    ]);
    expectSecondaryHeader(container, { href: "/billing", label: "Back to billing" });
    const backControls = [
      ...anchorsByText(container, "Back to billing"),
      ...anchorsByText(container, "Back to library"),
      ...anchorsByText(container, "Return to billing"),
    ];
    expect(backControls).toHaveLength(1);
    expect(backControls[0]?.textContent?.trim()).toBe("Back to billing");
    expect(backControls[0]?.getAttribute("href")).toBe("/billing");
    expect(container.querySelector('main a[href="/billing"]')).toBeNull();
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
    expect(headerLabels(container)).toEqual([
      "factrove",
      "Back to billing",
      "Sign out",
    ]);
    expectSecondaryHeader(container, { href: "/billing", label: "Back to billing" });
    expect(anchorsByText(container, "Back to billing")).toHaveLength(1);
    const buttonLabels = [...container.querySelectorAll("button")].map(
      (button) => button.textContent?.trim(),
    );
    expect(buttonLabels).toContain("Reopen checkout");

    expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBeNull();
    act(() => {
      eventCallback?.({ name: "checkout.completed" });
    });
    expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBe("txn_0123456789abcdefghjkmnpqrs");
    expect(container.textContent).toContain("Payment completed");
    expect(headerLabels(container)).toEqual(["factrove", "Sign out"]);
    expectSecondaryHeader(container, null);
    expect(anchorsByText(container, "Back to billing")).toHaveLength(0);
    expect(anchorsByText(container, "Return to billing")).toHaveLength(1);
    expect(container.querySelector('header a[href="/billing"]')).toBeNull();
    const completedHeading = container.querySelector('[data-slot="card"] h1');
    expect(completedHeading?.className).toContain("text-lg font-semibold");
    expect(completedHeading?.nextElementSibling?.className).toContain(
      "text-muted-foreground",
    );
    expect(
      container.querySelector('a[href="/billing?checkout=completed&_ptxn=txn_0123456789abcdefghjkmnpqrs"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('a[href="/billing?checkout=completed&_ptxn=txn_0123456789abcdefghjkmnpqrs"]')
        ?.parentElement?.className,
    ).toContain("gap-3");
  });

  it("renders Payment completed and keeps the return URL when sessionStorage is unavailable", async () => {
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: {},
      billing: { enabled: true },
    });
    getCheckoutConfig.mockResolvedValue({
      environment: "production",
      clientToken: "test_tok_123",
    });
    const originalStorage = window.sessionStorage;
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("sessionStorage is unavailable");
      },
    });
    try {
      const container = await renderPage(`?_ptxn=${VALID_TRANSACTION_ID}`);
      const paddle = mockPaddle();
      await firePaddleOnload();
      const initializeOptions = paddle.initialize.mock.calls[0]?.[0] as {
        eventCallback?: (event: { name?: string }) => void;
      } | undefined;
      act(() => {
        initializeOptions?.eventCallback?.({ name: "checkout.completed" });
      });
      await flush();

      expect(container.textContent).toContain("Payment completed");
      expect(
        container.querySelector(
          `a[href="/billing?checkout=completed&_ptxn=${VALID_TRANSACTION_ID}"]`,
        ),
      ).not.toBeNull();
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        value: originalStorage,
      });
    }
  });

  async function renderClosedCheckout() {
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
    const eventCallback = (paddle.initialize.mock.calls[0]?.[0] as {
      eventCallback: (event: { name: string }) => void;
    }).eventCallback;
    act(() => {
      eventCallback({ name: "checkout.closed" });
    });
    return { container, eventCallback };
  }

  async function clickCancel(container: HTMLElement) {
    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Cancel checkout",
    );
    expect(button).not.toBeUndefined();
    await act(async () => {
      button?.click();
    });
    await flush();
  }

  it("cancels a closed checkout", async () => {
    cancelCheckoutSession.mockResolvedValue(undefined);
    const { container, eventCallback } = await renderClosedCheckout();

    await clickCancel(container);

    expect(cancelCheckoutSession).toHaveBeenCalledTimes(1);
    expect(cancelCheckoutSession).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(container.textContent).toContain("No open checkout");
    expect(container.textContent).not.toContain("Nothing was charged");
    expect(document.activeElement).toBe(container.querySelector('[role="status"]'));
    expect(anchorsByText(container, "Return to billing")[0]?.getAttribute("href")).toBe("/billing");
    act(() => {
      eventCallback({ name: "checkout.closed" });
    });
    expect(container.textContent).toContain("No open checkout");
  });

  it("shows why a paid checkout cannot be canceled", async () => {
    cancelCheckoutSession.mockRejectedValue(
      new FactroveApiError("The organization already has an active subscription.", {
        status: 409,
        code: "SUBSCRIPTION_EXISTS",
      }),
    );
    const { container } = await renderClosedCheckout();

    await clickCancel(container);

    expect(cancelCheckoutSession).toHaveBeenCalledWith(VALID_TRANSACTION_ID);
    expect(container.textContent).toContain("The organization already has an active subscription.");
    expect(container.textContent).not.toContain("No open checkout");
  });
});
