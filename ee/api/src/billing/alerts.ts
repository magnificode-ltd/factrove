// Operational alerts for the Cloud team, sent as email to BILLING_ALERT_EMAIL
// through core's EMAIL_SENDER. The same condition for the same subject is sent
// at most once per 24 hours per process. Alerts carry ids and counts only.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { EMAIL_SENDER, type EmailSender } from "@factrove/api/dist/mail/email-sender.js";
import { CLOCK, type Clock } from "./clock.js";

export const BILLING_ALERT_EMAIL = Symbol("BILLING_ALERT_EMAIL");

export const ALERT_DEDUPE_MS = 24 * 60 * 60 * 1000;

export type AlertDetails = Record<string, string | number>;

const SINGLE_MAILBOX = /^[^\s<>(),;:"@]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,200}$/;

export function readAlertEmail(env: Record<string, string | undefined>): string | null {
  const value = env.BILLING_ALERT_EMAIL?.trim();
  // One plain mailbox only: a list or a display name could reach more recipients.
  return value && SINGLE_MAILBOX.test(value) ? value : null;
}

export function safeToken(value: string): string {
  return SAFE_TOKEN.test(value) ? value : "[omitted]";
}

export function formatAlert(condition: string, subjectId: string, details: AlertDetails): { subject: string; text: string } {
  const c = safeToken(condition);
  const s = safeToken(subjectId);
  const lines = ["Condition: " + c, "Subject: " + s];
  for (const [key, value] of Object.entries(details)) {
    if (!SAFE_TOKEN.test(key)) continue;
    if (typeof value === "number") {
      lines.push(key + ": " + (Number.isFinite(value) ? String(value) : "[omitted]"));
    } else {
      lines.push(key + ": " + safeToken(value));
    }
  }
  return { subject: "Factrove alert: " + c, text: lines.join("\n") + "\n" };
}

@Injectable()
export class BillingAlerts {
  private readonly logger = new Logger("BillingAlerts");
  private readonly lastSent = new Map<string, number>();

  constructor(
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(BILLING_ALERT_EMAIL) private readonly to: string | null,
  ) {}

  async send(condition: string, subjectId: string, details: AlertDetails = {}): Promise<boolean> {
    const { subject, text } = formatAlert(condition, subjectId, details);
    const key = safeToken(condition) + "|" + safeToken(subjectId);
    const now = this.clock.now().getTime();
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < ALERT_DEDUPE_MS) return false;
    for (const [oldKey, at] of this.lastSent) {
      if (now - at >= ALERT_DEDUPE_MS) this.lastSent.delete(oldKey);
    }
    this.lastSent.set(key, now);
    if (this.to === null) {
      this.logger.warn("Alert " + safeToken(condition) + " for " + safeToken(subjectId) + " not sent: BILLING_ALERT_EMAIL is not set.");
      return false;
    }
    try {
      await this.email.send({ to: this.to, subject, text, html: "<pre>" + escapeHtml(text) + "</pre>", purpose: "Alert email" });
      return true;
    } catch {
      this.lastSent.delete(key);
      this.logger.error("Alert " + safeToken(condition) + " for " + safeToken(subjectId) + " failed to send.");
      return false;
    }
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
