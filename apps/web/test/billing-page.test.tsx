/**
 * @vitest-environment happy-dom
 */
import { StrictMode, act } from "react";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BillingSubscription, OfferedPlansResponse } from "@factrove/contracts";
import { FactroveApiError } from "@factrove/api-client";

import { authPageHref } from "../src/auth/return-path";
import { browserApiUrl } from "../src/public-config";
import { expectSecondaryHeader } from "./secondary-header";

const getEntitlements = vi.fn();
const getContext = vi.fn();
const getBillingSubscription = vi.fn();
const listOfferedPlans = vi.fn();
const createCheckoutSession = vi.fn();
const createPortalSession = vi.fn();
const previewPlanChange = vi.fn();
const changeSubscription = vi.fn();
const cancelCheckoutSession = vi.fn();
const getCheckoutConfirmation = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getContext,
    getEntitlements,
    getBillingSubscription,
    listOfferedPlans,
    createCheckoutSession,
    createPortalSession,
    previewPlanChange,
    changeSubscription,
    cancelCheckoutSession,
    getCheckoutConfirmation,
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import BillingPage from "../src/app/(browse)/billing/page";

const originalLocation = window.location;
let assignSpy: ReturnType<typeof vi.fn>;

function flush() {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function forbiddenError(message: string) {
  return new FactroveApiError(message, { status: 403, code: "FORBIDDEN" });
}

function availabilityResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  window.sessionStorage.clear();
  container = document.createElement("div");
  container.id = "root";
  document.body.appendChild(container);
  root = createRoot(container);
  assignSpy = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...originalLocation,
      href: originalLocation.href,
      origin: originalLocation.origin,
      pathname: originalLocation.pathname,
      search: originalLocation.search,
      hash: originalLocation.hash,
      assign: assignSpy,
    },
  });
  vi.clearAllMocks();
  getContext.mockResolvedValue({ organization: { id: "org-1", name: "Test organization" } });
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => {
    root.unmount();
  });
  document.body.removeChild(container);
  Object.defineProperty(window, "location", {
    configurable: true,
    value: originalLocation,
  });
  vi.unstubAllGlobals();
});

const offeredPlans: OfferedPlansResponse = {
  plans: [
    {
      key: "cobalt_starter",
      interval: "month",
      description: "Fixture tagline cobalt",
      features: [
        "Fixture capability cobalt one",
        "Fixture capability cobalt two",
      ],
      includedSeats: 4,
      allowsExtraSeats: false,
      price: { amount: 1700, currency: "EUR" },
      extraSeatPrice: null,
    },
    {
      key: "cobalt_starter",
      interval: "year",
      description: "Fixture tagline cobalt",
      features: [
        "Fixture capability cobalt one",
        "Fixture capability cobalt two",
      ],
      includedSeats: 4,
      allowsExtraSeats: false,
      price: { amount: 17000, currency: "EUR" },
      extraSeatPrice: null,
    },
    {
      key: "amber_guild",
      interval: "month",
      description: "Fixture tagline amber",
      features: [
        "Fixture capability amber one",
        "Fixture capability amber two",
        "Fixture capability amber three",
      ],
      includedSeats: 12,
      allowsExtraSeats: true,
      price: { amount: 6300, currency: "EUR" },
      extraSeatPrice: { amount: 900, currency: "EUR" },
    },
    {
      key: "amber_guild",
      interval: "year",
      description: "Fixture tagline amber",
      features: [
        "Fixture capability amber one",
        "Fixture capability amber two",
        "Fixture capability amber three",
      ],
      includedSeats: 12,
      allowsExtraSeats: true,
      price: { amount: 63000, currency: "EUR" },
      extraSeatPrice: { amount: 9000, currency: "EUR" },
    },
  ],
};

const offeredPlansWithoutDisplay: OfferedPlansResponse = {
  plans: [
    {
      key: "cobalt_starter",
      interval: "month",
      includedSeats: 4,
      allowsExtraSeats: false,
      price: { amount: 1700, currency: "EUR" },
      extraSeatPrice: null,
    },
  ],
};

const trialOfferedPlans: OfferedPlansResponse = {
  plans: [
    {
      key: "standard",
      interval: "month",
      includedSeats: 1,
      allowsExtraSeats: false,
      price: { amount: 1000, currency: "USD" },
      extraSeatPrice: null,
    },
    {
      key: "team",
      interval: "month",
      includedSeats: 10,
      allowsExtraSeats: true,
      price: { amount: 2000, currency: "USD" },
      extraSeatPrice: { amount: 300, currency: "USD" },
    },
  ],
};

const checkoutUrl = "https://checkout.example.com/pay?_ptxn=txn_01abc";
const portalUrl = "https://portal.example.com/session";
const openCheckoutTransactionId = "txn_0123456789abcdefghjkmnpqrs";

const activeProviderSubscription: BillingSubscription = {
  plan: "cobalt_starter",
  interval: "month",
  status: "active",
  extraSeats: 0,
  currentPeriodEnd: "2027-02-01T00:00:00.000Z",
  cancelAtPeriodEnd: false,
  source: "provider",
};

function billingProps(callerRole: "owner" | "member", organizationStatus = "active") {
  return {
    caller: {
      id: "user-1",
      userId: "user-1",
      role: callerRole,
      membershipId: "member-1",
    },
    organization: {
      id: "org-1",
      name: "Test organization",
      status: organizationStatus,
    },
    organizationId: "org-1",
    organizationStatus,
    status: organizationStatus,
  };
}

function mockEnabledBilling({
  status = "active",
  billingEnabled = true,
  banner = null,
  memberLimit = 4,
  callerRole = "owner",
  canManage = callerRole === "owner",
  subscription = activeProviderSubscription,
  plans = offeredPlans,
}: {
  status?: string;
  billingEnabled?: boolean;
  banner?: { text: string } | null;
  memberLimit?: number | null;
  callerRole?: "owner" | "member";
  canManage?: boolean;
  subscription?: BillingSubscription | null;
  plans?: OfferedPlansResponse;
} = {}) {
  vi.mocked(getEntitlements).mockResolvedValue({
    status,
    limits: { members: memberLimit },
    banner,
    billing: { enabled: billingEnabled },
  });

  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription,
    canManage,
  });

  vi.mocked(listOfferedPlans).mockResolvedValue(plans);

  vi.mocked(createCheckoutSession).mockResolvedValue({
    url: checkoutUrl,
  });

  vi.mocked(createPortalSession).mockResolvedValue({
    url: portalUrl,
  });

  vi.mocked(previewPlanChange).mockResolvedValue({
    amountDueNow: 1500,
    creditToBalance: 0,
    currency: "EUR",
    nextBilledAt: "2027-02-01T00:00:00.000Z",
  });

  vi.mocked(changeSubscription).mockResolvedValue({
    status: "pending",
  });
}

async function renderBillingPage(props: Record<string, unknown>, strict = false) {
  act(() => {
    root.render(
      strict ? (
        <StrictMode>
          <BillingPage {...props} />
        </StrictMode>
      ) : (
        <BillingPage {...props} />
      ),
    );
  });
  await flush();
}

function blockSessionStorage() {
  const original = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("sessionStorage is unavailable");
    },
  });
  return () => {
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: original,
    });
  };
}

function buttonLabels() {
  return [...document.querySelectorAll("button")].map((button) =>
    button.textContent?.trim(),
  );
}

function headerLabels() {
  const header = container.querySelector("header");
  return header
    ? [...header.querySelectorAll("a, button")]
        .map((element) => element.textContent?.trim())
        .filter((label): label is string => Boolean(label))
    : [];
}

function expectSharedHeader() {
  expectSecondaryHeader(container, { href: "/", label: "Back to library" });
}

function anchorsByText(label: string) {
  return [...container.querySelectorAll("a")].filter(
    (anchor) => anchor.textContent?.trim() === label,
  );
}

function buttonByText(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button).toBeTruthy();
  return button;
}

function dialogButtonByText(label: string) {
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button).toBeTruthy();
  return button;
}

function planButtonByText(label: string, planName: string) {
  const button = [...document.querySelectorAll("button")].find(
    (button) =>
      button.textContent?.trim() === label &&
      button.parentElement?.parentElement?.textContent?.includes(planName),
  );
  expect(button).toBeTruthy();
  return button;
}

async function clickButton(label: string) {
  buttonByText(label)?.click();
  await flush();
}

