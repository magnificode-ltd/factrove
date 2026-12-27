import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { ApiErrorException } from "@factrove/api/dist/services/api-error.js";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { Prisma } from "@prisma/client";
import {
  PlanEntitlements,
  SHARE_NOTICE,
  addDays,
  countSeatsInUse,
  resolveState,
  toEntitlements,
  type SubscriptionRow,
} from "../src/billing/plan-entitlements.js";
import { plans, seatCount } from "../src/billing/plans.js";
import type { Clock } from "../src/billing/clock.js";

const at = (iso: string) => new Date(iso);

class FixedClock implements Clock {
  constructor(public current: Date) {}
  now() {
    return this.current;
  }
}

function sub(overrides: Partial<SubscriptionRow>): SubscriptionRow {
  return {
    plan: "team",
    status: "active",
    extraSeats: 0,
    pendingSeatLimit: null,
    pendingSeatLimitAt: null,
    currentPeriodEnd: null,
    provider: "paddle",
    providerUpdatedAt: at("2027-01-01T00:00:00Z"),
    pausedAt: null,
    deletesAt: null,
    ...overrides,
  };
}

function fakeDb(state: {
  createdAt: Date;
  subscription: SubscriptionRow | null;
  members?: number;
  pending?: number;
  held?: boolean;
  intents?: Array<{
    status: string;
    plan: string;
    extraSeats: number;
    providerSubscriptionId?: string | null;
  }>;
}) {
  const calls: string[] = [];
  return {
    calls,
    organization: { findUnique: async () => ({ createdAt: state.createdAt }) },
    subscription: { findUnique: async () => state.subscription },
    billingCheckoutIntent: {
      findMany: async ({ where }: { where: { status: { in: string[] } } }) =>
        (state.intents ?? [])
          .filter((intent) => where.status.in.includes(intent.status))
          .map((intent) => ({ providerSubscriptionId: null, ...intent })),
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      calls.push(sql);
      if (sql.includes("EXISTS")) return [{ held: state.held ?? false }];
      return [{ members: state.members ?? 0, pending: state.pending ?? 0 }];
    },
  };
}

async function expectApiError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toBeInstanceOf(ApiErrorException);
  await promise.catch((error: ApiErrorException) => expect(error.code).toBe(code));
}

describe("trial lifecycle", () => {
  const created = at("2027-01-01T00:00:00Z");

  it("day 0", () => {
    const now = addDays(created, 0);
    const state = resolveState({ createdAt: created }, null, now);
    const e = toEntitlements(state, now);
    expect(e.status).toBe("active");
    expect(e.limits.members).toBe(plans.team.includedSeats);
    expect(e.features?.["share.password"]).toBe(true);
    expect(e.banner).toEqual({
      text: "Your free trial ends in 14 days. Choose a plan in Billing.",
      memberText: "Your free trial ends in 14 days.",
      href: "/billing",
    });
    expect(e.billing).toEqual({ enabled: true });
    expect(e.suspension).toBeUndefined();
  });

  it("day 11", () => {
    const now = addDays(created, 11);
    const state = resolveState({ createdAt: created }, null, now);
    const e = toEntitlements(state, now);
    expect(e.banner).toEqual({
      text: "Your free trial ends in 3 days. Choose a plan in Billing.",
      memberText: "Your free trial ends in 3 days.",
      href: "/billing",
    });
  });

  it("day 13 plus 12 hours", () => {
    const now = addDays(created, 13.5);
    const state = resolveState({ createdAt: created }, null, now);
    const e = toEntitlements(state, now);
    expect(e.banner).toEqual({
      text: "Your free trial ends in 1 day. Choose a plan in Billing.",
      memberText: "Your free trial ends in 1 day.",
      href: "/billing",
    });
  });

  it("day 14 exactly", () => {
    const now = addDays(created, 14);
    const state = resolveState({ createdAt: created }, null, now);
    expect(state).toEqual({
      kind: "expired",
      endsAt: addDays(created, 14),
      deletesAt: addDays(created, 44),
    });
    const e = toEntitlements(state, now);
    expect(e.status).toBe("suspended");
    expect(e.limits.members).toBe(0);
    expect(e.features?.["share.password"]).toBe(false);
    expect(e.suspension).toEqual({ redirectTo: "/billing", shareNotice: SHARE_NOTICE });
    expect(e.banner).toBeNull();
    expect(e.billing).toEqual({ enabled: true });
  });

  it("days 37 and 43", () => {
    for (const days of [37, 43]) {
      const now = addDays(created, days);
      const state = resolveState({ createdAt: created }, null, now);
      expect(state.kind).toBe("expired");
      if (state.kind === "expired") {
        expect(state.deletesAt).toEqual(addDays(created, 44));
      }
    }
  });

  it("day 44", () => {
    const now = addDays(created, 44);
    const state = resolveState({ createdAt: created }, null, now);
    expect(state.kind).toBe("expired");
    if (state.kind === "expired") {
      expect(state.deletesAt).toEqual(addDays(created, 44));
      expect(state.deletesAt.getTime()).toBeLessThanOrEqual(now.getTime());
    }
  });
});

