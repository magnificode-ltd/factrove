export function focusAfterCheckoutNoticeDismissal(target: HTMLElement | null): void {
  target?.focus();
}

export function checkoutReturnConfirmed(input: {
  baseline: string | null | undefined;
  current: string | null;
  isActiveProviderSubscription: boolean;
  hasOpenCheckout: boolean;
  hasConfirmedReturnTransaction?: boolean;
}): boolean {
  return input.isActiveProviderSubscription && !input.hasOpenCheckout && (
    input.hasConfirmedReturnTransaction === true ||
    (input.baseline !== undefined && input.baseline !== input.current)
  );
}

export function checkoutPollDue(input: {
  startedAt: number | null;
  now: number;
  lastPollAt: number | null;
  timeoutMs: number;
  force?: boolean;
}): boolean {
  if (input.force || input.startedAt === null || input.now - input.startedAt < input.timeoutMs) return true;
  return input.lastPollAt === null || input.now - input.lastPollAt >= 30_000;
}