function setCheckoutCompleted() {
  window.location.search = "?checkout=completed&_ptxn=txn_0123456789abcdefghjkmnpqrs";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed&_ptxn=txn_0123456789abcdefghjkmnpqrs`;
}

it("renders Page not found without fetching billing data when billing is disabled", async () => {
  vi.mocked(getEntitlements).mockResolvedValue({
    status: "active",
    limits: { members: null },
    banner: null,
    billing: { enabled: false },
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Page not found");
  expect(headerLabels()).toEqual(["factrove", "Back to library", "Sign out"]);
  expectSharedHeader();
  expect(anchorsByText("Back to library")).toHaveLength(1);
  expect(anchorsByText("Docs")).toHaveLength(0);
  expect(container.querySelector('main a[href="/"]')).toBeNull();
  expect(container.querySelector("main")?.className).not.toContain("px-5");
  expect(
    container.querySelector('[data-testid="not-found-notice"]')?.parentElement
      ?.className,
  ).toContain("px-5 py-10 sm:px-8");
  expect(getBillingSubscription).not.toHaveBeenCalled();
  expect(listOfferedPlans).not.toHaveBeenCalled();
});

it("sends a signed-in user without an organization to onboarding", async () => {
  getContext.mockRejectedValueOnce(new FactroveApiError("Create an organization to continue.", { status: 403, code: "ORGANIZATION_SETUP_REQUIRED" }));

  await renderBillingPage(billingProps("owner"));

  expect(assignSpy).toHaveBeenCalledWith("/onboarding");
  expect(getEntitlements).not.toHaveBeenCalled();
});

it("loads suspended billing entitlements after the context suspension response", async () => {
  getContext.mockRejectedValueOnce(new FactroveApiError("Access to this organization is suspended.", { status: 403, code: "ACCESS_SUSPENDED" }));
  mockEnabledBilling({ status: "suspended", banner: { text: "Access suspended" } });

  await renderBillingPage(billingProps("owner", "suspended"));

  expect(container.textContent).toContain("Access to this organization is suspended.");
  expect(container.textContent).not.toContain("Page not found");
  expect(getEntitlements).toHaveBeenCalledOnce();
});

it("renders trial billing with offered plans, interval toggle, and checkout flow", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Trial");
  expect(container.textContent).toContain("Cobalt Starter");
  expect(container.textContent).toContain("€17.00");
  expect(container.textContent).toContain("Amber Guild");
  expect(container.textContent).toContain("€63.00");
  expect(container.textContent).toContain("Fixture tagline cobalt");
  expect(container.textContent).toContain("Fixture tagline amber");
  expect(container.textContent).toContain("Fixture capability cobalt one");
  expect(container.textContent).toContain("Fixture capability cobalt two");
  expect(container.textContent).toContain("Fixture capability amber one");
  expect(container.textContent).toContain("Fixture capability amber two");
  expect(container.textContent).toContain("Fixture capability amber three");
  expect(headerLabels()).toEqual(["factrove", "Back to library", "Sign out"]);
  expectSharedHeader();
  expect(anchorsByText("Docs")).toHaveLength(0);
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("false");

  expect(container.querySelector("main")?.className).toContain(
    "mx-auto w-full max-w-4xl px-5 py-10 sm:px-8 sm:py-14",
  );
  const billingCards = [...container.querySelectorAll('[data-slot="card"]')];
  expect(billingCards).toHaveLength(3);
  expect(billingCards.every((card) => card.className.includes("py-6"))).toBe(
    true,
  );
  expect(
    billingCards.every((card) =>
      card.querySelector('[data-slot="card-content"]')?.className.includes(
        "px-6",
      ),
    ),
  ).toBe(true);

  const plansSection = container.querySelector("section");
  expect(plansSection?.className).toContain("mt-10");
  expect(plansSection?.className).toContain("space-y-6");
  const planGrid = [
    ...(plansSection?.querySelectorAll(".grid") ?? []),
  ].find((grid) => grid.className.includes("sm:grid-cols-2"));
  expect(planGrid?.className).toContain("gap-4");
  expect(planGrid?.className).not.toContain("items-start");

  const planCards = billingCards.filter((card) => card.querySelector("h3"));
  expect(planCards).toHaveLength(2);
  expect(planCards.every((card) => card.className.includes("h-full"))).toBe(
    true,
  );
  expect(planCards.every((card) => card.className.includes("flex-col"))).toBe(
    true,
  );
  expect(
    planCards.every((card) => {
      const content = card.querySelector('[data-slot="card-content"]');
      return (
        content?.className.includes("flex flex-col") &&
        content.className.includes("flex-1") &&
        content.className.includes("gap-5")
      );
    }),
  ).toBe(true);

  const subscribeButtons = [...container.querySelectorAll("button")].filter(
    (button) => button.textContent?.trim() === "Subscribe",
  );
  expect(subscribeButtons).toHaveLength(2);
  expect(
    subscribeButtons.every((button) =>
      button.parentElement?.className.includes("mt-auto"),
    ),
  ).toBe(true);

  for (const tagline of ["Fixture tagline cobalt", "Fixture tagline amber"]) {
    const description = [...container.querySelectorAll("p")].find(
      (paragraph) => paragraph.textContent?.trim() === tagline,
    );
    expect(description?.className).toContain("text-sm");
    expect(description?.className).toContain("text-muted-foreground");
  }

  const featureLists = planCards.flatMap((card) => [
    ...card.querySelectorAll("ul"),
  ]);
  expect(featureLists).toHaveLength(2);
  expect(
    featureLists.every((list) => list.getAttribute("role") === "list"),
  ).toBe(true);
  expect(
    featureLists.map((list) => list.querySelectorAll("li").length),
  ).toEqual([2, 3]);
  expect(
    featureLists.every((list) =>
      [...list.querySelectorAll("li")].every((item) => {
        const icon = item.querySelector("svg");
        return (
          item.className.includes("flex") &&
          item.className.includes("items-start") &&
          item.className.includes("text-sm") &&
          item.className.includes("leading-relaxed") &&
          item.className.includes("text-muted-foreground") &&
          icon?.getAttribute("aria-hidden") === "true" &&
          icon?.getAttribute("class")?.includes("text-peri-d") === true
        );
      }),
    ),
  ).toBe(true);
  expect(
    planCards.every((card) =>
      [...card.querySelectorAll("p")].every(
        (paragraph) =>
          !/^\d+ seats? included$/.test(paragraph.textContent?.trim() ?? ""),
      ),
    ),
  ).toBe(true);

  const monthlyPrice = [...container.querySelectorAll("p")].find(
    (paragraph) =>
      paragraph.textContent?.trim() === "€17.00 / month + tax",
  );
  expect(monthlyPrice?.className).toContain("text-2xl");
  expect(monthlyPrice?.className).toContain("font-semibold");
  expect(monthlyPrice?.className).toContain("text-foreground");
  const monthlyPriceInterval = monthlyPrice?.querySelector("span");
  expect(monthlyPriceInterval?.textContent?.trim()).toBe("/ month + tax");
  expect(monthlyPriceInterval?.className).toContain("text-sm");
  expect(monthlyPriceInterval?.className).toContain("font-normal");
  expect(monthlyPriceInterval?.className).toContain("text-muted-foreground");

  const extraSeatPrice = [...container.querySelectorAll("p")].find(
    (paragraph) =>
      paragraph.textContent?.trim() ===
      "Base €63.00 + €9.00 per extra seat / month + tax",
  );
  expect(extraSeatPrice?.className).toContain("text-sm");
  expect(extraSeatPrice?.className).toContain("text-muted-foreground");

  const amberHeading = [...container.querySelectorAll("h3")].find(
    (heading) => heading.textContent?.trim() === "Amber Guild",
  );
  expect(amberHeading?.className).toContain("text-lg");
  expect(amberHeading?.className).toContain("font-semibold");

  const extraSeatsInput = container.querySelector<HTMLInputElement>(
    "#extra-seats-amber_guild-month",
  );
  expect(extraSeatsInput?.className).toContain("w-28");
  expect(
    container.querySelector(
      'label[for="extra-seats-amber_guild-month"]',
    )?.textContent?.trim(),
  ).toBe("Extra seats");

  await clickButton("Yearly");

  expect(container.textContent).toContain("€170.00 / year + tax");
  expect(container.textContent).toContain("€630.00 / year + tax");
  expect(container.textContent).toContain(
    "Base €630.00 + €90.00 per extra seat / year + tax",
  );
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("false");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("true");

  await clickButton("Subscribe");

  expect(createCheckoutSession).not.toHaveBeenCalled();
  expect(assignSpy).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 14 days remaining.",
  );
  expect(dialog?.textContent).toContain(
    "Included seats will drop from 10 seats to 4 seats.",
  );
  expect(dialog?.textContent).toContain(
    "Tax is calculated at checkout based on your location.",
  );

  await act(async () => {
    dialogButtonByText("Continue to checkout")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush();

  expect(createCheckoutSession).toHaveBeenCalledTimes(1);
  expect(assignSpy).toHaveBeenCalledWith(checkoutUrl);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("cancels trial checkout confirmation without opening checkout", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));

  const subscribeButton = buttonByText("Subscribe");
  await clickButton("Subscribe");

  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(createCheckoutSession).not.toHaveBeenCalled();

  await act(async () => {
    dialogButtonByText("Cancel")?.click();
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(createCheckoutSession).not.toHaveBeenCalled();
  expect(assignSpy).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(subscribeButton);
});

it.each([
  ["1 day", "with 1 day remaining"],
  ["0 days", "with 0 days remaining"],
])("shows %s remaining in the trial checkout notice", async (dayText, expected) => {
  mockEnabledBilling({
    banner: {
      text: `Your free trial ends in ${dayText}. Choose a plan in Billing.`,
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));

  await clickButton("Subscribe");

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain(
    `Paying now ends your free trial immediately, ${expected}.`,
  );
  expect(dialog?.textContent).toContain(
    "Included seats will drop from 10 seats to 1 seat.",
  );
  expect(dialog?.textContent).toContain(
    "Tax is calculated at checkout based on your location.",
  );
  expect(createCheckoutSession).not.toHaveBeenCalled();
});

it("omits the seat drop when the selected Team plan has the trial's included seats", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));

  act(() => {
    planButtonByText("Subscribe", "Team")?.click();
  });
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 14 days remaining.",
  );
  expect(dialog?.textContent).toContain(
    "Tax is calculated at checkout based on your location.",
  );
  expect(dialog?.textContent).not.toContain("Included seats will drop");
});

it("blocks cancel and Escape while trial checkout is opening, then redirects when it resolves", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));
  await clickButton("Subscribe");

  const checkout = deferred<{ url: string }>();
  vi.mocked(createCheckoutSession).mockImplementationOnce(() => checkout.promise);

  await act(async () => {
    dialogButtonByText("Continue to checkout")?.click();
  });
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Opening checkout…");
  const cancel = dialogButtonByText("Cancel");
  expect(cancel?.hasAttribute("disabled")).toBe(true);
  cancel?.click();
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBe(dialog);
  expect(assignSpy).not.toHaveBeenCalled();

  checkout.resolve({ url: checkoutUrl });
  await flush();

  expect(createCheckoutSession).toHaveBeenCalledTimes(1);
  expect(assignSpy).toHaveBeenCalledWith(checkoutUrl);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("uses the trial plan seats for the notice during an open Standard checkout", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 1,
    subscription: null,
    plans: trialOfferedPlans,
  });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: null,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  await renderBillingPage(billingProps("owner"));

  await clickButton("Subscribe");

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 14 days remaining.",
  );
  expect(dialog?.textContent).toContain(
    "Included seats will drop from 10 seats to 1 seat.",
  );
  expect(createCheckoutSession).not.toHaveBeenCalled();
});

it("refreshes trial days before opening the confirmation", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));
  vi.mocked(getEntitlements).mockResolvedValueOnce({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 3 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });

  await clickButton("Subscribe");

  expect(getEntitlements).toHaveBeenCalledTimes(2);
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 3 days remaining.",
  );
  expect(createCheckoutSession).not.toHaveBeenCalled();
});

it("opens checkout directly when a displayed trial expires before Subscribe", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));
  vi.mocked(getEntitlements).mockResolvedValueOnce({
    status: "suspended",
    limits: { members: 0 },
    banner: null,
    billing: { enabled: true },
  });

  await clickButton("Subscribe");

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(createCheckoutSession).toHaveBeenCalledWith({
    plan: "standard",
    interval: "month",
    extraSeats: 0,
  });
  expect(assignSpy).toHaveBeenCalledWith(checkoutUrl);
});

it("makes the trial checkout confirmation scrollable within the viewport", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));

  await clickButton("Subscribe");

  const dialog = document.querySelector(
    '[data-testid="trial-checkout-dialog"]',
  );
  expect(dialog?.className).toContain(
    "max-h-[min(40rem,calc(100dvh-2rem))]",
  );
  expect(dialog?.className).toContain("overflow-y-auto");
  expect(dialog?.className).not.toContain("overflow-hidden");
});

it("restores focus to Subscribe after Escape dismissal under Strict Mode", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"), true);

  const subscribeButton = buttonByText("Subscribe");
  await clickButton("Subscribe");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  document.body.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(subscribeButton);
});

it("locks plan controls and keeps selected seats while trial checkout refreshes", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
  });
  await renderBillingPage(billingProps("owner"));

  const extraSeatsInput = container.querySelector<HTMLInputElement>(
    "#extra-seats-amber_guild-month",
  );
  expect(extraSeatsInput).toBeTruthy();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
    extraSeatsInput,
    "3",
  );
  extraSeatsInput?.dispatchEvent(new Event("input", { bubbles: true }));
  extraSeatsInput?.dispatchEvent(new Event("change", { bubbles: true }));
  await flush();
  expect(container.textContent).toContain("€90.00 / month");

  const refresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements).mockImplementationOnce(() => refresh.promise);
  const subscribeButton = planButtonByText("Subscribe", "Amber Guild");
  act(() => {
    subscribeButton?.click();
  });
  await flush();

  expect(extraSeatsInput?.hasAttribute("disabled")).toBe(true);
  expect(buttonByText("Yearly")?.hasAttribute("disabled")).toBe(true);
  expect(subscribeButton?.hasAttribute("disabled")).toBe(true);

  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
    extraSeatsInput,
    "0",
  );
  extraSeatsInput?.dispatchEvent(new Event("input", { bubbles: true }));
  extraSeatsInput?.dispatchEvent(new Event("change", { bubbles: true }));
  buttonByText("Yearly")?.click();
  await flush();

  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("false");
  expect(container.textContent).toContain("€90.00 / month");

  refresh.resolve({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Subscribe to Amber Guild Monthly");

  await act(async () => {
    dialogButtonByText("Continue to checkout")?.click();
  });
  await flush();

  expect(createCheckoutSession).toHaveBeenCalledWith({
    plan: "amber_guild",
    interval: "month",
    extraSeats: 3,
  });
  expect(assignSpy).toHaveBeenCalledWith(checkoutUrl);
});

it("keeps the selected interval and opener while trial checkout refreshes", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
  });
  await renderBillingPage(billingProps("owner"));

  const refresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements).mockImplementationOnce(() => refresh.promise);
  const subscribeButton = planButtonByText("Subscribe", "Amber Guild");
  act(() => {
    subscribeButton?.click();
  });
  await flush();

  buttonByText("Yearly")?.click();
  await flush();
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("false");

  refresh.resolve({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Subscribe to Amber Guild Monthly");

  await act(async () => {
    dialogButtonByText("Cancel")?.click();
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(subscribeButton);
});

it("preserves billing and retries the trial check after a transient refresh failure", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));
  vi.mocked(getEntitlements).mockRejectedValueOnce(
    new FactroveApiError("Billing is temporarily unavailable.", {
      status: 503,
      code: "UNAVAILABLE",
    }),
  );

  const subscribeButton = buttonByText("Subscribe");
  await clickButton("Subscribe");

  expect(container.textContent).toContain("Trial");
  expect(container.textContent).not.toContain("Page not found");
  expect(container.textContent).toContain("Billing is temporarily unavailable.");
  expect(buttonByText("Subscribe")).toBe(subscribeButton);
  expect(subscribeButton?.hasAttribute("disabled")).toBe(true);
  expect(buttonByText("Retry")).toBeTruthy();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(createCheckoutSession).not.toHaveBeenCalled();

  vi.mocked(getEntitlements).mockResolvedValueOnce({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 3 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });

  await clickButton("Retry");

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 3 days remaining.",
  );
  expect(container.textContent).not.toContain(
    "Billing is temporarily unavailable.",
  );
  expect(createCheckoutSession).not.toHaveBeenCalled();
});

it("keeps trial Subscribe validation independent of checkout polling", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));

  const clickRefresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  const pollRefresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements)
    .mockImplementationOnce(() => clickRefresh.promise)
    .mockImplementationOnce(() => pollRefresh.promise);

  act(() => {
    planButtonByText("Subscribe", "Team")?.click();
  });
  await flush();
  await act(async () => {
    poll?.();
  });

  clickRefresh.resolve({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 3 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 3 days remaining.",
  );
  expect(createCheckoutSession).not.toHaveBeenCalled();

  pollRefresh.resolve({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 3 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});

it("keeps trial verification retry state synchronized with the locked controls after polling", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
  });
  await renderBillingPage(billingProps("owner"));

  vi.mocked(getEntitlements).mockRejectedValueOnce(
    new FactroveApiError("Billing is temporarily unavailable.", {
      status: 503,
      code: "UNAVAILABLE",
    }),
  );

  const subscribeButton = buttonByText("Subscribe");
  await clickButton("Subscribe");

  expect(container.textContent).toContain("Billing is temporarily unavailable.");
  expect(subscribeButton?.hasAttribute("disabled")).toBe(true);
  expect(buttonByText("Yearly")?.hasAttribute("disabled")).toBe(true);
  const extraSeatsInput = container.querySelector<HTMLInputElement>(
    "#extra-seats-amber_guild-month",
  );
  expect(extraSeatsInput?.hasAttribute("disabled")).toBe(true);
  expect(buttonByText("Retry")).toBeTruthy();
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  vi.mocked(getEntitlements).mockResolvedValueOnce({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 3 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });

  await act(async () => {
    poll?.();
  });
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 3 days remaining.",
  );
  expect(subscribeButton?.hasAttribute("disabled")).toBe(false);
  expect(buttonByText("Yearly")?.hasAttribute("disabled")).toBe(false);
  expect(extraSeatsInput?.hasAttribute("disabled")).toBe(false);
  expect(buttonLabels()).not.toContain("Retry");
  expect(createCheckoutSession).not.toHaveBeenCalled();
});

it("keeps a paid subscription accepted by polling when a delayed trial refresh resolves later", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
  });
  await renderBillingPage(billingProps("owner"));

  const trialRefresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements)
    .mockImplementationOnce(() => trialRefresh.promise)
    .mockResolvedValueOnce({
      status: "active",
      limits: { members: 10 },
      banner: {
        text: "Your free trial ends in 14 days. Choose a plan in Billing.",
      },
      billing: { enabled: true },
    });
  vi.mocked(getBillingSubscription)
    .mockResolvedValueOnce({
      subscription: activeProviderSubscription,
      canManage: true,
    })
    .mockResolvedValueOnce({
      subscription: activeProviderSubscription,
      canManage: true,
    });

  act(() => {
    buttonByText("Subscribe")?.click();
  });
  await flush();

  await act(async () => {
    poll?.();
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(buttonByText("Manage Subscription")).toBeTruthy();
  expect(buttonByText("Monthly")?.hasAttribute("disabled")).toBe(false);
  expect(buttonByText("Yearly")?.hasAttribute("disabled")).toBe(false);
  expect(container.textContent).not.toContain(
    "Paying now ends your free trial immediately",
  );

  trialRefresh.resolve({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(buttonByText("Manage Subscription")).toBeTruthy();
  expect(container.textContent).not.toContain(
    "Paying now ends your free trial immediately",
  );
});

it("keeps trial days from the latest accepted refresh when an older poll resolves late", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));

  const pollRefresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements)
    .mockImplementationOnce(() => pollRefresh.promise)
    .mockResolvedValueOnce({
      status: "active",
      limits: { members: 10 },
      banner: {
        text: "Your free trial ends in 1 day. Choose a plan in Billing.",
      },
      billing: { enabled: true },
    });

  await act(async () => {
    poll?.();
  });
  await flush();
  await clickButton("Subscribe");

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain(
    "Paying now ends your free trial immediately, with 1 day remaining.",
  );

  pollRefresh.resolve({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 2 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  await flush();

  const dialogAfterPoll = document.querySelector('[role="dialog"]');
  expect(dialogAfterPoll?.textContent).toContain(
    "Paying now ends your free trial immediately, with 1 day remaining.",
  );
  expect(dialogAfterPoll?.textContent).not.toContain("2 days");
});

it("does not open checkout when trial refresh reveals an active paid subscription", async () => {
  mockEnabledBilling({
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    memberLimit: 10,
    subscription: null,
    plans: trialOfferedPlans,
  });
  await renderBillingPage(billingProps("owner"));
  vi.mocked(getEntitlements).mockResolvedValueOnce({
    status: "active",
    limits: { members: 10 },
    banner: {
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
    },
    billing: { enabled: true },
  });
  vi.mocked(getBillingSubscription).mockResolvedValueOnce({
    subscription: {
      ...activeProviderSubscription,
      plan: "standard",
    },
    canManage: true,
  });

  await clickButton("Subscribe");

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(createCheckoutSession).not.toHaveBeenCalled();
  expect(assignSpy).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("already has an active subscription");
  expect(container.textContent).toContain("Manage Subscription");
});

it("updates Team plan totals live for monthly and yearly extra seats", async () => {
  mockEnabledBilling({ subscription: null });
  await renderBillingPage(billingProps("owner"));

  const updateSeats = async (interval: "month" | "year", value: string) => {
    const input = container.querySelector<HTMLInputElement>(`#extra-seats-amber_guild-${interval}`);
    expect(input).toBeTruthy();
    input?.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    return input;
  };

  expect(container.textContent).toContain("€63.00 / month");
  const monthlyInput = await updateSeats("month", "1");
  expect(container.textContent).toContain("€72.00 / month");
  expect(container.textContent).toContain("Total seats: 13");
  expect(document.activeElement).toBe(monthlyInput);
  const monthlyLiveRegion = container.querySelector('[aria-live="polite"]');
  expect(monthlyLiveRegion?.getAttribute("aria-atomic")).toBe("true");
  expect(monthlyLiveRegion?.textContent).toContain("€72.00 / month");
  expect(monthlyLiveRegion?.textContent).toContain("Total seats: 13");
  await updateSeats("month", "2");
  expect(container.textContent).toContain("€81.00 / month");
  expect(container.textContent).toContain("Total seats: 14");
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain("€81.00 / month");
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain("Total seats: 14");
  await updateSeats("month", "");
  expect(container.textContent).toContain("€63.00 / month");

  await clickButton("Yearly");
  await updateSeats("year", "0");
  expect(container.textContent).toContain("€630.00 / year");
  await updateSeats("year", "1");
  expect(container.textContent).toContain("€720.00 / year");
  await updateSeats("year", "3");
  expect(container.textContent).toContain("€900.00 / year");
});

