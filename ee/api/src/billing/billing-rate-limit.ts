import { ApiErrorException } from "@factrove/api/dist/services/api-error.js";
import { RateWindow } from "@factrove/api/dist/sharing/rate-window.js";

// Per-organization limits on the billing routes that call the provider. Like the
// invitation limits, these counters live in one API process: another process,
// and a restart, has its own.

const MAX_KEYS = 10_000;
const MINUTE_MS = 60_000;

export const BILLING_RATE_LIMITS = {
  checkout: { max: 20, windowMs: 10 * MINUTE_MS },
  cancel: { max: 20, windowMs: 10 * MINUTE_MS },
  portal: { max: 20, windowMs: 10 * MINUTE_MS },
  preview: { max: 60, windowMs: MINUTE_MS },
  change: { max: 10, windowMs: MINUTE_MS },
  payTransaction: { max: 60, windowMs: MINUTE_MS },
} as const;

// Provider operations one organization may have running at once. More are refused, not queued.
export const BILLING_MAX_IN_FLIGHT = 3;

const RATE_MESSAGE = "Too many billing requests. Try again later.";

export type BillingAction = keyof typeof BILLING_RATE_LIMITS;

export class BillingRateLimiter {
  private readonly windows = new Map<BillingAction, RateWindow>();
  private readonly inFlight = new Map<string, number>();

  charge(organizationId: string, action: BillingAction, at = Date.now()): void {
    let window = this.windows.get(action);
    if (window === undefined) {
      const { max, windowMs } = BILLING_RATE_LIMITS[action];
      window = new RateWindow(max, windowMs, MAX_KEYS, at);
      this.windows.set(action, window);
    }
    if (!window.take(organizationId, at)) {
      throw new ApiErrorException(429, "RATE_LIMITED", RATE_MESSAGE, window.retryAfterSeconds(organizationId, at));
    }
  }

  // Charges the action and holds one of the organization's in-flight slots while the work runs.
  async run<T>(organizationId: string, action: BillingAction, work: () => Promise<T>): Promise<T> {
    const running = this.inFlight.get(organizationId) ?? 0;
    if (running >= BILLING_MAX_IN_FLIGHT) {
      throw new ApiErrorException(429, "RATE_LIMITED", RATE_MESSAGE, 1);
    }
    this.charge(organizationId, action);
    this.inFlight.set(organizationId, running + 1);
    try {
      return await work();
    } finally {
      const left = (this.inFlight.get(organizationId) ?? 1) - 1;
      if (left <= 0) {
        this.inFlight.delete(organizationId);
      } else {
        this.inFlight.set(organizationId, left);
      }
    }
  }
}