describe("grant", () => {
  const created = at("2026-06-01T00:00:00Z");
  const subscription = sub({
    provider: "grant",
    plan: "team",
    extraSeats: 5,
    currentPeriodEnd: at("2027-12-13T00:00:00Z"),
  });

  it("before the 30 day banner window", () => {
    const now = at("2027-11-01T00:00:00Z");
    const state = resolveState({ createdAt: created }, subscription, now);
    const e = toEntitlements(state, now);
    expect(e.status).toBe("active");
    expect(e.limits.members).toBe(15);
    expect(e.banner).toBeNull();
  });

  it("30 days before grant end", () => {
    const now = at("2027-11-13T00:00:00Z");
    const state = resolveState({ createdAt: created }, subscription, now);
    const e = toEntitlements(state, now);
    expect(e.banner).toEqual({
      text: "Your free Team access ends in 30 days. Choose a plan in Billing.",
      memberText: "Your free Team access ends in 30 days.",
      href: "/billing",
    });
  });

  it("1 day before grant end", () => {
    const now = at("2027-12-12T12:00:00Z");
    const state = resolveState({ createdAt: created }, subscription, now);
    const e = toEntitlements(state, now);
    expect(e.banner).toEqual({
      text: "Your free Team access ends in 1 day. Choose a plan in Billing.",
      memberText: "Your free Team access ends in 1 day.",
      href: "/billing",
    });
  });

  it("at grant end", () => {
    const now = at("2027-12-13T00:00:00Z");
    const state = resolveState({ createdAt: created }, subscription, now);
    expect(state).toEqual({
      kind: "expired",
      endsAt: at("2027-12-13T00:00:00Z"),
      deletesAt: at("2028-01-12T00:00:00Z"),
    });
    const e = toEntitlements(state, now);
    expect(e.status).toBe("suspended");
  });
});

