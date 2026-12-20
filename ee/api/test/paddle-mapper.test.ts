import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OFFERED } from "../src/billing/plans.js";
import type { SubscriptionSnapshot } from "../src/billing/provider/billing-provider.js";
import {
  buildPriceCatalog,
  CatalogMismatch,
  parseEvent,
  subscriptionRevisionTime,
  toSnapshot,
  type PriceCatalog,
} from "../src/billing/provider/paddle/paddle.mapper.js";

type Envelope = { event_id: string; event_type: string; occurred_at: string; data: Record<string, unknown> };
type PriceList = { data: Record<string, unknown>[] };

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/paddle/${name}`, import.meta.url)), "utf8")) as T;
}

function catalog(): PriceCatalog {
  return buildPriceCatalog(fixture<PriceList>("price-list.json").data, OFFERED);
}

function originTransactionId(env: Envelope): string | null {
  return env.event_type === "subscription.created" && typeof env.data.transaction_id === "string"
    ? env.data.transaction_id
    : null;
}

async function snapshotFrom(name: string, cat: PriceCatalog): Promise<SubscriptionSnapshot> {
  const env = fixture<Envelope>(name);
  const result = await toSnapshot(env.data, new Date(env.occurred_at), cat, originTransactionId(env));
  if (!result.ok) {
    throw new Error("expected a snapshot, got reason: " + result.reason);
  }
  return result.snapshot;
}

const CREATED = "subscription-created-team-yearly-3-seats.json";

describe("buildPriceCatalog", () => {
  it("maps the six active catalog prices and ignores the rest", () => {
    const cat = catalog();
    expect(cat.base.size).toBe(4);
    expect(cat.seat.size).toBe(2);
    expect(cat.byId.size).toBe(6);
    expect(cat.base.get("team:year")?.id).toBe("pri_01hvteam_year_base");
    expect(cat.seat.get("team:month")?.id).toBe("pri_01hvteam_month_seat");
    expect(cat.byId.get("pri_01hvteam_year_base")).toEqual({ plan: "team", item: "base", interval: "year" });
    // The archived price and the price without custom_data stay out.
    expect(cat.byId.has("pri_01hvteam_month_base_old")).toBe(false);
    expect(cat.byId.has("pri_01hvcustom_one_time")).toBe(false);
  });

  it("throws CatalogMismatch naming a missing offered price", () => {
    const prices = fixture<PriceList>("price-list.json").data.filter((p) => p.id !== "pri_01hvteam_year_base");
    expect(() => buildPriceCatalog(prices, OFFERED)).toThrow(CatalogMismatch);
    expect(() => buildPriceCatalog(prices, OFFERED)).toThrow(/team:year:base/);
  });

  it("throws CatalogMismatch when two active prices claim the same key", () => {
    const prices = fixture<PriceList>("price-list.json").data;
    const duplicate = { ...prices.find((p) => p.id === "pri_01hvteam_month_base")!, id: "pri_01hvteam_month_base_dup" };
    expect(() => buildPriceCatalog([...prices, duplicate], OFFERED)).toThrow(/ambiguous team:month:base/);
  });

  it("throws CatalogMismatch when one plan+interval mixes currencies", () => {
    const prices = fixture<PriceList>("price-list.json").data.map((p) =>
      p.id === "pri_01hvteam_month_seat"
        ? { ...p, unit_price: { amount: "300", currency_code: "EUR" } }
        : p,
    );
    expect(() => buildPriceCatalog(prices, OFFERED)).toThrow(/mixed currency team:month/);
  });
});

describe("toSnapshot", () => {
  it("maps a created team yearly subscription with three seats", async () => {
    const snapshot = await snapshotFrom(CREATED, catalog());
    expect(snapshot).toEqual({
      providerSubscriptionId: "sub_01hv7x2k9m3n4p5q6r7s8t9v0w",
      providerCustomerId: "ctm_01hv7wzq1a2b3c4d5e6f7g8h9j",
      organizationId: null,
      originTransactionId: "txn_01hv7wptq8987qeep44cyrewp9",
      plan: "team",
      interval: "year",
      status: "active",
      currentPeriodEnd: new Date("2027-12-20T09:00:00Z"),
      cancelAtPeriodEnd: false,
      extraSeats: 3,
      pausedAt: null,
      occurredAt: new Date("2026-12-20T09:00:05.118Z"),
    });
  });

  it("maps raised seats from 3 to 5", async () => {
    const snapshot = await snapshotFrom("subscription-updated-seats-3-to-5.json", catalog());
    expect(snapshot.extraSeats).toBe(5);
    expect(snapshot.plan).toBe("team");
  });

  it("maps a downgrade to standard with no seat item", async () => {
    const snapshot = await snapshotFrom("subscription-updated-team-to-standard.json", catalog());
    expect(snapshot.plan).toBe("standard");
    expect(snapshot.interval).toBe("month");
    expect(snapshot.extraSeats).toBe(0);
  });

  it("maps a canceled subscription", async () => {
    const snapshot = await snapshotFrom("subscription-canceled.json", catalog());
    expect(snapshot.status).toBe("canceled");
  });

  it("maps paused_at to pausedAt", async () => {
    const env = fixture<Envelope>(CREATED);
    const data = structuredClone(env.data) as { status: string; paused_at: string | null };
    data.status = "paused";
    data.paused_at = "2026-12-20T10:00:00Z";
    const result = await toSnapshot(data, new Date("2026-12-21T10:00:00Z"), catalog());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.pausedAt).toEqual(new Date("2026-12-20T10:00:00Z"));
  });

  it("maps a missing or invalid paused_at to null", async () => {
    const env = fixture<Envelope>(CREATED);
    for (const pausedAt of [null, "not-a-date"]) {
      const data = structuredClone(env.data) as { status: string; paused_at: string | null };
      data.status = "paused";
      data.paused_at = pausedAt;
      const result = await toSnapshot(data, new Date(env.occurred_at), catalog());
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.snapshot.pausedAt).toBeNull();
    }
  });

  it("maps a scheduled cancel", async () => {
    const snapshot = await snapshotFrom("subscription-updated-scheduled-cancel.json", catalog());
    expect(snapshot.status).toBe("active");
    expect(snapshot.cancelAtPeriodEnd).toBe(true);
  });

  it("maps custom_data without an organizationId as unattributed", async () => {
    const env = fixture<Envelope>("subscription-created-no-org.json");
    const result = await toSnapshot(env.data, new Date(env.occurred_at), catalog(), originTransactionId(env));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.organizationId).toBeNull();
    expect(result.snapshot.originTransactionId).toBe("txn_01hv7wptq8987qeep44cyrewp9");
  });

  it("ignores custom_data organizationId and keeps originTransactionId null without an event transaction", async () => {
    const env = fixture<Envelope>(CREATED);
    const data = structuredClone(env.data) as { custom_data: Record<string, unknown> };
    data.custom_data.organizationId = "org_456";
    const result = await toSnapshot(data, new Date(env.occurred_at), catalog());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.organizationId).toBeNull();
    expect(result.snapshot.originTransactionId).toBeNull();
  });

  it("reports unknown_items when there are two base items", async () => {
    const env = fixture<Envelope>(CREATED);
    const data = structuredClone(env.data) as { items: unknown[] };
    data.items.push({
      quantity: 1,
      price: { id: "pri_01hvstandard_month_base", unit_price: { amount: "1000", currency_code: "USD" }, custom_data: { plan: "standard", item: "base" } },
    });
    expect(await toSnapshot(data, new Date(env.occurred_at), catalog())).toEqual({ ok: false, reason: "unknown_items" });
  });

  it("reports unknown_items when a seat item has no base item", async () => {
    const env = fixture<Envelope>(CREATED);
    const data = structuredClone(env.data) as { items: unknown[] };
    data.items = data.items.filter((item) => (item as { price: { custom_data: { item: string } } }).price.custom_data.item !== "base");
    expect(await toSnapshot(data, new Date(env.occurred_at), catalog())).toEqual({ ok: false, reason: "unknown_items" });
  });

  it("reports invalid when the billing cycle frequency is not 1", async () => {
    const env = fixture<Envelope>(CREATED);
    const data = structuredClone(env.data) as { billing_cycle: { frequency: number } };
    data.billing_cycle.frequency = 3;
    expect(await toSnapshot(data, new Date(env.occurred_at), catalog())).toEqual({ ok: false, reason: "invalid" });
  });

  it("reports invalid for a payload that does not parse", async () => {
    expect(await toSnapshot({ id: "sub_01" }, new Date(), catalog())).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("toSnapshot origin transaction", () => {
  it("records the origin transaction id when supplied", async () => {
    const env = fixture<Envelope>(CREATED);
    const result = await toSnapshot(env.data, new Date(env.occurred_at), catalog(), "txn_origin");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.originTransactionId).toBe("txn_origin");
    expect(result.snapshot.organizationId).toBeNull();
  });

  it("records null when no origin transaction is supplied", async () => {
    const env = fixture<Envelope>(CREATED);
    const result = await toSnapshot(env.data, new Date(env.occurred_at), catalog());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.originTransactionId).toBeNull();
  });
});

describe("parseEvent", () => {
  it("parses a well-formed envelope", () => {
    const env = fixture<Envelope>(CREATED);
    const parsed = parseEvent(JSON.parse(JSON.stringify(env)));
    expect(parsed?.event_id).toBe(env.event_id);
    expect(parsed?.event_type).toBe("subscription.created");
    expect(parsed?.occurred_at).toEqual(new Date(env.occurred_at));
    expect(parsed?.data).toEqual(env.data);
  });

  it("returns null for anything else", () => {
    expect(parseEvent(null)).toBeNull();
    expect(parseEvent({})).toBeNull();
    expect(parseEvent({ event_id: "evt_01", event_type: "x", occurred_at: "not-a-date", data: {} })).toBeNull();
  });
});

describe("subscriptionRevisionTime", () => {
  it("uses updated_at as the entity revision time", () => {
    const data = structuredClone(fixture<Envelope>(CREATED).data);
    data.updated_at = "2026-12-20T08:30:00Z";
    expect(subscriptionRevisionTime(data)).toEqual(new Date("2026-12-20T08:30:00Z"));
  });

  it("uses updated_at for a paused subscription instead of paused_at", () => {
    const data = structuredClone(fixture<Envelope>(CREATED).data);
    data.status = "paused";
    data.paused_at = "2026-12-20T10:00:00Z";
    data.updated_at = "2026-12-21T10:00:00Z";
    expect(subscriptionRevisionTime(data)).toEqual(new Date("2026-12-21T10:00:00Z"));
  });

  it("returns null when updated_at is missing", () => {
    expect(subscriptionRevisionTime(fixture<Envelope>(CREATED).data)).toBeNull();
  });

  it("returns null when updated_at is invalid", () => {
    const data = structuredClone(fixture<Envelope>(CREATED).data);
    data.updated_at = "not-a-date";
    expect(subscriptionRevisionTime(data)).toBeNull();
  });

  it("returns null for a payload that does not parse", () => {
    expect(subscriptionRevisionTime({ id: "sub_01" })).toBeNull();
  });
});