it("quotes a complimentary current plan using the same extra seats sent to checkout", async () => {
  mockEnabledBilling({
    subscription: {
      ...activeProviderSubscription,
      plan: "amber_guild",
      interval: "year",
      source: "grant",
      extraSeats: 3,
    },
  });
  await renderBillingPage(billingProps("owner"));
  const input = container.querySelector<HTMLInputElement>("#extra-seats-amber_guild-year");
  expect(container.textContent).toContain("€630.00 / year");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "2");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(container.textContent).toContain("€810.00 / year");
  act(() => { planButtonByText("Subscribe", "Amber Guild")?.click(); });
  await flush();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(createCheckoutSession).toHaveBeenCalledWith({
    plan: "amber_guild",
    interval: "year",
    extraSeats: 2,
  });
  expect(assignSpy).toHaveBeenCalledWith(checkoutUrl);
});

it("defaults the plans interval to the active subscription interval", async () => {
  mockEnabledBilling({
    subscription: { ...activeProviderSubscription, plan: "amber_guild", interval: "year" },
  });
  await renderBillingPage(billingProps("owner"));
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("false");
});

it("follows the settled subscription interval after an old grant is read on checkout return", async () => {
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  getBillingSubscription
    .mockResolvedValueOnce({
      subscription: {
        ...activeProviderSubscription,
        plan: "amber_guild",
        interval: "year",
        source: "grant",
      },
      canManage: true,
    })
    .mockResolvedValueOnce({
      subscription: { ...activeProviderSubscription, interval: "month" },
      canManage: true,
    });
  listOfferedPlans.mockResolvedValue(offeredPlans);
  await renderBillingPage(billingProps("owner"));
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("true");
  await clickButton("Refresh");
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("false");
});

