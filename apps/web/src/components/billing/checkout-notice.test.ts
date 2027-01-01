/** @vitest-environment happy-dom */
import { describe, expect, it } from "vitest";
import {
  billingPageBannerText,
  checkoutPollDue,
  checkoutReturnConfirmed,
  focusAfterCheckoutNoticeDismissal,
  trialCheckoutDaysRemaining,
  trialCheckoutState,
  trialCheckoutNoticeDescription,
} from "./checkout-notice";

describe("checkout notice dismissal", () => {
  it("keeps polling slowly after three minutes and polls immediately on focus", () => {
    const startedAt = 1_000;
    expect(checkoutPollDue({ startedAt, now: startedAt + 180_000, lastPollAt: startedAt + 180_000, timeoutMs: 180_000 })).toBe(false);
    expect(checkoutPollDue({ startedAt, now: startedAt + 210_000, lastPollAt: startedAt + 180_000, timeoutMs: 180_000 })).toBe(true);
    expect(checkoutPollDue({ startedAt, now: startedAt + 181_000, lastPollAt: startedAt + 180_000, timeoutMs: 180_000, force: true })).toBe(true);
  });

  it("moves focus to the plans heading after the dismiss button is removed", () => {
    const heading = document.createElement("h2");
    heading.tabIndex = -1;
    document.body.append(heading);
    const dismiss = document.createElement("button");
    document.body.append(dismiss);
    dismiss.focus();
    dismiss.remove();

    focusAfterCheckoutNoticeDismissal(heading);

    expect(document.activeElement).toBe(heading);
    heading.remove();
  });

  it("requires a transaction tied to the checkout return before clearing the notice", () => {
    expect(checkoutReturnConfirmed({
      hasReturnTransaction: false,
      hasOpenCheckout: false,
      isActiveProviderSubscription: true,
    })).toBe(false);
  });

  it("clears the notice as soon as the provider subscription is active", () => {
    expect(checkoutReturnConfirmed({
      hasReturnTransaction: true,
      hasOpenCheckout: false,
      isActiveProviderSubscription: true,
    })).toBe(true);
  });

  it("does not clear the notice while an open checkout remains", () => {
    expect(checkoutReturnConfirmed({
      hasReturnTransaction: true,
      hasOpenCheckout: true,
      isActiveProviderSubscription: true,
    })).toBe(false);
  });

  it("does not confirm a transaction for an inactive provider subscription", () => {
    expect(checkoutReturnConfirmed({
      hasReturnTransaction: true,
      hasOpenCheckout: false,
      isActiveProviderSubscription: false,
    })).toBe(false);
  });
});

describe("billing page banner", () => {
  it("drops the call to action that points to the current billing page", () => {
    expect(
      billingPageBannerText(
        "Your free trial ends in 14 days. Choose a plan in Billing.",
      ),
    ).toBe("Your free trial ends in 14 days.");
    expect(
      billingPageBannerText(
        "Your free Team access ends in 30 days. Choose a plan in Billing.",
      ),
    ).toBe("Your free Team access ends in 30 days.");
  });

  it("keeps other banner text unchanged", () => {
    expect(billingPageBannerText("Access suspended")).toBe("Access suspended");
    expect(billingPageBannerText(null)).toBeNull();
    expect(billingPageBannerText("")).toBeNull();
  });
});

