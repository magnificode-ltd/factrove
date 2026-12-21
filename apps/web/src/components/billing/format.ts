import type { BillingInterval, BillingSubscriptionStatus } from "@factrove/contracts";

export function formatPlanName(key: string): string {
  const words = key.split(/[_-]+/).filter((word) => word.length > 0);

  if (words.length === 0) {
    return key;
  }

  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function formatMoney(amountMinor: number, currency: string): string {
  try {
    const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const fractionDigits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    const divisor = 10 ** fractionDigits;
    return formatter.format(amountMinor / divisor);
  } catch {
    return `${(amountMinor / 100).toFixed(2)} ${currency}`;
  }
}

export function formatIntervalAdjective(interval: BillingInterval): string {
  if (interval === "month") {
    return "Monthly";
  }

  if (interval === "year") {
    return "Yearly";
  }

  return interval;
}

export function formatDateUtc(iso: string | null): string | null {
  if (!iso) {
    return null;
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const formatter = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

  return `${formatter.format(date)} UTC`;
}

export function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function formatSubscriptionStatus(
  status: BillingSubscriptionStatus,
): string {
  if (status === "trialing") {
    return "Trialing";
  }
  if (status === "active") {
    return "Active";
  }
  if (status === "past_due") {
    return "Past due";
  }
  if (status === "paused") {
    return "Paused";
  }
  if (status === "canceled") {
    return "Canceled";
  }

  return status;
}