describe("paid subscriptions", () => {
  const created = at("2026-01-01T00:00:00Z");
  const now = at("2027-03-01T00:00:00Z");

  it("standard active", () => {
    const state = resolveState({ createdAt: created }, sub({ plan: "standard", status: "active", extraSeats: 3 }), now);
    const e = toEntitlements(state, now);
    expect(e.status).toBe("active");
    expect(e.limits.members).toBe(1);
    expect(e.features?.["share.password"]).toBe(false);
    expect(e.banner).toBeNull();
  });

  it("team active", () => {
    const state = resolveState({ createdAt: created }, sub({ plan: "team", status: "active", extraSeats: 2 }), now);
    const e = toEntitlements(state, now);
    expect(e.status).toBe("active");
    expect(e.limits.members).toBe(12);
    expect(e.features?.["share.password"]).toBe(true);
  });

  it("team past_due", () => {
    const state = resolveState({ createdAt: created }, sub({ plan: "team", status: "past_due" }), now);
    const e = toEntitlements(state, now);
    expect(e.status).toBe("active");
  });

  it("team paused", () => {
    const state = resolveState({ createdAt: created }, sub({ plan: "team", status: "paused" }), now);
    const e = toEntitlements(state, now);
    expect(e.status).toBe("suspended");
  });

  it("team paused uses pausedAt instead of providerUpdatedAt", () => {
    const pausedAt = at("2027-02-01T00:00:00Z");
    const state = resolveState(
      { createdAt: created },
      sub({ plan: "team", status: "paused", pausedAt, providerUpdatedAt: at("2027-02-20T00:00:00Z") }),
      now,
    );
    expect(state).toEqual({
      kind: "expired",
      endsAt: pausedAt,
      deletesAt: addDays(pausedAt, 30),
    });
  });

  it("team canceled", () => {
    const active = toEntitlements(
      resolveState({ createdAt: created }, sub({ plan: "team", status: "canceled", currentPeriodEnd: at("2027-03-10T00:00:00Z"), verifiedPaidThrough: at("2027-03-10T00:00:00Z") }), now),
      now,
    );
    expect(active.status).toBe("active");

    const expiredState = resolveState(
      { createdAt: created },
      sub({ plan: "team", status: "canceled", currentPeriodEnd: at("2027-02-01T00:00:00Z"), verifiedPaidThrough: at("2027-02-01T00:00:00Z") }),
      now,
    );
    expect(expiredState).toEqual({
      kind: "expired",
      endsAt: at("2027-02-01T00:00:00Z"),
      deletesAt: at("2027-03-03T00:00:00Z"),
    });
    const suspended = toEntitlements(expiredState, now);
    expect(suspended.status).toBe("suspended");
  });

  it("starts the deletion delay at a cancellation that follows the paid-through date", () => {
    const state = resolveState(
      { createdAt: created },
      sub({ status: "canceled", verifiedPaidThrough: at("2027-02-01T00:00:00Z"), providerUpdatedAt: at("2027-03-03T00:00:00Z") }),
      at("2027-03-04T00:00:00Z"),
    );
    expect(state).toEqual({ kind: "expired", endsAt: at("2027-03-03T00:00:00Z"), deletesAt: at("2027-04-02T00:00:00Z") });
  });

  it("keeps access only to the paid-through date after an immediate cancellation", () => {
    const row = sub({ status: "canceled", verifiedPaidThrough: at("2027-03-01T00:00:00Z"), providerUpdatedAt: at("2027-02-01T00:00:00Z") });
    expect(resolveState({ createdAt: created }, row, at("2027-02-28T00:00:00Z")).kind).toBe("paying");
    expect(resolveState({ createdAt: created }, row, at("2027-03-01T00:00:00Z"))).toEqual({ kind: "expired", endsAt: at("2027-03-01T00:00:00Z"), deletesAt: at("2027-03-31T00:00:00Z") });
  });

  it("a set deletesAt column wins", () => {
    const state = resolveState(
      { createdAt: created },
      sub({ plan: "team", status: "canceled", currentPeriodEnd: at("2027-02-01T00:00:00Z"), deletesAt: at("2027-02-15T00:00:00Z") }),
      now,
    );
    expect(state.kind).toBe("expired");
    if (state.kind === "expired") {
      expect(state.deletesAt).toEqual(at("2027-02-15T00:00:00Z"));
    }
  });

  it("unknown plan key throws", () => {
    expect(() => resolveState({ createdAt: created }, sub({ plan: "pro" }), now)).toThrow();
  });
});

