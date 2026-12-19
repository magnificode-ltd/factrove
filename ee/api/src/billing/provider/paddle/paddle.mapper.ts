// Pure mapping between Paddle Billing payloads and Factrove's billing model. No HTTP and no
// Nest: the adapter calls these after fetching. Payload shapes follow Paddle's documented
// schemas (see .ref/paddle/prices.md, .ref/paddle/webhook-events-subscriptions.md and the
// billing design doc). Unknown payload fields are stripped by zod, so extra Paddle fields
// never break mapping. Nothing here logs or echoes payload contents.
import { z } from "zod";
import { isPlanKey, plans, type PlanKey } from "../../plans.js";
import type { Interval, SubscriptionSnapshot } from "../billing-provider.js";

const billingCycleSchema = z.object({
  interval: z.enum(["day", "week", "month", "year"]),
  frequency: z.number().int(),
});

export const priceSchema = z.object({
  id: z.string(),
  status: z.string(),
  billing_cycle: billingCycleSchema.nullable(),
  unit_price: z.object({
    amount: z.string().regex(/^\d+$/),
    currency_code: z.string(),
  }),
  custom_data: z.record(z.string(), z.unknown()).nullable(),
});
export type PaddlePrice = z.infer<typeof priceSchema>;

// Subscription item prices are slimmer than catalog prices: webhook payloads carry the id,
// unit price and custom_data (see the design doc's sample subscription.updated).
const itemPriceSchema = z.object({
  id: z.string(),
  unit_price: z.object({
    amount: z.string().regex(/^\d+$/),
    currency_code: z.string(),
  }),
  custom_data: z.record(z.string(), z.unknown()).nullable(),
});

export const subscriptionSchema = z.object({
  id: z.string(),
  status: z.enum(["active", "canceled", "past_due", "paused", "trialing"]),
  customer_id: z.string(),
  billing_cycle: billingCycleSchema,
  current_billing_period: z
    .object({ starts_at: z.string(), ends_at: z.string() })
    .nullable(),
  scheduled_change: z.object({ action: z.string(), effective_at: z.string() }).nullable(),
  custom_data: z.record(z.string(), z.unknown()).nullable(),
  updated_at: z.string().nullable().optional().catch(null),
  paused_at: z.string().nullable().optional().catch(null),
  items: z.array(
    z.object({
      quantity: z.number().int().min(0),
      price: itemPriceSchema,
    }),
  ),
});
export type PaddleSubscription = z.infer<typeof subscriptionSchema>;

const eventSchema = z.object({
  event_id: z.string(),
  event_type: z.string(),
  occurred_at: z.iso.datetime(),
  data: z.unknown(),
});

export type PaddleEvent = {
  event_id: string;
  event_type: string;
  occurred_at: Date;
  data: unknown;
};

// Null for anything that is not a well-formed event envelope. The caller decides what to do
// with the envelope; this function never throws and never inspects the signature.
export function parseEvent(json: unknown): PaddleEvent | null {
  const parsed = eventSchema.safeParse(json);
  if (!parsed.success) {
    return null;
  }
  return {
    event_id: parsed.data.event_id,
    event_type: parsed.data.event_type,
    occurred_at: new Date(parsed.data.occurred_at),
    data: parsed.data.data,
  };
}

// The catalog is built at startup from the provider's price list; prices never live in code.
export type PriceCatalog = {
  base: Map<string, PaddlePrice>; // "<plan>:<interval>"
  seat: Map<string, PaddlePrice>; // "<plan>:<interval>"
  byId: Map<string, { plan: PlanKey; item: "base" | "seat"; interval: Interval }>;
};

// Thrown when the provider catalog does not match what we offer. The message lists
// "<plan>:<interval>:<item>" keys only: no price ids, no payload contents.
export class CatalogMismatch extends Error {
  constructor(problems: readonly string[]) {
    super("Billing catalog mismatch: " + problems.join(", "));
    this.name = "CatalogMismatch";
  }
}

function catalogKey(plan: PlanKey, interval: Interval, item: "base" | "seat"): string {
  return `${plan}:${interval}:${item}`;
}

