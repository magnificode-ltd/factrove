/** @vitest-environment happy-dom */
import { describe, expect, it } from "vitest";
import {
  checkoutPollDue,
  checkoutReturnConfirmed,
  focusAfterCheckoutNoticeDismissal,
  trialCheckoutDaysRemaining,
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

  it("requires a confirmed return transaction before clearing the notice", () => {
    expect(checkoutReturnConfirmed({
      hasConfirmedReturnTransaction: false,
      hasOpenCheckout: false,
      isActiveProviderSubscription: true,
    })).toBe(false);
  });

  it("does not treat unrelated subscription activity as confirmation", () => {
    expect(checkoutReturnConfirmed({
      hasConfirmedReturnTransaction: false,
      hasOpenCheckout: false,
      isActiveProviderSubscription: true,
    })).toBe(false);
  });

  it("does not treat a stale already-active recovery row as checkout confirmation", () => {
    expect(checkoutReturnConfirmed({
      hasConfirmedReturnTransaction: false,
      hasOpenCheckout: true,
      isActiveProviderSubscription: true,
    })).toBe(false);
  });

  it("confirms an active recovery subscription after its transaction is confirmed", () => {
    expect(checkoutReturnConfirmed({
      hasConfirmedReturnTransaction: true,
      hasOpenCheckout: false,
      isActiveProviderSubscription: true,
    })).toBe(true);
  });

  it("does not confirm a transaction for an inactive provider subscription", () => {
    expect(checkoutReturnConfirmed({
      hasConfirmedReturnTransaction: true,
      hasOpenCheckout: false,
      isActiveProviderSubscription: false,
    })).toBe(false);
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
});