describe("PlanEntitlements", () => {
  const created = at("2027-01-01T00:00:00Z");

  it("get reads through the transaction when one is passed", async () => {
    const db = fakeDb({ createdAt: created, subscription: null });
    const prismaDb = fakeDb({ createdAt: created, subscription: null });
    prismaDb.organization.findUnique = async () => {
      throw new Error("should not be called");
    };
    const pe = new PlanEntitlements(prismaDb as unknown as PrismaService, new FixedClock(at("2027-01-02T00:00:00Z")));
    await expect(pe.get("org-1", db as unknown as Prisma.TransactionClient)).resolves.toMatchObject({
      status: "active",
    });
  });

  it("assert throws ACCESS_SUSPENDED for an expired organization", async () => {
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: null }) as unknown as PrismaService,
      new FixedClock(at("2027-02-01T00:00:00Z")),
    );
    await expectApiError(pe.assert("org-1", "share.password"), "ACCESS_SUSPENDED");
    await expectApiError(pe.assert("org-1", "members.invite"), "ACCESS_SUSPENDED");
  });

  it("assert share.password throws LIMIT_REACHED on standard and resolves on team", async () => {
    const standard = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: sub({ plan: "standard", status: "active" }) }) as unknown as PrismaService,
      new FixedClock(at("2027-03-01T00:00:00Z")),
    );
    await expectApiError(standard.assert("org-1", "share.password"), "LIMIT_REACHED");

    const team = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: sub({ plan: "team", status: "active" }) }) as unknown as PrismaService,
      new FixedClock(at("2027-03-01T00:00:00Z")),
    );
    await expect(team.assert("org-1", "share.password")).resolves.toBeUndefined();
  });

  it("members.invite counts members and pending during a trial", async () => {
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: null }) as unknown as PrismaService,
      new FixedClock(at("2027-01-01T00:00:00Z")),
    );
    const db = fakeDb({ createdAt: created, subscription: null, members: 9, pending: 0 });
    await expect(pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient)).resolves.toBeUndefined();
    expect(db.calls.length).toBeGreaterThan(0);

    const dbFull = fakeDb({ createdAt: created, subscription: null, members: 9, pending: 1 });
    await expectApiError(pe.assert("org-1", "members.invite", dbFull as unknown as Prisma.TransactionClient), "LIMIT_REACHED");
  });

  it("a named invitation already holding a seat resolves", async () => {
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: null }) as unknown as PrismaService,
      new FixedClock(at("2027-01-01T00:00:00Z")),
    );
    const held = fakeDb({ createdAt: created, subscription: null, members: 9, pending: 1, held: true });
    await expect(pe.assert("org-1", "members.invite", held as unknown as Prisma.TransactionClient, { invitationId: "inv-1" })).resolves.toBeUndefined();

    const notHeld = fakeDb({ createdAt: created, subscription: null, members: 9, pending: 1, held: false });
    await expectApiError(pe.assert("org-1", "members.invite", notHeld as unknown as Prisma.TransactionClient, { invitationId: "inv-1" }), "LIMIT_REACHED");
  });

  it("assert uses a pending lower member limit for invitations", async () => {
    const pendingAt = at("2027-03-01T00:00:00Z");
    const subscription = sub({ extraSeats: 5, pendingSeatLimit: 12, pendingSeatLimitAt: pendingAt });
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription }) as unknown as PrismaService,
      new FixedClock(at("2027-03-01T12:00:00Z")),
    );
    const db = fakeDb({
      createdAt: created,
      subscription,
      members: 11,
      pending: 1,
    });
    await expectApiError(
      pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient),
      "LIMIT_REACHED",
    );
  });

  it("keeps a pending member limit after the previous expiry window", async () => {
    const pendingAt = at("2027-03-01T00:00:00Z");
    const subscription = sub({ extraSeats: 5, pendingSeatLimit: 12, pendingSeatLimitAt: pendingAt });
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription }) as unknown as PrismaService,
      new FixedClock(at("2027-03-02T00:00:01Z")),
    );
    const db = fakeDb({
      createdAt: created,
      subscription,
      members: 12,
      pending: 0,
    });
    await expectApiError(
      pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient),
      "LIMIT_REACHED",
    );
  });

  it("uses the Standard seat limit for an open checkout intent during a trial", async () => {
    const intents = [{ status: "open", plan: "standard", extraSeats: 0, providerSubscriptionId: null }];
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: null, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: plans.standard.includedSeats },
    });
    const db = fakeDb({ createdAt: created, subscription: null, intents, members: 1, pending: 0 });
    await expectApiError(
      pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient),
      "LIMIT_REACHED",
    );
  });

  it("restores the trial seat limit after the checkout intent is closed", async () => {
    const intents = [{ status: "closed", plan: "standard", extraSeats: 0, providerSubscriptionId: null }];
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription: null, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: plans.team.includedSeats },
    });
    const db = fakeDb({ createdAt: created, subscription: null, intents, members: 1, pending: 0 });
    await expect(pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient)).resolves.toBeUndefined();
  });

  it("uses the Standard seat limit for an open checkout intent during a grant", async () => {
    const subscription = sub({
      provider: "grant",
      extraSeats: 5,
      currentPeriodEnd: at("2027-12-13T00:00:00Z"),
    });
    const intents = [{ status: "open", plan: "standard", extraSeats: 0, providerSubscriptionId: null }];
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: plans.standard.includedSeats },
    });
    const db = fakeDb({ createdAt: created, subscription, intents, members: 2, pending: 0 });
    await expectApiError(
      pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient),
      "LIMIT_REACHED",
    );
  });

  it("restores the grant seat limit after the checkout intent is closed", async () => {
    const subscription = sub({
      provider: "grant",
      extraSeats: 5,
      currentPeriodEnd: at("2027-12-13T00:00:00Z"),
    });
    const intents = [{ status: "closed", plan: "standard", extraSeats: 0, providerSubscriptionId: null }];
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: seatCount("team", 5) },
    });
    const db = fakeDb({ createdAt: created, subscription, intents, members: 14, pending: 0 });
    await expect(pe.assert("org-1", "members.invite", db as unknown as Prisma.TransactionClient)).resolves.toBeUndefined();
  });

  it("ignores a completed checkout intent during a grant", async () => {
    const intents = [{ status: "completed", plan: "standard", extraSeats: 0, providerSubscriptionId: "sub_1" }];
    const subscription = sub({
      provider: "grant",
      extraSeats: 5,
      currentPeriodEnd: at("2027-12-13T00:00:00Z"),
    });
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: seatCount("team", 5) },
    });
  });

  it("releases a completed checkout intent once its subscription row is applied", async () => {
    const intents = [{ status: "completed", plan: "standard", extraSeats: 0, providerSubscriptionId: "sub_1" }];
    const subscription = sub({
      status: "canceled",
      extraSeats: 5,
      currentPeriodEnd: at("2027-12-13T00:00:00Z"),
      verifiedPaidThrough: at("2027-12-13T00:00:00Z"),
      providerSubscriptionId: "sub_1",
    });
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: seatCount("team", 5) },
    });
  });

  it("does not cap a canceled-mid-period Team subscription to an older completed checkout", async () => {
    const intents = [{ status: "completed", plan: "standard", extraSeats: 0, providerSubscriptionId: "sub_old" }];
    const subscription = sub({
      status: "canceled",
      providerSubscriptionId: "sub_current",
      currentPeriodEnd: at("2027-12-13T00:00:00Z"),
      verifiedPaidThrough: at("2027-12-13T00:00:00Z"),
    });
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-01-02T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: seatCount("team", 0) },
    });
  });

  it("ignores checkout intents while an active paid subscription governs seats", async () => {
    const intents = [{ status: "open", plan: "standard", extraSeats: 0, providerSubscriptionId: null }];
    const subscription = sub({ status: "active", extraSeats: 5 });
    const pe = new PlanEntitlements(
      fakeDb({ createdAt: created, subscription, intents }) as unknown as PrismaService,
      new FixedClock(at("2027-03-01T00:00:00Z")),
    );
    await expect(pe.get("org-1")).resolves.toMatchObject({
      limits: { members: seatCount("team", 5) },
    });
  });

  it("countSeatsInUse counts only pending invitations not expired", async () => {
    const db = fakeDb({ createdAt: created, subscription: null });
    await countSeatsInUse(db as unknown as Prisma.TransactionClient, "org-1");
    expect(db.calls.length).toBeGreaterThan(0);
    const sql = db.calls[0];
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("\"expiresAt\" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')");
    expect(sql).not.toContain("org-1");
  });
});


