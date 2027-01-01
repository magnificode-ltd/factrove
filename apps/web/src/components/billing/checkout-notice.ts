export function focusAfterCheckoutNoticeDismissal(target: HTMLElement | null): void {
  target?.focus();
}

export function checkoutReturnConfirmed(input: {
  hasReturnTransaction: boolean;
  hasOpenCheckout: boolean;
  isActiveProviderSubscription: boolean;
}): boolean {
  return input.isActiveProviderSubscription &&
    !input.hasOpenCheckout &&
    input.hasReturnTransaction;
}

export function billingPageBannerText(
  text: string | null | undefined,
): string | null {
  if (text == null) {
    return null;
  }
  const trimmed = text.replace(/\s*Choose a plan in Billing\.?\s*$/i, "").trim();
  return trimmed.length > 0 ? trimmed : null;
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

const TRIAL_CHECKOUT_DAY_MS = 86_400_000;

export function trialCheckoutDaysRemaining(
  bannerText: string | null | undefined,
): number | null {
  const match = bannerText?.match(/ends in (\d+) days?\b/i);
  if (!match) {
    return null;
  }

  const days = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(days) && days >= 0 ? days : null;
}

export type TrialCheckoutState = {
  expired: boolean;
  daysRemaining: number | null;
};

export function trialCheckoutState(input: {
  bannerText?: string | null;
  loadedAt: number;
  now: number;
}): TrialCheckoutState {
  const bannerDays = trialCheckoutDaysRemaining(input.bannerText);
  if (bannerDays === 0) {
    return { expired: false, daysRemaining: 0 };
  }
  if (bannerDays === null) {
    return { expired: false, daysRemaining: null };
  }

  // The banner was generated from the trial state when the entitlements
  // request was sent and rounds the remaining trial days up, so the trial ends
  // somewhere in ((bannerDays - 1) days, bannerDays days] after that request.
  // Subtracting every started day elapsed since the request keeps the displayed
  // count no higher than the trial can actually have left.
  const elapsedDays = Math.ceil(
    Math.max(0, input.now - input.loadedAt) / TRIAL_CHECKOUT_DAY_MS,
  );
  const daysRemaining = bannerDays - elapsedDays;
  if (daysRemaining <= 0) {
    return { expired: true, daysRemaining: null };
  }
  return {
    expired: false,
    daysRemaining,
  };
}

function formatSeatCount(count: number): string {
  return `${count} ${count === 1 ? "seat" : "seats"}`;
}

export function trialCheckoutNoticeDescription(input: {
  trialDaysRemaining: number | null;
  trialSeats: number | null | undefined;
  selectedPlanSeats: number;
}): string {
  const sentences: string[] = [];

  if (input.trialDaysRemaining === null) {
    sentences.push("Paying now ends your free trial immediately.");
  } else {
    const days = `${input.trialDaysRemaining} ${
      input.trialDaysRemaining === 1 ? "day" : "days"
    }`;
    sentences.push(
      `Paying now ends your free trial immediately, with ${days} remaining.`,
    );
  }

  if (
    input.trialSeats != null &&
    input.selectedPlanSeats < input.trialSeats
  ) {
    sentences.push(
      `Included seats will drop from ${formatSeatCount(input.trialSeats)} to ${formatSeatCount(input.selectedPlanSeats)}.`,
    );
  }

  sentences.push("Tax is calculated at checkout based on your location.");

  return sentences.join(" ");
}
