// Unit tests for BillingService with an in-memory fake PrismaService. The fake
// implements only the calls the service makes; $transaction runs the callback
// against the same fake, and a unique violation throws an error with code P2002.

import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { ActorService, ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import { BillingController } from "../src/billing/billing.controller.js";
import type { BillingAlerts } from "../src/billing/alerts.js";
import type { Clock } from "../src/billing/clock.js";
import { BillingService } from "../src/billing/billing.service.js";
import type { SubscriptionSnapshot, WebhookResult } from "../src/billing/provider/billing-provider.js";
import type { BillingProvider } from "../src/billing/provider/billing-provider.js";

type SubscriptionRow = {
  organizationId: string;
  plan: string;
  interval: string;
  status: string;
  extraSeats: number;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  provider: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  providerUpdatedAt: Date;
  deletesAt: Date | null;
};

type EventRow = {
  provider: string;
  providerEventId: string;
  type: string;
  payload: unknown;
  receivedAt: Date;
  processedAt: Date | null;
};

class FixedClock implements Clock {
  current = new Date("2026-01-16T00:00:00Z");
  now(): Date {
    return this.current;
  }
}

class FakePrisma {
  readonly subscriptions = new Map<string, SubscriptionRow>();
  readonly events = new Map<string, EventRow>();
  readonly organizations = new Set<string>();
  now = new Date("2026-01-16T00:00:00Z");

  private eventKey(provider: string, providerEventId: string): string {
    return provider + "|" + providerEventId;
  }

  readonly billingEvent = {
    create: async ({ data }: { data: { provider: string; providerEventId: string; type: string; payload: unknown } }) => {
      const key = this.eventKey(data.provider, data.providerEventId);
      if (this.events.has(key)) {
        const error = new Error("Unique constraint failed");
        (error as { code?: unknown }).code = "P2002";
        throw error;
      }
      const row: EventRow = { ...data, receivedAt: this.now, processedAt: null };
      this.events.set(key, row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { provider_providerEventId: { provider: string; providerEventId: string } };
      data: Partial<EventRow>;
    }) => {
      const key = this.eventKey(where.provider_providerEventId.provider, where.provider_providerEventId.providerEventId);
      const row = this.events.get(key);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
  };

  readonly organization = {
    findUnique: async ({ where }: { where: { id: string } }) =>
      this.organizations.has(where.id) ? { id: where.id } : null,
  };

  readonly subscription = {
    findUnique: async ({ where }: { where: { organizationId: string } }) =>
      this.subscriptions.get(where.organizationId) ?? null,
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { organizationId: string };
      create: SubscriptionRow;
      update: Partial<SubscriptionRow>;
    }) => {
      const existing = this.subscriptions.get(where.organizationId);
      if (existing) {
        Object.assign(existing, update);
        return existing;
      }
      this.subscriptions.set(where.organizationId, { ...create });
      return create;
    },
  };

  // lockOrganization() calls this; the fake does not need real locking.
  async $executeRaw(): Promise<number> {
    return 0;
  }

  async $transaction<T>(callback: (tx: FakePrisma) => Promise<T>): Promise<T> {
    return callback(this);
  }

  asService(): PrismaService {
    return this as unknown as PrismaService;
  }
}

type SentAlert = { condition: string; subjectId: string; details: Record<string, unknown> };

function makeService() {
  const prisma = new FakePrisma();
  const clock = new FixedClock();
  const sent: SentAlert[] = [];
  const alerts = {
    async send(condition: string, subjectId: string, details: Record<string, unknown> = {}) {
      sent.push({ condition, subjectId, details });
      return true;
    },
  } as unknown as BillingAlerts;
  const service = new BillingService(prisma.asService(), clock, alerts);
  return { prisma, clock, sent, service };
}

function snapshot(over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    providerSubscriptionId: "sub_1",
    providerCustomerId: "ct_1",
    organizationId: "org_1",
    plan: "team",
    interval: "month",
    status: "active",
    currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
    cancelAtPeriodEnd: false,
    extraSeats: 0,
    occurredAt: new Date("2026-01-15T00:00:00Z"),
    ...over,
  };
}

function subscriptionResult(s: SubscriptionSnapshot, type = "subscription.updated"): WebhookResult {
  return { kind: "subscription", eventId: "evt_1", type, snapshot: s };
}