it("keeps a manually selected plans interval during an in-page refresh", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({
    subscription: {
      ...activeProviderSubscription,
      plan: "amber_guild",
      interval: "year",
      source: "grant",
    },
  });
  await renderBillingPage(billingProps("owner"));

  await clickButton("Monthly");
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("true");
  await clickButton("Refresh");

  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("false");

  await act(async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
  });
  await flush();
  expect(container.textContent).not.toContain("Checkout completed");
});

it("clears the checkout banner after the refreshed subscription is active", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: activeProviderSubscription });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).not.toContain("Checkout completed");
});

it("does not confirm an ID-less checkout return from a tab-wide stored transaction id", async () => {
  window.sessionStorage.setItem(
    "factrove.checkout-return-transaction",
    openCheckoutTransactionId,
  );
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  const replaceState = vi.spyOn(window.history, "replaceState");
  mockEnabledBilling({ subscription: activeProviderSubscription });
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true, settled: true });

  await renderBillingPage(billingProps("owner"));

  expect(getBillingSubscription).toHaveBeenCalledTimes(1);
  expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Checkout completed");
  expect(replaceState).not.toHaveBeenCalled();
});

it("keeps an ID-less return dismissible when the server only records an older completed purchase", async () => {
  const olderCompletedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  const replaceState = vi.spyOn(window.history, "replaceState");
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
  });
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true, settled: true });

  await renderBillingPage(billingProps("owner"));

  expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Checkout completed");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
  });
  expect(container.textContent).not.toContain("Checkout completed");
  expect(replaceState).toHaveBeenCalledWith(window.history.state, "", window.location.pathname);
});

it("does not confirm an ID-less return from an older recovery marker", async () => {
  const olderCompletedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  const pendingRecoveryTransactionId = "txn_0123456789abcdefghjkmnpqrw";
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
    pendingRecoveryTransactionId,
  });
  getCheckoutConfirmation.mockResolvedValue({ kind: "recovery", confirmed: true, settled: true });

  await renderBillingPage(billingProps("owner"));

  expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Checkout completed");
});

