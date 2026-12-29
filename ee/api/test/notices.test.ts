import { describe, expect, it } from "vitest";
import { scheduledNotices, latestDueNotice, buildNotice, type NoticeKind } from "../src/billing/notices.js";
import { resolveState, addDays, type SubscriptionRow } from "../src/billing/plan-entitlements.js";

const at = (iso: string): Date => new Date(iso);

const sub = (overrides: Partial<SubscriptionRow> = {}) =>
  ({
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
  }) as SubscriptionRow;

const latest = (created: Date, subscription: SubscriptionRow | null, now: Date) =>
  latestDueNotice(scheduledNotices(resolveState({ createdAt: created }, subscription, now), subscription), now)?.kind ?? null;

describe("scheduledNotices", () => {
  it("trial", () => {
    const created = at("2027-01-01T00:00:00Z");
    const none: SubscriptionRow | null = null;
    expect(latest(created, none, addDays(created, 0))).toBeNull();
    expect(latest(created, none, addDays(created, 10))).toBeNull();
    expect(latest(created, none, addDays(created, 10.99))).toBeNull();
    expect(latest(created, none, addDays(created, 11))).toBe("trial_ending");
    expect(latest(created, none, addDays(created, 13))).toBe("trial_ending");
    expect(latest(created, none, addDays(created, 14))).toBe("access_ended");
    expect(latest(created, none, addDays(created, 36))).toBe("access_ended");
    expect(latest(created, none, addDays(created, 37))).toBe("deletion_7d");
    expect(latest(created, none, addDays(created, 42))).toBe("deletion_7d");
    expect(latest(created, none, addDays(created, 43))).toBe("deletion_1d");
    expect(latest(created, none, addDays(created, 44))).toBe("deletion_1d");

    const notices = scheduledNotices(resolveState({ createdAt: created }, none, addDays(created, 0)), none);
    expect(notices.map((n) => n.kind)).toEqual(["trial_ending", "access_ended", "deletion_7d", "deletion_1d"]);
    for (const notice of notices) {
      expect(notice.periodEndsAt.getTime()).toBe(addDays(created, 14).getTime());
    }
  });

  it("grant", () => {
    const created = at("2026-06-01T00:00:00Z");
    const grant = sub({ provider: "grant", currentPeriodEnd: at("2027-12-13T00:00:00Z") });
    expect(latest(created, grant, at("2027-11-12T23:59:59Z"))).toBeNull();
    expect(latest(created, grant, at("2027-11-13T00:00:00Z"))).toBe("grant_ending_30d");
    expect(latest(created, grant, at("2027-12-06T00:00:00Z"))).toBe("grant_ending_7d");
    expect(latest(created, grant, at("2027-12-13T00:00:00Z"))).toBe("access_ended");
    expect(latest(created, grant, at("2028-01-05T00:00:00Z"))).toBe("deletion_7d");
    expect(latest(created, grant, at("2028-01-11T00:00:00Z"))).toBe("deletion_1d");
  });

  it("paid", () => {
    const created = at("2027-01-01T00:00:00Z");
    const active = sub({});
    expect(scheduledNotices(resolveState({ createdAt: created }, active, at("2027-01-02T00:00:00Z")), active)).toEqual([]);
    expect(latest(created, active, at("2027-01-02T00:00:00Z"))).toBeNull();

    const canceled = sub({ status: "canceled", currentPeriodEnd: at("2027-02-01T00:00:00Z"), verifiedPaidThrough: at("2027-02-01T00:00:00Z") });
    expect(latest(created, canceled, at("2027-02-02T00:00:00Z"))).toBe("access_ended");
    expect(latest(created, canceled, at("2027-02-25T00:00:00Z"))).toBe("deletion_7d");
    expect(latest(created, canceled, at("2027-03-02T00:00:00Z"))).toBe("deletion_1d");
  });

  it("latestDueNotice skips earlier notices", () => {
    const created = at("2027-01-01T00:00:00Z");
    expect(latest(created, null, addDays(created, 40))).toBe("deletion_7d");
  });
});

describe("buildNotice", () => {
  it("covers all kinds", () => {
    const kinds: NoticeKind[] = ["trial_ending", "grant_ending_30d", "grant_ending_7d", "access_ended", "deletion_7d", "deletion_1d"];
    const endsAt = at("2027-02-01T00:00:00Z");
    const deletesAt = at("2027-03-03T00:00:00Z");
    const billingUrl = "https://billing.example.com/org";
    for (const kind of kinds) {
      const notice = buildNotice(kind, { organizationName: "Acme Corp", endsAt, deletesAt, billingUrl });
      const day = (kind === "deletion_7d" || kind === "deletion_1d" ? deletesAt : endsAt).toISOString().slice(0, 10);
      expect(notice.subject).not.toContain("\n");
      expect(notice.text).toContain(billingUrl);
      expect(notice.text).toContain(day);
      if (kind === "access_ended" || kind === "deletion_7d" || kind === "deletion_1d") {
        expect(notice.text).toContain("projects");
        expect(notice.html).toContain("projects");
      }
      if (kind === "deletion_7d" || kind === "deletion_1d") {
        expect(notice.subject).toContain("projects");
      }
    }
  });

  it("handles messy names and escaping", () => {
    const endsAt = at("2027-02-01T00:00:00Z");
    const deletesAt = at("2027-03-03T00:00:00Z");
    const billingUrl = "https://billing.example.com/org";
    const messy = buildNotice("trial_ending", { organizationName: "Acme\nCorp <b>x</b>", endsAt, deletesAt, billingUrl });
    expect(messy.subject).not.toContain("\n");
    expect(messy.html).toContain("&lt;b&gt;");
    expect(messy.html).not.toContain("<b>");

    const empty = buildNotice("trial_ending", { organizationName: "   ", endsAt, deletesAt, billingUrl });
    expect(empty.subject).toContain("your organization");
  });

  it("cuts long names and shows both dates for access_ended", () => {
    const endsAt = at("2027-02-01T00:00:00Z");
    const deletesAt = at("2027-03-03T00:00:00Z");
    const billingUrl = "https://billing.example.com/org";
    const long = buildNotice("deletion_7d", { organizationName: "x".repeat(200), endsAt, deletesAt, billingUrl });
    expect(long.subject).toBe("x".repeat(80) + ": artifacts and projects will be deleted from 2027-03-03 00:00:00 UTC");

    const access = buildNotice("access_ended", { organizationName: "Acme Corp", endsAt, deletesAt, billingUrl });
    expect(access.text).toContain(endsAt.toISOString().slice(0, 10));
    expect(access.text).toContain(deletesAt.toISOString().slice(0, 10));
    expect(access.text).toContain("projects");
  });
});
