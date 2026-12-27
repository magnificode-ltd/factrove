/** @vitest-environment happy-dom */
import { describe, expect, it } from "vitest";
import { checkoutPollDue, checkoutReturnConfirmed, focusAfterCheckoutNoticeDismissal } from "./checkout-notice";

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

  it("confirms a delayed first purchase after the subscription appears", () => {
    expect(checkoutReturnConfirmed({
      baseline: null,
      current: '{"status":"active"}',
      isActiveProviderSubscription: true,
      hasOpenCheckout: false,
    })).toBe(true);
  });

  it("does not treat a stale already-active recovery row as checkout confirmation", () => {
    expect(checkoutReturnConfirmed({
      baseline: '{"status":"active","extraSeats":1}',
      current: '{"status":"active","extraSeats":1}',
      isActiveProviderSubscription: true,
      hasOpenCheckout: true,
    })).toBe(false);
  });

  it("does not clear a stale active row before a returning transaction is confirmed", () => {
    expect(checkoutReturnConfirmed({
      baseline: undefined,
      current: '{"status":"active"}',
      isActiveProviderSubscription: true,
      hasOpenCheckout: false,
    })).toBe(false);
  });

  it("confirms an active recovery subscription after its transaction is confirmed", () => {
    expect(checkoutReturnConfirmed({
      baseline: '{"status":"active"}',
      current: '{"status":"active"}',
      isActiveProviderSubscription: true,
      hasOpenCheckout: false,
      hasConfirmedReturnTransaction: true,
    })).toBe(true);
  });
});