it("preserves a definitive rejection for the pending recovery return identifier", async () => {
  const olderCompletedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  const pendingRecoveryTransactionId = "txn_0123456789abcdefghjkmnpqrw";
  window.location.search = `?checkout=completed&_ptxn=${pendingRecoveryTransactionId}`;
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed&_ptxn=${pendingRecoveryTransactionId}`;
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
    pendingRecoveryTransactionId,
  });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));

  await renderBillingPage(billingProps("owner"));

  const rejectedKey = `factrove.checkout-return-rejected:${encodeURIComponent("org-1")}:${encodeURIComponent(pendingRecoveryTransactionId)}`;
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");
  expect(container.textContent).toContain("Checkout completed");
  const confirmationCalls = getCheckoutConfirmation.mock.calls.length;

  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  act(() => {
    root.unmount();
  });
  root = createRoot(container);
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
    pendingRecoveryTransactionId,
  });
  await renderBillingPage(billingProps("owner"));

  expect(getCheckoutConfirmation.mock.calls.length).toBe(confirmationCalls);
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");
  expect(container.textContent).toContain("Checkout completed");
});

it("keeps the checkout notice for an ID-less return through unrelated subscription changes", async () => {
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  const replaceState = vi.spyOn(window.history, "replaceState");
  mockEnabledBilling({ subscription: activeProviderSubscription });

  await renderBillingPage(billingProps("owner"));

  expect(getBillingSubscription).toHaveBeenCalledOnce();
  expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Checkout completed");
  expect(replaceState).not.toHaveBeenCalled();

  getBillingSubscription.mockResolvedValueOnce({
    subscription: {
      ...activeProviderSubscription,
      extraSeats: 1,
      cancelAtPeriodEnd: true,
    },
    canManage: true,
  });
  await clickButton("Refresh");
  expect(container.textContent).toContain("Checkout completed");
});

it("keeps the checkout notice for an ID-less return after an unrelated subscription activation", async () => {
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  const replaceState = vi.spyOn(window.history, "replaceState");
  mockEnabledBilling({
    subscription: { ...activeProviderSubscription, status: "canceled" },
  });

  await renderBillingPage(billingProps("owner"));
  expect(container.textContent).toContain("Checkout completed");

  getBillingSubscription.mockResolvedValueOnce({
    subscription: activeProviderSubscription,
    canManage: true,
  });
  await clickButton("Refresh");
  expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Checkout completed");
  expect(replaceState).not.toHaveBeenCalled();
});

it("falls back to billing refresh when a stored return transaction is rejected as missing", async () => {
  let poll: (() => void) | undefined;
  const originalReplaceState = window.history.replaceState.bind(window.history);
  const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation((state, title, url) => {
    originalReplaceState(state, title, url);
  });
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => { poll = callback as () => void; return 1; }) as typeof window.setInterval);
  setCheckoutCompleted();
  window.sessionStorage.setItem("factrove.checkout-return-transaction", "txn_0123456789abcdefghjkmnpqrs");
  mockEnabledBilling({ subscription: activeProviderSubscription });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  await renderBillingPage(billingProps("owner"));
  await act(async () => { poll?.(); });
  await flush();
  expect(getCheckoutConfirmation).toHaveBeenCalled();
  expect(getBillingSubscription.mock.calls.length).toBeGreaterThan(1);
  expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBeNull();
  expect(replaceState.mock.calls.some(([, , url]) => typeof url === "string" && !url.includes("_ptxn"))).toBe(true);
  expect(container.textContent).toContain("Checkout completed");
  await act(async () => { poll?.(); });
  await flush();
  expect(window.location.search).toContain("checkout=completed");
  expect(container.textContent).toContain("Checkout completed");
});

it("refreshes billing and keeps the notice for an older confirmation response", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => { poll = callback as () => void; return 1; }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase" });
  mockEnabledBilling({ subscription: null });
  await renderBillingPage(billingProps("owner"));
  expect(getBillingSubscription).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Checkout completed");
  await act(async () => { poll?.(); });
  await flush();
  expect(getBillingSubscription.mock.calls.length).toBeGreaterThan(2);
  expect(container.textContent).toContain("Checkout completed");
});

it("applies the post-confirmation subscription snapshot before clearing checkout notice", async () => {
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "recovery", confirmed: true, settled: true });
  mockEnabledBilling({ subscription: { ...activeProviderSubscription, currentPeriodEnd: "2027-01-01T00:00:00.000Z" } });
  getBillingSubscription
    .mockResolvedValueOnce({ subscription: { ...activeProviderSubscription, currentPeriodEnd: "2027-01-01T00:00:00.000Z" }, canManage: true })
    .mockResolvedValueOnce({ subscription: { ...activeProviderSubscription, interval: "year", currentPeriodEnd: "2028-01-01T00:00:00.000Z" }, canManage: true });

  await renderBillingPage(billingProps("owner"));

  expect(getCheckoutConfirmation).toHaveBeenCalled();
  expect(getBillingSubscription).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("Checkout completed");
  expect(container.textContent).toContain("Renews on 1 January 2028 UTC");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("false");
});

it("keeps the checkout notice while recovery is still rendered as past due", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: { ...activeProviderSubscription, status: "past_due" } });
  getCheckoutConfirmation.mockResolvedValue({ kind: "recovery", confirmed: true, settled: true });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Payment is past due");
  expect(container.textContent).toContain("Checkout completed");
});

it("keeps action feedback while background checkout retries refresh billing", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: activeProviderSubscription });
  createPortalSession.mockRejectedValue(new Error("portal unavailable"));
  await renderBillingPage(billingProps("owner"));

  await clickButton("Manage Subscription");
  expect(container.textContent).toContain("Action failed. Try again.");
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true });
  await act(async () => { poll?.(); });
  await flush();

  expect(container.textContent).toContain("Action failed. Try again.");
});

it("keeps polling beyond the old timeout without replacing billing controls, then confirms the transaction", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: { ...activeProviderSubscription, status: "past_due" } });
  getBillingSubscription.mockResolvedValueOnce({
    subscription: { ...activeProviderSubscription, status: "past_due" },
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Checkout completed.");
  expect(container.textContent).toContain("Manage Subscription");
  for (let attempt = 0; attempt < 7; attempt += 1) {
    now += 30_000;
    await act(async () => { poll?.(); });
    await flush();
  }
  expect(getCheckoutConfirmation.mock.calls.length).toBeGreaterThan(6);
  expect(container.textContent).toContain("Checkout completed.");
  expect(window.location.search).toContain("checkout=completed");
  expect(container.textContent).toContain("Manage Subscription");

  getCheckoutConfirmation.mockResolvedValue({ kind: "recovery", confirmed: true, settled: true });
  getBillingSubscription
    .mockResolvedValueOnce({
      subscription: { ...activeProviderSubscription, interval: "year" },
      canManage: true,
      openCheckout: false,
      openCheckoutTransactionId: null,
    })
    .mockResolvedValueOnce({
      subscription: { ...activeProviderSubscription, interval: "year" },
      canManage: true,
      openCheckout: false,
      openCheckoutTransactionId: null,
    });
  now += 30_000;
  await act(async () => { poll?.(); });
  await flush();
  expect(container.textContent).not.toContain("Checkout completed.");
  expect(container.textContent).toContain("Manage Subscription");
  expect(container.textContent).not.toContain("Cancel checkout");
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("true");
  expect(buttonByText("Monthly")?.getAttribute("aria-pressed")).toBe("false");
});

it("retains a pending checkout transaction ID until settlement", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: null });
  await renderBillingPage(billingProps("owner"));

  expect(getCheckoutConfirmation).toHaveBeenCalledWith(openCheckoutTransactionId);
  expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBe(openCheckoutTransactionId);
  expect(window.location.search).toContain(`_ptxn=${openCheckoutTransactionId}`);
  expect(container.textContent).toContain("Checkout completed");

  await act(async () => { poll?.(); });
  await flush();
  expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBe(openCheckoutTransactionId);

  // The webhook lands before the next subscription read, then confirmation settles.
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true, settled: true });
  getBillingSubscription.mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: false,
    openCheckoutTransactionId: null,
  });
  await act(async () => { poll?.(); });
  await flush();
  expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBeNull();
  expect(container.textContent).not.toContain("Checkout completed");
});

it("keeps a rejected checkout transaction rejected across reload after _ptxn is stripped", async () => {
  const originalReplaceState = window.history.replaceState.bind(window.history);
  const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation((state, title, url) => {
    originalReplaceState(state, title, url);
  });
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: activeProviderSubscription });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  await renderBillingPage(billingProps("owner"));

  const rejectedKey = `factrove.checkout-return-rejected:${encodeURIComponent("org-1")}:${encodeURIComponent(openCheckoutTransactionId)}`;
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");
  expect(window.sessionStorage.getItem("factrove.checkout-return-rejected")).toBeNull();
  expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBeNull();
  expect(replaceState.mock.calls.some(([, , url]) => typeof url === "string" && !url.includes("_ptxn"))).toBe(true);
  expect(container.textContent).toContain("Checkout completed");
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  const callsBeforeReload = getCheckoutConfirmation.mock.calls.length;

  act(() => {
    root.unmount();
  });
  root = createRoot(container);
  mockEnabledBilling({ subscription: activeProviderSubscription });
  await renderBillingPage(billingProps("owner"));
  expect(getCheckoutConfirmation.mock.calls.length).toBe(callsBeforeReload);
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");
  expect(window.sessionStorage.getItem("factrove.checkout-return-rejected")).toBeNull();
  expect(container.textContent).toContain("Checkout completed");
});

it("keeps a rejected return pending across reload when an older purchase is completed", async () => {
  const originalReplaceState = window.history.replaceState.bind(window.history);
  const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation((state, title, url) => {
    originalReplaceState(state, title, url);
  });
  const olderCompletedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
  });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  await renderBillingPage(billingProps("owner"));

  const rejectedKey = `factrove.checkout-return-rejected:${encodeURIComponent("org-1")}:${encodeURIComponent(openCheckoutTransactionId)}`;
  const pendingReturnKey = `factrove.checkout-return-rejected:${encodeURIComponent("org-1")}:${encodeURIComponent("pending-return")}`;
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");
  expect(window.sessionStorage.getItem(pendingReturnKey)).toBe("1");
  expect(window.sessionStorage.getItem("factrove.checkout-return-transaction")).toBeNull();
  expect(replaceState.mock.calls.some(([, , url]) => typeof url === "string" && !url.includes("_ptxn"))).toBe(true);
  expect(container.textContent).toContain("Checkout completed");
  expect(getCheckoutConfirmation).not.toHaveBeenCalledWith(olderCompletedTransactionId);
  const confirmationCalls = getCheckoutConfirmation.mock.calls.length;

  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  act(() => {
    root.unmount();
  });
  root = createRoot(container);
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
  });
  await renderBillingPage(billingProps("owner"));

  expect(getCheckoutConfirmation.mock.calls.length).toBe(confirmationCalls);
  expect(window.sessionStorage.getItem(pendingReturnKey)).toBe("1");
  expect(container.textContent).toContain("Checkout completed");
});

it("keeps a rejected checkout return tied to its transaction when storage is unavailable and an older purchase is completed", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  const olderCompletedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  const originalReplaceState = window.history.replaceState.bind(window.history);
  vi.spyOn(window.history, "replaceState").mockImplementation((state, title, url) => {
    originalReplaceState(state, title, url);
  });
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
  });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  const restoreStorage = blockSessionStorage();
  try {
    await renderBillingPage(billingProps("owner"));
    expect(getCheckoutConfirmation).toHaveBeenCalledWith(openCheckoutTransactionId);
    expect(getCheckoutConfirmation).not.toHaveBeenCalledWith(olderCompletedTransactionId);
    expect(window.location.search).toContain(`_ptxn=${openCheckoutTransactionId}`);
    expect(container.textContent).toContain("Checkout completed");

    await clickButton("Refresh");
    expect(getCheckoutConfirmation).not.toHaveBeenCalledWith(olderCompletedTransactionId);
    expect(container.textContent).toContain("Checkout completed");

    await act(async () => { poll?.(); });
    await flush();
    expect(getCheckoutConfirmation).not.toHaveBeenCalledWith(olderCompletedTransactionId);
    expect(container.textContent).toContain("Checkout completed");

    const callsBeforeReload = getCheckoutConfirmation.mock.calls.length;
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    mockEnabledBilling({ subscription: activeProviderSubscription });
    vi.mocked(getBillingSubscription).mockResolvedValue({
      subscription: activeProviderSubscription,
      canManage: true,
      completedCheckoutTransactionId: olderCompletedTransactionId,
    });
    await renderBillingPage(billingProps("owner"));
    expect(getCheckoutConfirmation.mock.calls.length).toBe(callsBeforeReload + 1);
    expect(getCheckoutConfirmation).toHaveBeenLastCalledWith(openCheckoutTransactionId);
    expect(getCheckoutConfirmation).not.toHaveBeenCalledWith(olderCompletedTransactionId);
    expect(container.textContent).toContain("Checkout completed");
  } finally {
    restoreStorage();
  }
});

it("keeps an uncorrelated ID-less checkout return dismissible and cancellable", async () => {
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  mockEnabledBilling({ subscription: null });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: null,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  const restoreStorage = blockSessionStorage();
  try {
    await renderBillingPage(billingProps("owner"));
    expect(getCheckoutConfirmation).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Checkout completed");
    expect(hasButton("Cancel checkout")).toBe(false);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
    });
    await flush();
    expect(container.textContent).not.toContain("Checkout completed");
    expect(hasButton("Cancel checkout")).toBe(true);
  } finally {
    restoreStorage();
  }
});

it("shows Cancel checkout after dismissing a rejected return for a different open checkout when storage is unavailable", async () => {
  const rejectedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  window.location.search = `?checkout=completed&_ptxn=${rejectedTransactionId}`;
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed&_ptxn=${rejectedTransactionId}`;
  mockEnabledBilling({ subscription: null });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: null,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  const restoreStorage = blockSessionStorage();
  try {
    await renderBillingPage(billingProps("owner"));
    expect(getCheckoutConfirmation).toHaveBeenCalledWith(rejectedTransactionId);
    expect(container.textContent).toContain("Checkout completed");
    expect(hasButton("Cancel checkout")).toBe(false);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
    });
    await flush();
    expect(container.textContent).not.toContain("Checkout completed");
    expect(hasButton("Cancel checkout")).toBe(true);
  } finally {
    restoreStorage();
  }
});

