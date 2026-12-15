import "reflect-metadata";
import { describe, expect, it } from "vitest";
import type { EmailSender, OutboundEmail } from "@factrove/api/dist/mail/email-sender.js";
import { BillingAlerts, readAlertEmail } from "../src/billing/alerts.js";

const messages: OutboundEmail[] = [];
let shouldThrow = false;
const sender = {
  async send(message: OutboundEmail) {
    if (shouldThrow) throw new Error("boom");
    messages.push(message);
  },
} as EmailSender;

class FixedClock {
  current: Date;
  constructor(current: Date) {
    this.current = current;
  }
  now(): Date {
    return this.current;
  }
}

describe("BillingAlerts", () => {
  it("sends one email with the configured subject, purpose and text", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const alerts = new BillingAlerts(sender, clock, "ops@example.com");
    const sent = await alerts.send("purge.skipped", "org_1", { organizations: 3 });
    expect(sent).toBe(true);
    expect(messages).toHaveLength(1);
    const message = messages[0];
    expect(message.to).toBe("ops@example.com");
    expect(message.subject).toBe("Factrove alert: purge.skipped");
    expect(message.purpose).toBe("Alert email");
    expect(message.text).toContain("Condition: purge.skipped");
    expect(message.text).toContain("Subject: org_1");
    expect(message.text).toContain("organizations: 3");
  });

  it("deduplicates the same condition and subject within 24 hours", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const alerts = new BillingAlerts(sender, clock, "ops@example.com");
    expect(await alerts.send("purge.skipped", "org_1", { organizations: 3 })).toBe(true);
    expect(messages).toHaveLength(1);
    clock.current = new Date("2026-01-01T23:59:00Z");
    expect(await alerts.send("purge.skipped", "org_1", { organizations: 3 })).toBe(false);
    expect(messages).toHaveLength(1);
    clock.current = new Date("2026-01-02T00:00:00Z");
    expect(await alerts.send("purge.skipped", "org_1", { organizations: 3 })).toBe(true);
    expect(messages).toHaveLength(2);
  });

  it("sends a different subject or condition within the same window", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const alerts = new BillingAlerts(sender, clock, "ops@example.com");
    expect(await alerts.send("purge.skipped", "org_1", { organizations: 3 })).toBe(true);
    expect(messages).toHaveLength(1);
    clock.current = new Date("2026-01-01T12:00:00Z");
    expect(await alerts.send("purge.skipped", "org_2", { organizations: 3 })).toBe(true);
    expect(await alerts.send("purge.other", "org_1", { organizations: 3 })).toBe(true);
    expect(messages).toHaveLength(3);
  });

  it("keeps only an organization id and counts in the alert", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const alerts = new BillingAlerts(sender, clock, "ops@example.com");
    const sent = await alerts.send("purge.skipped", "org_1", {
      organizationId: "a@b.com",
      organizations: 2,
      artifacts: Number.NaN,
      kept: -1,
      deleted: 1.5,
      email: "a@b.com",
      note: "has spaces",
    } as never);
    expect(sent).toBe(true);
    const text = messages[0].text;
    expect(text).toContain("organizationId: [omitted]");
    expect(text).toContain("organizations: 2");
    expect(text).toContain("artifacts: [omitted]");
    expect(text).toContain("kept: [omitted]");
    expect(text).toContain("deleted: [omitted]");
    expect(text).not.toContain("a@b.com");
    expect(text).not.toContain("has spaces");
    expect(text).not.toContain("note");
  });

  it("omits a subject that is not an id", async () => {
    messages.length = 0;
    const alerts = new BillingAlerts(sender, new FixedClock(new Date("2026-01-01T00:00:00Z")), "ops@example.com");
    await alerts.send("purge.skipped", "token=abc.def", {});
    expect(messages[0].text).toContain("Subject: [omitted]");
  });

  it("sends nothing when the configured address is null", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const alerts = new BillingAlerts(sender, clock, null);
    const sent = await alerts.send("purge.skipped", "org_1", { organizations: 3 });
    expect(sent).toBe(false);
    expect(messages).toHaveLength(0);
  });

  it("resolves false and retries when the sender throws", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    shouldThrow = true;
    const alerts = new BillingAlerts(sender, clock, "ops@example.com");
    const sent = await alerts.send("purge.skipped", "org_1", { organizations: 3 });
    expect(sent).toBe(false);
    expect(messages).toHaveLength(0);
    shouldThrow = false;
    const retry = await alerts.send("purge.skipped", "org_1", { organizations: 3 });
    expect(retry).toBe(true);
    expect(messages).toHaveLength(1);
  });

  it("omits unsafe tokens in the subject and wraps html in a pre tag", async () => {
    messages.length = 0;
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const alerts = new BillingAlerts(sender, clock, "ops@example.com");
    const sent = await alerts.send("x<y", "org_1", {});
    expect(sent).toBe(true);
    const message = messages[0];
    expect(message.subject).toBe("Factrove alert: [omitted]");
    expect(message.text).not.toContain("x<y");
    expect(message.text).toContain("Subject: org_1");
    expect(message.html).not.toContain("x<y");
    expect(message.html.startsWith("<pre>")).toBe(true);
    expect(message.html.endsWith("</pre>")).toBe(true);
  });

  it("reads the BILLING_ALERT_EMAIL env value", () => {
    expect(readAlertEmail({ BILLING_ALERT_EMAIL: "  ops@example.com " })).toBe("ops@example.com");
    expect(readAlertEmail({})).toBeNull();
    expect(readAlertEmail({ BILLING_ALERT_EMAIL: "  " })).toBeNull();
  });

  it("accepts only a single plain mailbox", () => {
    for (const value of ["a@example.com, b@example.com", "Ops <ops@example.com>", "ops", "a@b", "ops@example..com", "a@example.com;b@example.com"]) {
      expect(readAlertEmail({ BILLING_ALERT_EMAIL: value })).toBeNull();
    }
  });
});
