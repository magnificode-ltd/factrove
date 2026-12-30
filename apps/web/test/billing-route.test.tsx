/**
 * @vitest-environment happy-dom
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const notFound = vi.hoisted(() => vi.fn(() => {
  throw new Error("NOT_FOUND");
}));
const api = vi.hoisted(() => ({
  listOrganizationMembers: vi.fn(),
}));
const billingApi = vi.hoisted(() => ({
  getContext: vi.fn(),
  getEntitlements: vi.fn(),
  getBillingSubscription: vi.fn(),
  listOfferedPlans: vi.fn(),
}));

vi.mock("next/navigation", () => ({ notFound }));
vi.mock("@/api/server-client", () => ({
  createRequestClient: async () => api,
}));
vi.mock("@/api/client", () => ({
  createWebClient: () => billingApi,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import BillingPage from "../src/app/(browse)/billing/page";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("billing route", () => {
  it("returns not-found for a member", async () => {
    api.listOrganizationMembers.mockResolvedValueOnce({
      caller: { id: "member-1", role: "member" },
    });

    await expect(BillingPage()).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledOnce();
  });

  it("renders the billing page for an owner", async () => {
    api.listOrganizationMembers.mockResolvedValueOnce({
      caller: { id: "member-1", role: "owner" },
    });

    const html = renderToStaticMarkup(await BillingPage());
    expect(notFound).not.toHaveBeenCalled();
    expect(html).toContain("Back to library");
  });

  it("returns not-found without billing calls when member lookup is suspended-gated", async () => {
    api.listOrganizationMembers.mockRejectedValueOnce(
      new FactroveApiError("Access to this organization is suspended.", {
        status: 403,
        code: "ACCESS_SUSPENDED",
      }),
    );

    await expect(BillingPage()).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledOnce();
    expect(billingApi.getBillingSubscription).not.toHaveBeenCalled();
    expect(billingApi.listOfferedPlans).not.toHaveBeenCalled();
  });

  it("returns not-found without billing calls when member lookup fails with 503", async () => {
    api.listOrganizationMembers.mockRejectedValueOnce(
      new FactroveApiError("Organization access could not be checked. Try again.", {
        status: 503,
        code: "ACCESS_CHECK_UNAVAILABLE",
      }),
    );

    await expect(BillingPage()).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledOnce();
    expect(billingApi.getBillingSubscription).not.toHaveBeenCalled();
    expect(billingApi.listOfferedPlans).not.toHaveBeenCalled();
  });
});
