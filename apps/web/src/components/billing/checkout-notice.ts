export function focusAfterCheckoutNoticeDismissal(target: HTMLElement | null): void {
  target?.focus();
}

export function checkoutReturnConfirmed(input: {
  hasConfirmedReturnTransaction: boolean;
  hasOpenCheckout: boolean;
  isActiveProviderSubscription: boolean;
}): boolean {
  return input.isActiveProviderSubscription &&
    !input.hasOpenCheckout &&
    input.hasConfirmedReturnTransaction;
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
