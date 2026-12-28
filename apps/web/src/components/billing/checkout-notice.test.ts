/** @vitest-environment happy-dom */
import { describe, expect, it } from "vitest";
import {
  checkoutPollDue,
  checkoutReturnConfirmed,
  focusAfterCheckoutNoticeDismissal,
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