describe("rows that must not grant access", () => {
  const created = at("2026-01-01T00:00:00Z");
  const now = at("2027-03-01T00:00:00Z");
  const future = at("2027-06-01T00:00:00Z");

  it("rejects an unknown provider", () => {
    expect(() => resolveState({ createdAt: created }, sub({ provider: "other" }), now)).toThrow();
  });

  it("rejects a paused or canceled grant, a standard grant and a grant without an end", () => {
    const grant = { provider: "grant", currentPeriodEnd: future };
    expect(() => resolveState({ createdAt: created }, sub({ ...grant, status: "paused" }), now)).toThrow();
    expect(() => resolveState({ createdAt: created }, sub({ ...grant, status: "canceled" }), now)).toThrow();
    expect(() => resolveState({ createdAt: created }, sub({ ...grant, plan: "standard" }), now)).toThrow();
    expect(() => resolveState({ createdAt: created }, sub({ provider: "grant", currentPeriodEnd: null }), now)).toThrow();
  });

  it("rejects a trialing row with a future period", () => {
    expect(() => resolveState({ createdAt: created }, sub({ status: "trialing", currentPeriodEnd: future }), now)).toThrow();
  });

  it("gives a canceled row without a recorded period end no access", () => {
    const state = resolveState({ createdAt: created }, sub({ status: "canceled", currentPeriodEnd: null, providerUpdatedAt: future }), now);
    expect(state.kind).toBe("expired");
  });
});

describe("seat counts and lookup failures", () => {
  const created = at("2026-01-01T00:00:00Z");
  const now = at("2027-03-01T00:00:00Z");

  it("rejects a negative or fractional extra seat count", () => {
    expect(() => resolveState({ createdAt: created }, sub({ extraSeats: -2 }), now)).toThrow();
    expect(() => resolveState({ createdAt: created }, sub({ extraSeats: 1.5 }), now)).toThrow();
  });

  it("maps a failed lookup inside assert to a 503", async () => {
    const broken = fakeDb({ createdAt: created, subscription: null });
    broken.organization.findUnique = async () => {
      throw new Error("database down");
    };
    const entitlements = new PlanEntitlements(broken as unknown as PrismaService, new FixedClock(now));
    await expectApiError(entitlements.assert("org-1", "members.invite"), "ACCESS_CHECK_UNAVAILABLE");
    await expectApiError(entitlements.assert("org-1", "share.password"), "ACCESS_CHECK_UNAVAILABLE");
  });
});