describe("trial checkout notice", () => {
  it("reads the remaining trial days from the trial banner", () => {
    expect(
      trialCheckoutDaysRemaining(
        "Your free trial ends in 14 days. Choose a plan in Billing.",
      ),
    ).toBe(14);
    expect(trialCheckoutDaysRemaining("Your free trial ends in 1 day.")).toBe(1);
    expect(trialCheckoutDaysRemaining("Your free trial ends in 0 days.")).toBe(0);
    expect(trialCheckoutDaysRemaining("Trial")).toBeNull();
  });

  it("explains the immediate trial end, seat drop, and checkout tax", () => {
    expect(
      trialCheckoutNoticeDescription({
        trialDaysRemaining: 14,
        trialSeats: 10,
        selectedPlanSeats: 1,
      }),
    ).toBe(
      "Paying now ends your free trial immediately, with 14 days remaining. Included seats will drop from 10 seats to 1 seat. Tax is calculated at checkout based on your location.",
    );
  });

  it("uses singular day wording for a one-day trial", () => {
    expect(
      trialCheckoutNoticeDescription({
        trialDaysRemaining: 1,
        trialSeats: 10,
        selectedPlanSeats: 1,
      }),
    ).toBe(
      "Paying now ends your free trial immediately, with 1 day remaining. Included seats will drop from 10 seats to 1 seat. Tax is calculated at checkout based on your location.",
    );
  });

  it("handles zero remaining trial days", () => {
    expect(
      trialCheckoutNoticeDescription({
        trialDaysRemaining: 0,
        trialSeats: 10,
        selectedPlanSeats: 1,
      }),
    ).toBe(
      "Paying now ends your free trial immediately, with 0 days remaining. Included seats will drop from 10 seats to 1 seat. Tax is calculated at checkout based on your location.",
    );
  });

  it("omits the seat change when the selected plan has at least as many included seats", () => {
    expect(
      trialCheckoutNoticeDescription({
        trialDaysRemaining: 14,
        trialSeats: 10,
        selectedPlanSeats: 10,
      }),
    ).toBe(
      "Paying now ends your free trial immediately, with 14 days remaining. Tax is calculated at checkout based on your location.",
    );
  });

  it("omits the seat change when the trial seat count is unavailable", () => {
    expect(
      trialCheckoutNoticeDescription({
        trialDaysRemaining: 14,
        trialSeats: null,
        selectedPlanSeats: 1,
      }),
    ).toBe(
      "Paying now ends your free trial immediately, with 14 days remaining. Tax is calculated at checkout based on your location.",
    );
  });

  it("skips the notice when the rounded trial banner is past at click time", () => {
    const loadedAt = Date.parse("2026-12-29T00:00:00.000Z");
    expect(
      trialCheckoutState({
        bannerText: "Your free trial ends in 1 day. Choose a plan in Billing.",
        loadedAt,
        now: loadedAt + 10 * 60_000,
      }),
    ).toEqual({ expired: true, daysRemaining: null });
  });

  it("keeps the rounded banner day count when clicked at load time", () => {
    const loadedAt = Date.parse("2026-12-29T00:00:00.000Z");
    expect(
      trialCheckoutState({
        bannerText: "Your free trial ends in 1 day. Choose a plan in Billing.",
        loadedAt,
        now: loadedAt,
      }),
    ).toEqual({ expired: false, daysRemaining: 1 });
  });

  it("never overstates a rounded-up banner at click time", () => {
    const loadedAt = Date.parse("2026-12-29T00:00:00.000Z");
    expect(
      trialCheckoutState({
        bannerText: "Your free trial ends in 2 days. Choose a plan in Billing.",
        loadedAt,
        now: loadedAt + 60 * 60_000,
      }),
    ).toEqual({ expired: false, daysRemaining: 1 });
  });

  it("uses singular day wording when an active trial has one day left at click time", () => {
    expect(
      trialCheckoutNoticeDescription({
        trialDaysRemaining: trialCheckoutState({
          bannerText: "Your free trial ends in 2 days. Choose a plan in Billing.",
          loadedAt: Date.parse("2026-12-29T00:00:00.000Z"),
          now: Date.parse("2026-12-29T01:00:00.000Z"),
        }).daysRemaining,
        trialSeats: 10,
        selectedPlanSeats: 1,
      }),
    ).toContain("with 1 day remaining.");
  });

  it("computes trial days from the loaded banner at click time", () => {
    const loadedAt = Date.parse("2026-12-29T00:00:00.000Z");
    expect(
      trialCheckoutState({
        bannerText: "Your free trial ends in 14 days. Choose a plan in Billing.",
        loadedAt,
        now: loadedAt + 3 * 86_400_000,
      }),
    ).toEqual({ expired: false, daysRemaining: 11 });
    expect(
      trialCheckoutState({
        bannerText: "Your free trial ends in 14 days. Choose a plan in Billing.",
        loadedAt,
        now: loadedAt + 15 * 86_400_000,
      }),
    ).toEqual({ expired: true, daysRemaining: null });
  });
});