it("renders billing on an ordinary visit when sessionStorage is unavailable", async () => {
  mockEnabledBilling({ subscription: activeProviderSubscription });
  const restoreStorage = blockSessionStorage();
  try {
    await renderBillingPage(billingProps("owner"));
    expect(buttonByText("Manage Subscription")).toBeTruthy();
    expect(getBillingSubscription).toHaveBeenCalledOnce();
    expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  } finally {
    restoreStorage();
  }
});

it("confirms a checkout return when sessionStorage is unavailable", async () => {
  setCheckoutCompleted();
  const replaceState = vi.spyOn(window.history, "replaceState");
  mockEnabledBilling({ subscription: activeProviderSubscription });
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true, settled: true });
  const restoreStorage = blockSessionStorage();
  try {
    await renderBillingPage(billingProps("owner"));
    expect(getCheckoutConfirmation).toHaveBeenCalledWith(openCheckoutTransactionId);
    expect(container.textContent).not.toContain("Checkout completed");
    expect(replaceState).toHaveBeenCalledWith(window.history.state, "", window.location.pathname);
  } finally {
    restoreStorage();
  }
});

it("keeps an uncorrelated ID-less checkout return dismissible when storage is unavailable and an older recovery marker is present", async () => {
  const olderCompletedTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  const pendingRecoveryTransactionId = "txn_0123456789abcdefghjkmnpqrw";
  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  const replaceState = vi.spyOn(window.history, "replaceState");
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    completedCheckoutTransactionId: olderCompletedTransactionId,
    pendingRecoveryTransactionId,
  });
  getCheckoutConfirmation.mockResolvedValue({ kind: "recovery", confirmed: true, settled: true });
  const restoreStorage = blockSessionStorage();
  try {
    await renderBillingPage(billingProps("owner"));
    expect(getCheckoutConfirmation).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Checkout completed");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
    });
    expect(container.textContent).not.toContain("Checkout completed");
    expect(replaceState).toHaveBeenCalledWith(window.history.state, "", window.location.pathname);
  } finally {
    restoreStorage();
  }
});

it("does not confirm a later ID-less return from a recovery marker after a rejected checkout", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: null });
  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  await renderBillingPage(billingProps("owner"));

  const rejectedKey = `factrove.checkout-return-rejected:${encodeURIComponent("org-1")}:${encodeURIComponent(openCheckoutTransactionId)}`;
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");

  window.location.search = "?checkout=completed";
  window.location.href = `${window.location.origin}${window.location.pathname}?checkout=completed`;
  act(() => {
    root.unmount();
  });
  root = createRoot(container);
  mockEnabledBilling({ subscription: null });
  await renderBillingPage(billingProps("owner"));
  expect(container.textContent).toContain("Checkout completed");

  const laterTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  getCheckoutConfirmation.mockReset();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true, settled: true });
  getBillingSubscription
    .mockResolvedValueOnce({
      subscription: activeProviderSubscription,
      canManage: true,
      pendingRecoveryTransactionId: laterTransactionId,
    })
    .mockResolvedValueOnce({
      subscription: activeProviderSubscription,
      canManage: true,
    });
  await act(async () => {
    poll?.();
  });
  await flush();
  expect(getCheckoutConfirmation).not.toHaveBeenCalled();
  expect(window.sessionStorage.getItem(rejectedKey)).toBe("1");
  expect(container.textContent).toContain("Checkout completed");
});

it("keeps transaction tracking after the notice is dismissed", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  await renderBillingPage(billingProps("owner"));
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
  });
  expect(container.textContent).not.toContain("Checkout completed.");
  expect(hasButton("Cancel checkout")).toBe(false);
  const callsBeforePolling = getCheckoutConfirmation.mock.calls.length;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    await act(async () => { poll?.(); });
    await flush();
  }
  expect(getCheckoutConfirmation.mock.calls.length).toBeGreaterThan(callsBeforePolling + 6);
  getCheckoutConfirmation.mockResolvedValue({ kind: "recovery", confirmed: true });
  getBillingSubscription.mockResolvedValueOnce({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: false,
    openCheckoutTransactionId: null,
  });
  const callsBeforeConfirmation = getCheckoutConfirmation.mock.calls.length;
  await act(async () => { poll?.(); });
  await flush();
  expect(getCheckoutConfirmation.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeConfirmation + 1);
  expect(container.textContent).not.toContain("Checkout completed.");
  expect(container.textContent).toContain("Manage Subscription");
});

it("shows Cancel checkout after dismissal when a different checkout replaces the tracked return", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  const replacementTransactionId = "txn_0123456789abcdefghjkmnpqrz";
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  await renderBillingPage(billingProps("owner"));
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Dismiss checkout notice"]')?.click();
  });
  await flush();
  expect(hasButton("Cancel checkout")).toBe(false);

  getCheckoutConfirmation.mockRejectedValue(new FactroveApiError("missing", { status: 404, code: "CHECKOUT_NOT_FOUND" }));
  vi.mocked(getBillingSubscription).mockResolvedValueOnce({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId: replacementTransactionId,
  });
  await act(async () => { poll?.(); });
  await flush();
  expect(hasButton("Cancel checkout")).toBe(true);

  cancelCheckoutSession.mockResolvedValue(undefined);
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: false,
    openCheckoutTransactionId: null,
  });
  await act(async () => { await clickButton("Cancel checkout"); });
  expect(cancelCheckoutSession).toHaveBeenCalledWith(replacementTransactionId);
});

it("preserves a manual interval choice and an open plan dialog during checkout refresh", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1;
  }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: activeProviderSubscription });
  await renderBillingPage(billingProps("owner"));

  await clickButton("Yearly");
  await clickButton("Change to this plan");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true });
  getBillingSubscription.mockResolvedValueOnce({
    subscription: activeProviderSubscription,
    canManage: true,
    openCheckout: false,
    openCheckoutTransactionId: null,
  });

  await act(async () => { poll?.(); });
  await flush();

  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(buttonByText("Yearly")?.getAttribute("aria-pressed")).toBe("true");
});

it("moves focus from a checkout notice control to Plans when completion clears the notice", async () => {
  let poll: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation(((callback: TimerHandler) => { poll = callback as () => void; return 1; }) as typeof window.setInterval);
  setCheckoutCompleted();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: false });
  mockEnabledBilling({ subscription: { ...activeProviderSubscription, status: "past_due" } });
  await renderBillingPage(billingProps("owner"));
  container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss checkout notice"]')?.focus();
  getCheckoutConfirmation.mockResolvedValue({ kind: "purchase", confirmed: true, settled: true });
  getBillingSubscription
    .mockResolvedValueOnce({ subscription: activeProviderSubscription, canManage: true, openCheckout: false })
    .mockResolvedValueOnce({ subscription: activeProviderSubscription, canManage: true, openCheckout: false });
  await act(async () => { poll?.(); });
  await flush();
  expect(container.textContent).not.toContain("Checkout completed");
  expect(document.activeElement).toBe([...container.querySelectorAll("h2")].find((heading) => heading.textContent === "Plans"));
});

it("refreshes the organization banner when a paid active subscription is observed", async () => {
  mockEnabledBilling({ subscription: activeProviderSubscription });
  const refresh = vi.fn();
  window.addEventListener("factrove:entitlements-refresh", refresh);
  await renderBillingPage(billingProps("owner"));
  window.removeEventListener("factrove:entitlements-refresh", refresh);
  expect(refresh).toHaveBeenCalledOnce();
});

it("keeps the seat line and omits the feature list when display fields are absent", async () => {
  mockEnabledBilling({
    subscription: null,
    plans: offeredPlansWithoutDisplay,
  });

  await renderBillingPage(billingProps("owner"));

  const billingCards = [...container.querySelectorAll('[data-slot="card"]')];
  const planCard = billingCards.find((card) => card.querySelector("h3"));
  expect(planCard).toBeTruthy();
  expect(planCard?.textContent).toContain("4 seats included");
  expect(planCard?.querySelectorAll("ul")).toHaveLength(0);
  expect(planCard?.querySelectorAll("li")).toHaveLength(0);
  expect(planCard?.querySelector("svg")).toBeNull();
  expect(planCard?.textContent).not.toContain("Fixture tagline cobalt");
});

it("renders provider billing controls for an owner", async () => {
  mockEnabledBilling({
    subscription: activeProviderSubscription,
  });

  await renderBillingPage(billingProps("owner"));

  await clickButton("Manage Subscription");
  expect(createPortalSession).toHaveBeenCalledTimes(1);
  expect(assignSpy).toHaveBeenCalledWith(portalUrl);

  const amberGuildButton = planButtonByText(
    "Change to this plan",
    "Amber Guild",
  );
  amberGuildButton?.click();
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(previewPlanChange).toHaveBeenCalledTimes(1);
  expect(dialog?.textContent).toContain("€15.00");

  await clickButton("Confirm change");
  expect(changeSubscription).toHaveBeenCalledTimes(1);
});

