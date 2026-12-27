export function focusAfterCheckoutNoticeDismissal(target: HTMLElement | null): void {
  target?.focus();
}

export function checkoutReturnConfirmed(input: {
  baseline: string | null | undefined;
  current: string | null;
  isActiveProviderSubscription: boolean;
  hasOpenCheckout: boolean;
}): boolean {
  return input.isActiveProviderSubscription && !input.hasOpenCheckout && (
    input.baseline === undefined || input.baseline !== input.current
  );
}
