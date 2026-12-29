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

function parseTrialEndsAt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return null;
}

export type TrialCheckoutState = {
  expired: boolean;
  daysRemaining: number | null;
};

export function trialCheckoutState(input: {
  trialEndsAt?: unknown;
  bannerText?: string | null;
  loadedAt: number;
  now: number;
}): TrialCheckoutState {
  const endsAt = parseTrialEndsAt(input.trialEndsAt);
  if (endsAt !== null) {
    if (endsAt <= input.now) {
      return { expired: true, daysRemaining: null };
    }
    return {
      expired: false,
      daysRemaining: Math.max(
        1,
        Math.ceil((endsAt - input.now) / TRIAL_CHECKOUT_DAY_MS),
      ),
    };
  }

  const bannerDays = trialCheckoutDaysRemaining(input.bannerText);
  if (bannerDays === 0) {
    return { expired: false, daysRemaining: 0 };
  }
  if (bannerDays === null) {
    return { expired: false, daysRemaining: null };
  }

  const bannerEndsAt =
    input.loadedAt + bannerDays * TRIAL_CHECKOUT_DAY_MS;
  if (bannerEndsAt <= input.now) {
    return { expired: true, daysRemaining: null };
  }
  return {
    expired: false,
    daysRemaining: Math.max(
      1,
      Math.ceil((bannerEndsAt - input.now) / TRIAL_CHECKOUT_DAY_MS),
    ),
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