it("shows a Paddle proration credit in the change dialog", async () => {
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(previewPlanChange).mockResolvedValueOnce({
    amountDueNow: 0,
    creditToBalance: 22537,
    currency: "USD",
    nextBilledAt: null,
  });

  await renderBillingPage(billingProps("owner"));
  planButtonByText("Change to this plan", "Amber Guild")?.click();
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Amount due now: $0.00");
  expect(dialog?.textContent).toContain("Credit to balance: $225.37");
});

it("shows applied proration credit separately from balance credit in the change dialog", async () => {
  mockEnabledBilling({ subscription: activeProviderSubscription });
  vi.mocked(previewPlanChange).mockResolvedValueOnce({
    amountDueNow: 0,
    creditToBalance: 202,
    creditKind: "balance",
    prorationCredit: 9798,
    currency: "USD",
    nextBilledAt: null,
  });

  await renderBillingPage(billingProps("owner"));
  planButtonByText("Change to this plan", "Amber Guild")?.click();
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Amount due now: $0.00");
  expect(dialog?.textContent).toContain("Proration credit: $97.98");
  expect(dialog?.textContent).toContain("Credit to balance: $2.02");
});

it("renders complimentary grant billing with a Subscribe button", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "active",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      source: "grant",
    },
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Complimentary");
  expect(buttonByText("Subscribe")).toBeTruthy();
});

it("renders suspended organization billing with a Subscribe button", async () => {
  mockEnabledBilling({
    status: "suspended",
    banner: { text: "Organization suspended" },
    memberLimit: null,
    subscription: null,
  });

  await renderBillingPage(billingProps("owner", "suspended"));

  expect(container.textContent.toLowerCase()).toContain("suspended");
  expect(buttonByText("Subscribe")).toBeTruthy();
});

it("shows members an owner-only notice instead of the billing page", async () => {
  mockEnabledBilling({
    callerRole: "member",
    canManage: false,
    subscription: activeProviderSubscription,
  });

  await renderBillingPage(billingProps("member"));

  expect(container.textContent).toContain(
    "Only an organization owner can view billing.",
  );
  expect(container.textContent).not.toContain("Current plan");
  expect(container.textContent).not.toContain("Plans");
  const labels = buttonLabels();
  expect(labels).not.toContain("Subscribe");
  expect(labels).not.toContain("Manage Subscription");
  expect(labels).not.toContain("Change plan or seats");
});

it("formats zero-decimal JPY plan prices and preview amounts without dividing by 100", async () => {
  mockEnabledBilling({
    subscription: activeProviderSubscription,
  });

  vi.mocked(listOfferedPlans).mockResolvedValue({
    plans: [
      {
        key: "amber_guild",
        interval: "month",
        includedSeats: 12,
        allowsExtraSeats: true,
        price: { amount: 1500, currency: "JPY" },
        extraSeatPrice: { amount: 900, currency: "JPY" },
      },
    ],
  });

  vi.mocked(previewPlanChange).mockResolvedValue({
    amountDueNow: 1500,
    creditToBalance: 0,
    currency: "JPY",
    nextBilledAt: "2027-02-01T00:00:00.000Z",
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("¥1,500");
  expect(container.textContent).not.toContain("¥15");

  planButtonByText("Change to this plan", "Amber Guild")?.click();
  await flush();

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(previewPlanChange).toHaveBeenCalledTimes(1);
  expect(dialog?.textContent).toContain("¥1,500");
  expect(dialog?.textContent).not.toContain("¥15");

  const extraSeatsInput = dialog?.querySelector<HTMLInputElement>("input");
  await act(async () => {
    extraSeatsInput?.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(extraSeatsInput, "2");
    extraSeatsInput?.dispatchEvent(new Event("input", { bubbles: true }));
    extraSeatsInput?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(dialog?.textContent).toContain("¥3,300");
  expect(dialog?.textContent).toContain("Total seats: 14");
  expect(document.activeElement).toBe(extraSeatsInput);
  const dialogLiveRegion = dialog?.querySelector('[aria-live="polite"]');
  expect(dialogLiveRegion?.getAttribute("aria-atomic")).toBe("true");
  expect(dialogLiveRegion?.textContent).toContain("¥3,300");
  expect(dialogLiveRegion?.textContent).toContain("Total seats: 14");
});

it("renders Page not found without redirecting or fetching billing data when entitlements fail", async () => {
  vi.mocked(getEntitlements).mockRejectedValue(
    Object.assign(new Error("Internal Server Error"), {
      status: 500,
      statusCode: 500,
    }),
  );

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Page not found");
  expect(headerLabels()).toEqual(["factrove", "Back to library", "Sign out"]);
  expectSharedHeader();
  expect(anchorsByText("Back to library")).toHaveLength(1);
  expect(container.querySelector('main a[href="/"]')).toBeNull();
  expect(assignSpy).not.toHaveBeenCalled();
  expect(getBillingSubscription).not.toHaveBeenCalled();
  expect(listOfferedPlans).not.toHaveBeenCalled();
});

it("redirects an initial entitlements 401 to login when billing is enabled", async () => {
  vi.mocked(getEntitlements).mockRejectedValue(
    new FactroveApiError("Sign in to continue.", {
      status: 401,
      code: "UNAUTHENTICATED",
    }),
  );
  const fetchMock = vi.fn(async () =>
    availabilityResponse({ enabled: true }),
  );
  vi.stubGlobal("fetch", fetchMock);

  await renderBillingPage(billingProps("owner"));

  expect(fetchMock).toHaveBeenCalledWith(
    `${browserApiUrl()}/api/v1/billing/availability`,
    {
      credentials: "omit",
      cache: "no-store",
    },
  );
  expect(assignSpy).toHaveBeenCalledWith(authPageHref("login", "/billing"));
  expect(getBillingSubscription).not.toHaveBeenCalled();
  expect(listOfferedPlans).not.toHaveBeenCalled();
});

it("renders Page not found for an initial entitlements 401 when billing is disabled", async () => {
  vi.mocked(getEntitlements).mockRejectedValue(
    new FactroveApiError("Sign in to continue.", {
      status: 401,
      code: "UNAUTHENTICATED",
    }),
  );
  const fetchMock = vi.fn(async () =>
    availabilityResponse({ enabled: false }),
  );
  vi.stubGlobal("fetch", fetchMock);

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Page not found");
  expect(assignSpy).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(container.querySelector("main")?.className).not.toContain("px-5");
  expect(
    container.querySelector('[data-testid="not-found-notice"]')?.parentElement
      ?.className,
  ).toContain("px-5 py-10 sm:px-8");
  expect(getBillingSubscription).not.toHaveBeenCalled();
  expect(listOfferedPlans).not.toHaveBeenCalled();
});

it("tells suspended members to ask an owner, without billing details", async () => {
  mockEnabledBilling({
    status: "suspended",
    banner: { text: "Organization suspended" },
    memberLimit: null,
    callerRole: "member",
    canManage: false,
    subscription: null,
  });

  await renderBillingPage(billingProps("member", "suspended"));

  expect(container.textContent).toContain(
    "Access to this organization is suspended. Ask an organization owner",
  );

  const labels = buttonLabels();
  expect(labels).not.toContain("Subscribe");
  expect(labels).not.toContain("Manage Subscription");
  expect(labels).not.toContain("Change plan or seats");
});

it("replaces the billing page with the owner-only notice when previewing a plan change is forbidden", async () => {
  mockEnabledBilling({
    subscription: activeProviderSubscription,
    canManage: true,
  });

  vi.mocked(getBillingSubscription)
    .mockResolvedValueOnce({
      subscription: activeProviderSubscription,
      canManage: true,
    })
    .mockResolvedValue({
      subscription: activeProviderSubscription,
      canManage: false,
    });

  const preview = deferred<{
    amountDueNow: number;
    currency: string;
    nextBilledAt: string;
  }>();
  vi.mocked(previewPlanChange).mockImplementationOnce(() => preview.promise);

  await renderBillingPage(billingProps("owner"));

  act(() => {
    planButtonByText("Change to this plan", "Amber Guild")?.click();
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  act(() => {
    preview.reject(
      forbiddenError("The server rejected this billing change."),
    );
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const labels = buttonLabels();
  expect(labels).not.toContain("Manage Subscription");
  expect(labels).not.toContain("Change plan or seats");
  expect(labels).not.toContain("Change to this plan");
  expect(labels).not.toContain("Adjust seats");
  expect(container.textContent).toContain(
    "Only an organization owner can view billing.",
  );
});

it("keeps an owner's page and shows the reason when an action is refused", async () => {
  mockEnabledBilling();
  vi.mocked(createPortalSession).mockRejectedValueOnce(
    forbiddenError("This request origin is not allowed."),
  );

  await renderBillingPage(billingProps("owner"));
  await act(async () => {
    await clickButton("Manage Subscription");
  });
  await flush();

  expect(container.textContent).toContain("This request origin is not allowed.");
  expect(buttonLabels()).toContain("Manage Subscription");
});

it("keeps the latest disabled billing state when overlapping refreshes resolve out of order", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: null });

  const lateRefresh = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();

  vi.mocked(getEntitlements)
    .mockResolvedValueOnce({
      status: "active",
      limits: { members: 4 },
      banner: null,
      billing: { enabled: true },
    })
    .mockImplementationOnce(() => lateRefresh.promise)
    .mockResolvedValueOnce({
      status: "active",
      limits: { members: 4 },
      banner: null,
      billing: { enabled: false },
    });

  await renderBillingPage(billingProps("owner"));

  expect(buttonByText("Refresh")).toBeTruthy();

  act(() => {
    buttonByText("Refresh")?.click();
    buttonByText("Refresh")?.click();
  });
  await flush();
  expect(container.textContent).toContain("Page not found");

  lateRefresh.resolve({
    status: "active",
    limits: { members: 4 },
    banner: null,
    billing: { enabled: true },
  });
  await flush();

  expect(container.textContent).toContain("Page not found");
});

it("ignores a late preview rejection after the dialog is closed", async () => {
  mockEnabledBilling({
    subscription: activeProviderSubscription,
    canManage: true,
  });

  const preview = deferred<{
    amountDueNow: number;
    currency: string;
    nextBilledAt: string;
  }>();
  vi.mocked(previewPlanChange).mockImplementationOnce(() => preview.promise);

  await renderBillingPage(billingProps("owner"));

  act(() => {
    planButtonByText("Change to this plan", "Amber Guild")?.click();
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  act(() => {
    buttonByText("Cancel")?.click();
  });
  await flush();
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  act(() => {
    preview.reject(forbiddenError("Late forbidden response"));
  });
  await flush();

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const labels = buttonLabels();
  expect(labels).toContain("Manage Subscription");
  expect(labels).toContain("Change plan or seats");
  expect(labels).toContain("Change to this plan");
  expect(container.textContent).not.toContain("Late forbidden response");
  expect(document.body.textContent).not.toContain("Late forbidden response");
});

it("does not show renewal wording or null for a canceled subscription without a period end", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "canceled",
      extraSeats: 0,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      source: "provider",
    },
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).not.toContain("Renews on");
  expect(container.textContent).not.toContain("null");
});

it("does not show ended or renewal wording for a canceled subscription with a period end", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "canceled",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      source: "provider",
    },
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).not.toContain("Ended on");
  expect(container.textContent).not.toContain("Renews on");
});

it("shows portal-only management for past-due subscriptions scheduled to cancel", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "past_due",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: true,
      source: "provider",
    },
  });

  await renderBillingPage(billingProps("owner"));

  expect(buttonByText("Manage Subscription")).toBeTruthy();
  expect(container.textContent.toLowerCase()).toContain("portal");

  const labels = buttonLabels();
  expect(labels).not.toContain("Change plan or seats");
  expect(labels).not.toContain("Change to this plan");
  expect(labels).not.toContain("Adjust seats");
});