describe("BillingService.recordAndApply", () => {
  it("applies a snapshot: creates the subscription row and marks the event processed", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    const s = snapshot();
    const outcome = await service.recordAndApply("paddle", { eventId: "evt_1", type: "subscription.updated", payload: { a: 1 } }, subscriptionResult(s));
    expect(outcome).toBe("applied");
    expect(sent).toHaveLength(0);
    const row = prisma.subscriptions.get("org_1");
    expect(row).toMatchObject({
      organizationId: "org_1",
      plan: "team",
      interval: "month",
      status: "active",
      provider: "paddle",
      providerCustomerId: "ct_1",
      providerSubscriptionId: "sub_1",
      providerUpdatedAt: s.occurredAt,
      deletesAt: null,
    });
    const event = prisma.events.get("paddle|evt_1");
    expect(event?.processedAt).toEqual(new Date("2026-01-16T00:00:00Z"));
  });

  it("changes nothing for a duplicate event id", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await prisma.billingEvent.create({
      data: { provider: "paddle", providerEventId: "evt_1", type: "subscription.updated", payload: {} },
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: { changed: true } },
      subscriptionResult(snapshot()),
    );
    expect(outcome).toBe("duplicate");
    expect(prisma.subscriptions.size).toBe(0);
    const event = prisma.events.get("paddle|evt_1");
    expect(event?.processedAt).toBeNull();
    expect(event?.payload).toEqual({});
  });

  it("drops a stale event and marks it processed", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot(),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({ occurredAt: new Date("2026-01-15T00:00:00Z") })),
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")?.providerUpdatedAt).toEqual(new Date("2026-01-20T00:00:00Z"));
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
  });

  it("drops an out-of-order older event after a newer one", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await service.applySnapshot("paddle", snapshot({ occurredAt: new Date("2026-01-20T00:00:00Z"), status: "past_due" }));
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_old", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({ occurredAt: new Date("2026-01-10T00:00:00Z"), status: "active" })),
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
  });

  it("replaces a grant row with the provider row", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: null, providerCustomerId: null }),
      provider: "grant",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot(), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.provider).toBe("paddle");
    expect(row?.providerSubscriptionId).toBe("sub_1");
  });

  it("records an ignored non-subscription event as processed without alerting", async () => {
    const { prisma, sent, service } = makeService();
    const result: WebhookResult = { kind: "ignored", eventId: "evt_1", type: "payment_failed" };
    const outcome = await service.recordAndApply("paddle", { eventId: "evt_1", type: "payment_failed", payload: {} }, result);
    expect(outcome).toBe("ignored_invalid");
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("stores an event without an organization unapplied and alerts webhook.unmapped", async () => {
    const { prisma, sent, service } = makeService();
    const result: WebhookResult = { kind: "ignored", eventId: "evt_1", type: "subscription.created", reason: "no_organization" };
    const outcome = await service.recordAndApply("paddle", { eventId: "evt_1", type: "subscription.created", payload: {} }, result);
    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
    expect(sent).toEqual([{ condition: "webhook.unmapped", subjectId: "evt_1", details: {} }]);
  });

  it("stores an event for an unknown organization unapplied and alerts", async () => {
    const { prisma, sent, service } = makeService();
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({ organizationId: "org_missing" })),
    );
    expect(outcome).toBe("unknown_organization");
    const event = prisma.events.get("paddle|evt_1");
    expect(event).toBeDefined();
    expect(event?.processedAt).toBeNull();
    expect(prisma.subscriptions.size).toBe(0);
    expect(sent).toEqual([
      { condition: "webhook.unknown_organization", subjectId: "org_missing", details: { organizationId: "org_missing" } },
    ]);
  });

  it("stores a second active subscription unapplied and alerts", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old" }),
      provider: "paddle",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new" }), "subscription.created"),
    );
    expect(outcome).toBe("second_subscription");
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_old");
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(sent).toEqual([
      { condition: "subscription.second_active", subjectId: "org_1", details: { organizationId: "org_1" } },
    ]);
  });

  it("ignores a canceled snapshot for a different subscription without changing the active row", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old" }),
      provider: "paddle",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.canceled", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "canceled" }), "subscription.canceled"),
    );
    expect(outcome).toBe("second_subscription");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_old",
      status: "active",
    });
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(sent).toEqual([
      { condition: "subscription.second_active", subjectId: "org_1", details: { organizationId: "org_1" } },
    ]);
  });

  it("ignores another subscription when the existing row is not active", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old" }),
      provider: "paddle",
      status: "paused",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.canceled", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "canceled" }), "subscription.canceled"),
    );
    expect(outcome).toBe("ignored_other_subscription");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_old",
      status: "paused",
    });
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("replaces a canceled row with a new active subscription", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "active" }), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
    });
    expect(sent).toHaveLength(0);
  });

  it("replaces a canceled row with a live subscription whose timestamp is older", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(
        snapshot({ providerSubscriptionId: "sub_new", status: "active", occurredAt: new Date("2026-01-15T00:00:00Z") }),
        "subscription.created",
      ),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
    });
    expect(sent).toHaveLength(0);
  });

  it("replaces a canceled row with a new paused subscription", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "paused" }), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "paused",
    });
    expect(sent).toHaveLength(0);
  });

  it("keeps the stored period end when canceling the same subscription with a null period", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_1" }),
      provider: "paddle",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.canceled", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_1", status: "canceled", currentPeriodEnd: null }), "subscription.canceled"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_1",
      status: "canceled",
      currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
    });
    expect(sent).toHaveLength(0);
  });
});

