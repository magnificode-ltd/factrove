/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BillingSubscription } from "@factrove/contracts";

const getEntitlements = vi.fn();
const getBillingSubscription = vi.fn();
const listOfferedPlans = vi.fn();
const listOrganizationMembers = vi.fn();
const createCheckoutSession = vi.fn();
const createPortalSession = vi.fn();
const previewPlanChange = vi.fn();
const changeSubscription = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    getEntitlements,
    getBillingSubscription,
    listOfferedPlans,
    listOrganizationMembers,
    createCheckoutSession,
    createPortalSession,
    previewPlanChange,
    changeSubscription,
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

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  container.id = "root";
  document.body.appendChild(container);
  root = createRoot(container);
  assignSpy = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, assign: assignSpy },
  });
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  document.body.removeChild(container);
  Object.defineProperty(window, "location", {
    configurable: true,
    value: originalLocation,
  });
});

const offeredPlans = {
  plans: [
    {
      key: "cobalt_starter",
      interval: "month",
      includedSeats: 4,
      allowsExtraSeats: false,
      price: { amount: 1700, currency: "EUR" },
      extraSeatPrice: null,
    },
    {
      key: "cobalt_starter",
      interval: "year",
      includedSeats: 4,
      allowsExtraSeats: false,
      price: { amount: 17000, currency: "EUR" },
      extraSeatPrice: null,
    },
    {
      key: "amber_guild",
      interval: "month",
      includedSeats: 12,
      allowsExtraSeats: true,
      price: { amount: 6300, currency: "EUR" },
      extraSeatPrice: { amount: 900, currency: "EUR" },
    },
    {
      key: "amber_guild",
      interval: "year",
      includedSeats: 12,
      allowsExtraSeats: true,
      price: { amount: 63000, currency: "EUR" },
      extraSeatPrice: { amount: 9000, currency: "EUR" },
    },
  ],
};

const checkoutUrl = "https://checkout.example.com/pay?_ptxn=txn_01abc";
const portalUrl = "https://portal.example.com/session";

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
  subscription = {
    plan: "cobalt_starter",
    interval: "month",
    status: "active",
    extraSeats: 0,
    currentPeriodEnd: "2027-02-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    source: "provider",
  },
}: {
  status?: string;
  billingEnabled?: boolean;
  banner?: { text: string } | null;
  memberLimit?: number | null;
  callerRole?: "owner" | "member";
  subscription?: BillingSubscription | null;
} = {}) {
  vi.mocked(getEntitlements).mockResolvedValue({
    status,
    limits: { members: memberLimit },
    banner,
    billing: { enabled: billingEnabled },
  });

  vi.mocked(getBillingSubscription).mockResolvedValue({
    subscription,
  });

  vi.mocked(listOfferedPlans).mockResolvedValue(offeredPlans);

  vi.mocked(listOrganizationMembers).mockResolvedValue({
    caller: { id: "m1", role: callerRole },
    members: [],
    invitations: [],
    nextCursor: null,
  });

  vi.mocked(createCheckoutSession).mockResolvedValue({
    url: checkoutUrl,
  });

  vi.mocked(createPortalSession).mockResolvedValue({
    url: portalUrl,
  });

  vi.mocked(previewPlanChange).mockResolvedValue({
    amountDueNow: 1500,
    currency: "EUR",
    nextBilledAt: "2027-02-01T00:00:00.000Z",
  });

  vi.mocked(changeSubscription).mockResolvedValue({
    status: "pending",
  });
}

async function renderBillingPage(props: Record<string, unknown>) {
  root.render(<BillingPage {...props} />);
  await flush();
}

function buttonByText(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button).toBeTruthy();
  return button;
}

async function clickButton(label: string) {
  buttonByText(label)?.click();
  await flush();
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
  expect(getBillingSubscription).not.toHaveBeenCalled();
  expect(listOfferedPlans).not.toHaveBeenCalled();
  expect(listOrganizationMembers).not.toHaveBeenCalled();
});

it("renders trial billing with offered plans, interval toggle, and checkout flow", async () => {
  mockEnabledBilling({
    banner: { text: "Trial" },
    subscription: null,
  });

  await renderBillingPage(billingProps("owner"));

  expect(container.textContent).toContain("Trial");
  expect(container.textContent).toContain("Cobalt Starter");
  expect(container.textContent).toContain("€17.00");
  expect(container.textContent).toContain("Amber Guild");
  expect(container.textContent).toContain("€63.00");

  await clickButton("Yearly");

  expect(container.textContent).toContain("€170.00");
  expect(container.textContent).toContain("€630.00");

  await clickButton("Subscribe");

  expect(createCheckoutSession).toHaveBeenCalledTimes(1);
  expect(assignSpy).toHaveBeenCalledWith(checkoutUrl);
});

it("renders provider billing controls for an owner", async () => {
  mockEnabledBilling({
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "active",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      source: "provider",
    },
  });

  await renderBillingPage(billingProps("owner"));

  await clickButton("Manage billing");
  expect(createPortalSession).toHaveBeenCalledTimes(1);
  expect(assignSpy).toHaveBeenCalledWith(portalUrl);

  const amberGuildButton = [...container.querySelectorAll("button")].find(
    (button) =>
      button.textContent?.trim() === "Change to this plan" &&
      button.parentElement?.parentElement?.textContent?.includes("Amber Guild"),
  );
  expect(amberGuildButton).toBeTruthy();
  amberGuildButton?.click();
  await flush();

  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  expect(previewPlanChange).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("€15.00");

  await clickButton("Confirm change");
  expect(changeSubscription).toHaveBeenCalledTimes(1);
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

it("shows the owner-only message to members and hides billing controls", async () => {
  mockEnabledBilling({
    callerRole: "member",
    subscription: {
      plan: "cobalt_starter",
      interval: "month",
      status: "active",
      extraSeats: 0,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      source: "provider",
    },
  });

  await renderBillingPage(billingProps("member"));

  expect(container.textContent).toContain(
    "Only an organization owner can manage billing.",
  );
  const buttonLabels = [...container.querySelectorAll("button")].map((button) =>
    button.textContent?.trim(),
  );
  expect(buttonLabels).not.toContain("Subscribe");
  expect(buttonLabels).not.toContain("Manage billing");
  expect(buttonLabels).not.toContain("Change plan or seats");
});