// Only active, recurring (frequency 1, month or year) prices with custom_data { plan, item }
// join the catalog. Anything else (archived, one-time, unmapped) is ignored. Throws
// CatalogMismatch when an offered plan lacks a required price, two prices claim the same
// plan:interval:item, or one plan+interval mixes currencies.
export function buildPriceCatalog(prices: unknown[], offered: readonly PlanKey[]): PriceCatalog {
  const base = new Map<string, PaddlePrice>();
  const seat = new Map<string, PaddlePrice>();
  const byId = new Map<string, { plan: PlanKey; item: "base" | "seat"; interval: Interval }>();
  const currencyByPlanInterval = new Map<string, string>();
  const claimed = new Set<string>();
  const problems: string[] = [];

  for (const raw of prices) {
    const parsed = priceSchema.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const price = parsed.data;
    if (price.status !== "active") {
      continue;
    }
    const cycle = price.billing_cycle;
    if (cycle === null || cycle.frequency !== 1) {
      continue;
    }
    if (cycle.interval !== "month" && cycle.interval !== "year") {
      continue;
    }
    const custom = price.custom_data;
    if (custom === null) {
      continue;
    }
    const plan = custom.plan;
    const item = custom.item;
    if (typeof plan !== "string" || !isPlanKey(plan)) {
      continue;
    }
    if (item !== "base" && item !== "seat") {
      continue;
    }
    const interval: Interval = cycle.interval;
    const fullKey = catalogKey(plan, interval, item);
    if (claimed.has(fullKey)) {
      problems.push(`ambiguous ${fullKey}`);
      continue;
    }
    claimed.add(fullKey);
    const planIntervalKey = `${plan}:${interval}`;
    const currency = price.unit_price.currency_code;
    const knownCurrency = currencyByPlanInterval.get(planIntervalKey);
    if (knownCurrency !== undefined && knownCurrency !== currency) {
      problems.push(`mixed currency ${planIntervalKey}`);
    }
    currencyByPlanInterval.set(planIntervalKey, currency);
    if (item === "base") {
      base.set(planIntervalKey, price);
    } else {
      seat.set(planIntervalKey, price);
    }
    byId.set(price.id, { plan, item, interval });
  }

  for (const plan of offered) {
    for (const interval of ["month", "year"] as const) {
      if (!base.has(`${plan}:${interval}`)) {
        problems.push(`missing ${catalogKey(plan, interval, "base")}`);
      }
      if (plans[plan].extraSeats && !seat.has(`${plan}:${interval}`)) {
        problems.push(`missing ${catalogKey(plan, interval, "seat")}`);
      }
    }
  }

  if (problems.length > 0) {
    throw new CatalogMismatch(problems);
  }
  return { base, seat, byId };
}

export type SnapshotResult =
  | { ok: true; snapshot: SubscriptionSnapshot }
  | { ok: false; reason: "no_organization" | "unknown_items" | "invalid" };

export type OrganizationBindingVerifier = (
  organizationId: string,
  organizationSig: unknown,
) => boolean | Promise<boolean>;

// Maps a subscription payload (webhook data or GET /subscriptions/{id}) to a snapshot.
// The plan comes from the base item's price custom_data, as the design doc says; the catalog
// is only a cross-check when the price id is known. Returns a reason instead of throwing:
// the caller stores and alerts on failures, and the reason carries no payload contents.
function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Paddle entities carry their own revision time. Reconciliation uses it so repeated reads
// of an unchanged subscription stay in place; paused subscriptions use the pause time so
// the grace period starts when the subscription was paused. Webhooks keep the event time.
export function subscriptionRevisionTime(subscription: unknown, fallback: Date): Date {
  const parsed = subscriptionSchema.safeParse(subscription);
  if (!parsed.success) {
    return fallback;
  }
  const sub = parsed.data;
  const pausedAt = sub.status === "paused" ? parseDate(sub.paused_at) : null;
  if (pausedAt !== null) {
    return pausedAt;
  }
  return parseDate(sub.updated_at) ?? fallback;
}

export async function toSnapshot(
  subscription: unknown,
  occurredAt: Date,
  catalog: PriceCatalog,
  verifyBinding?: OrganizationBindingVerifier,
): Promise<SnapshotResult> {
  const parsed = subscriptionSchema.safeParse(subscription);
  if (!parsed.success) {
    return { ok: false, reason: "invalid" };
  }
  const sub = parsed.data;

  const organizationId = sub.custom_data?.organizationId;
  if (typeof organizationId !== "string" || organizationId.length < 1 || organizationId.length > 100) {
    return { ok: false, reason: "no_organization" };
  }
  if (verifyBinding !== undefined) {
    const organizationSig = sub.custom_data?.organizationSig;
    let verified = false;
    if (typeof organizationSig === "string") {
      try {
        verified = await verifyBinding(organizationId, organizationSig);
      } catch {
        verified = false;
      }
    }
    if (!verified) {
      return { ok: false, reason: "invalid" };
    }
  }
  if (sub.billing_cycle.frequency !== 1) {
    return { ok: false, reason: "invalid" };
  }
  const interval = sub.billing_cycle.interval;
  if (interval !== "month" && interval !== "year") {
    return { ok: false, reason: "invalid" };
  }

  const baseItems = sub.items.filter((item) => item.price.custom_data?.item === "base");
  if (baseItems.length !== 1) {
    return { ok: false, reason: "unknown_items" };
  }
  const basePrice = baseItems[0].price;
  const customPlan = basePrice.custom_data?.plan;
  const known = catalog.byId.get(basePrice.id);
  let plan: PlanKey | null =
    typeof customPlan === "string" && isPlanKey(customPlan) ? customPlan : null;
  if (plan === null && known !== undefined) {
    plan = known.plan;
  }
  if (plan === null || (known !== undefined && known.plan !== plan)) {
    return { ok: false, reason: "unknown_items" };
  }

  let extraSeats = 0;
  for (const item of sub.items) {
    const custom = item.price.custom_data;
    if (custom?.item !== "seat") {
      continue;
    }
    if (custom.plan !== plan) {
      return { ok: false, reason: "unknown_items" };
    }
    extraSeats += item.quantity;
  }

  const endsAt = sub.current_billing_period?.ends_at;
  return {
    ok: true,
    snapshot: {
      providerSubscriptionId: sub.id,
      providerCustomerId: sub.customer_id,
      organizationId,
      plan,
      interval,
      status: sub.status,
      currentPeriodEnd: endsAt === undefined ? null : new Date(endsAt),
      cancelAtPeriodEnd: sub.scheduled_change?.action === "cancel",
      extraSeats,
      occurredAt,
    },
  };
}