describe("BillingService.applySnapshot", () => {
  it("updates an existing row without recording an event", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    await service.applySnapshot("paddle", snapshot());
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "past_due", extraSeats: 2, occurredAt: new Date("2026-01-18T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    expect(prisma.events.size).toBe(0);
    expect(sent).toHaveLength(0);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "past_due",
      extraSeats: 2,
      providerUpdatedAt: new Date("2026-01-18T00:00:00Z"),
    });
  });

  it("alerts for an unknown organization", async () => {
    const { sent, service } = makeService();
    const outcome = await service.applySnapshot("paddle", snapshot({ organizationId: "org_missing" }));
    expect(outcome).toBe("unknown_organization");
    expect(sent).toEqual([
      { condition: "webhook.unknown_organization", subjectId: "org_missing", details: { organizationId: "org_missing" } },
    ]);
  });
});

describe("BillingController.createCheckoutSession", () => {
  function setup(row: { provider: string; status: string } | null) {
    const checkoutRequests: unknown[] = [];
    const actor = {
      via: "session",
      sessionId: "session_1",
      organizationStatus: "ready",
      apiKey: null,
      membershipId: "member_1",
      organization: { id: "org_1" },
    } as unknown as ActorWithOrganization;
    const actors = {
      hasCredentialHeader: () => false,
      requireOrganizationActor: async () => actor,
    } as unknown as ActorService;
    const prisma = {
      subscription: {
        findUnique: async () => row,
      },
      member: {
        findUnique: async () => ({ role: "owner", user: { email: "owner@example.com" } }),
      },
      $queryRaw: async () => [{ members: 0, pending: 0 }],
    } as unknown as PrismaService;
    const provider = {
      async createCheckoutSession(input: unknown) {
        checkoutRequests.push(input);
        return { url: "https://example.com/checkout" };
      },
    } as unknown as BillingProvider;
    return { controller: new BillingController(actors, prisma, provider), checkoutRequests };
  }

  const request = {
    headers: { "content-type": "application/json", "content-length": "47" },
    body: { plan: "team", interval: "month", extraSeats: 0 },
  };

  it("refuses checkout when the existing provider subscription is paused", async () => {
    const { controller, checkoutRequests } = setup({ provider: "paddle", status: "paused" });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
      message: "The organization already has an active subscription.",
    });
    expect(checkoutRequests).toEqual([]);
  });

  it("allows checkout to replace a canceled subscription", async () => {
    const { controller, checkoutRequests } = setup({ provider: "paddle", status: "canceled" });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({ url: "https://example.com/checkout" });
    expect(checkoutRequests).toHaveLength(1);
  });

  it("allows checkout when the existing subscription is a grant", async () => {
    const { controller, checkoutRequests } = setup({ provider: "grant", status: "active" });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({ url: "https://example.com/checkout" });
    expect(checkoutRequests).toHaveLength(1);
  });
});