it("shows pause-specific guidance for paused subscriptions", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "paused",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      source: "provider",
    },
    canManage: true,
  });

  await renderBillingPage(billingProps("owner"));

  expect(buttonByText("Manage Subscription")).toBeTruthy();
  expect(container.textContent).toContain(
    "Contact support to resume this subscription. Use Manage Subscription for other billing tasks.",
  );

  const labels = buttonLabels();
  expect(labels).not.toContain("Change plan or seats");
  expect(labels).not.toContain("Change to this plan");
  expect(labels).not.toContain("Adjust seats");
});

it("fails closed when refreshing the subscription fails", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({
    subscription: {
      ...activeProviderSubscription,
      status: "trialing",
    },
    canManage: true,
  });

  await renderBillingPage(billingProps("owner"));
  planButtonByText("Change to this plan", "Amber Guild")?.click();
  await flush();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  vi.mocked(getBillingSubscription).mockRejectedValueOnce(new Error("network"));

  await clickButton("Refresh");

  expect(container.textContent).toContain("Action failed. Try again.");
  expect(buttonByText("Retry")).toBeTruthy();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const labels = buttonLabels();
  expect(labels).not.toContain("Manage Subscription");
  expect(labels).not.toContain("Change plan or seats");
  expect(labels).not.toContain("Change to this plan");
  expect(labels).not.toContain("Adjust seats");

  const entitlementsCallsBeforeRetry = getEntitlements.mock.calls.length;
  const subscriptionCallsBeforeRetry = getBillingSubscription.mock.calls.length;
  const plansCallsBeforeRetry = listOfferedPlans.mock.calls.length;

  await clickButton("Retry");

  expect(getEntitlements.mock.calls.length).toBe(
    entitlementsCallsBeforeRetry + 1,
  );
  expect(getBillingSubscription.mock.calls.length).toBe(
    subscriptionCallsBeforeRetry + 2,
  );
  expect(listOfferedPlans.mock.calls.length).toBe(
    plansCallsBeforeRetry + 1,
  );
  expect(container.textContent).toContain("Checkout completed");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(buttonByText("Manage Subscription")).toBeTruthy();
  expect(buttonByText("Change plan or seats")).toBeTruthy();
  expect(buttonByText("Change to this plan")).toBeTruthy();
});

it("hides the checkout completed banner while entitlements are pending, then shows it when enabled", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: null });

  const entitlements = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements).mockImplementationOnce(() => entitlements.promise);

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).not.toContain("Checkout completed");
  expect(buttonLabels()).not.toContain("Refresh");

  entitlements.resolve({
    status: "active",
    limits: { members: 4 },
    banner: null,
    billing: { enabled: true },
  });
  await flush();

  expect(container.textContent).toContain("Checkout completed");
  expect(buttonLabels()).toContain("Refresh");
});

it("keeps the checkout completed banner hidden and shows Page not found when pending entitlements resolve disabled", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({ billingEnabled: false });

  const entitlements = deferred<{
    status: string;
    limits: { members: number | null };
    banner: { text: string } | null;
    billing: { enabled: boolean };
  }>();
  vi.mocked(getEntitlements).mockImplementationOnce(() => entitlements.promise);

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).not.toContain("Checkout completed");
  expect(buttonLabels()).not.toContain("Refresh");

  entitlements.resolve({
    status: "active",
    limits: { members: null },
    banner: null,
    billing: { enabled: false },
  });
  await flush();

  expect(container.textContent).not.toContain("Checkout completed");
  expect(container.textContent).toContain("Page not found");
});

it("does not show renewal wording for a paused subscription", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "paused",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      source: "provider",
    },
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).not.toContain("Renews on");
  expect(container.textContent).not.toContain("Ends on");
});

it("restores focus to the dialog opener when the change dialog closes", async () => {
  mockEnabledBilling({
    subscription: activeProviderSubscription,
    canManage: true,
  });

  await renderBillingPage(billingProps("owner"));

  const opener = buttonByText("Change plan or seats");
  expect(opener).toBeTruthy();

  opener?.click();
  await flush();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  await clickButton("Cancel");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

function hasButton(label: string) {
  return buttonLabels().includes(label);
}

it("lets an owner cancel an open checkout and then reloads", async () => {
  mockEnabledBilling({ subscription: null });
  vi.mocked(getBillingSubscription)
    .mockResolvedValueOnce({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId,
    })
    .mockResolvedValue({ subscription: null, canManage: true });
  cancelCheckoutSession.mockResolvedValue(undefined);
  await renderBillingPage(billingProps("owner"));
  expect(container.textContent).toContain("A checkout is still open.");

  await act(async () => {
    await clickButton("Cancel checkout");
  });
  await flush();

  expect(cancelCheckoutSession).toHaveBeenCalledTimes(1);
  expect(cancelCheckoutSession).toHaveBeenCalledWith(openCheckoutTransactionId);
  expect(getBillingSubscription).toHaveBeenCalledTimes(2);
  expect(hasButton("Cancel checkout")).toBe(false);
  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toBe("No checkout is open now.");
  expect(document.activeElement).toBe(status);
});

it("reloads and shows the reason when the checkout was already paid", async () => {
  mockEnabledBilling({ subscription: null });
  vi.mocked(getBillingSubscription)
    .mockResolvedValueOnce({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId,
    })
    .mockResolvedValue({ subscription: activeProviderSubscription, canManage: true });
  cancelCheckoutSession.mockRejectedValue(
    new FactroveApiError("The organization already has an active subscription.", {
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    }),
  );
  await renderBillingPage(billingProps("owner"));

  await act(async () => {
    await clickButton("Cancel checkout");
  });
  await flush();

  expect(cancelCheckoutSession).toHaveBeenCalledWith(openCheckoutTransactionId);
  expect(container.textContent).toContain("The organization already has an active subscription.");
  expect(hasButton("Cancel checkout")).toBe(false);
  expect(hasButton("Manage Subscription")).toBe(true);
});

it("reloads without canceling when the displayed checkout has no transaction id", async () => {
  mockEnabledBilling({ subscription: null });
  vi.mocked(getBillingSubscription)
    .mockResolvedValueOnce({
      subscription: null,
      canManage: true,
      openCheckout: true,
    })
    .mockResolvedValue({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId,
    });
  await renderBillingPage(billingProps("owner"));
  expect(container.textContent).toContain("A checkout is still open.");

  await act(async () => {
    await clickButton("Cancel checkout");
  });
  await flush();

  expect(cancelCheckoutSession).not.toHaveBeenCalled();
  expect(getBillingSubscription).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("A checkout is still open.");
});

it("offers no checkout cancellation without an open checkout, or to members", async () => {
  mockEnabledBilling({ subscription: null });
  await renderBillingPage(billingProps("owner"));
  expect(hasButton("Cancel checkout")).toBe(false);

  act(() => {
    root.unmount();
  });
  root = createRoot(container);
  mockEnabledBilling({ subscription: null, callerRole: "member" });
  await renderBillingPage(billingProps("member"));
  expect(hasButton("Cancel checkout")).toBe(false);
});

it("does not offer to cancel right after a completed checkout", async () => {
  setCheckoutCompleted();
  mockEnabledBilling({ subscription: null });
  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription: null,
    canManage: true,
    openCheckout: true,
    openCheckoutTransactionId,
  });
  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Checkout completed.");
  expect(container.textContent).not.toContain("A checkout is still open.");
  expect(hasButton("Cancel checkout")).toBe(false);
});

it("shows the owner-only notice when the server refuses billing data", async () => {
  mockEnabledBilling({ callerRole: "member" });
  vi.mocked(getBillingSubscription).mockRejectedValue(
    forbiddenError("Only an owner can manage billing."),
  );

  await renderBillingPage(billingProps("member"));

  expect(container.textContent).toContain(
    "Only an organization owner can view billing.",
  );
  expect(container.textContent).not.toContain("Plans");
  expect(buttonLabels()).not.toContain("Retry");
});
