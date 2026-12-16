// Operational alerts for the Cloud team, sent as email to BILLING_ALERT_EMAIL
// through core's EMAIL_SENDER. The same condition for the same subject is sent
// at most once per 24 hours per process. Alerts carry ids and counts only.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { EMAIL_SENDER, type EmailSender } from "@factrove/api/dist/mail/email-sender.js";
import { CLOCK, type Clock } from "./clock.js";

export const BILLING_ALERT_EMAIL = Symbol("BILLING_ALERT_EMAIL");

export const ALERT_DEDUPE_MS = 24 * 60 * 60 * 1000;

// Only these fields can appear in an alert: one organization id and counts.
export const ALERT_COUNT_KEYS = ["organizations", "artifacts", "kept", "deleted", "cap", "count"] as const;
export type AlertDetails = { organizationId?: string } & Partial<Record<(typeof ALERT_COUNT_KEYS)[number], number>>;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONDITION_PATTERN = /^[a-z][a-z0-9_.]{0,60}$/;
const SINGLE_MAILBOX = /^[^\s<>(),;:"@]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

export function readAlertEmail(env: Record<string, string | undefined>): string | null {
  const value = env.BILLING_ALERT_EMAIL?.trim();
  // One plain mailbox only: a list or a display name could reach more recipients.
  return value && SINGLE_MAILBOX.test(value) ? value : null;
}

export function safeCondition(value: string): string {
  return CONDITION_PATTERN.test(value) ? value : "[omitted]";
}

export function safeId(value: string): string {
  return ID_PATTERN.test(value) ? value : "[omitted]";
}

export function formatAlert(condition: string, subjectId: string, details: AlertDetails): { subject: string; text: string } {
  const c = safeCondition(condition);
  const lines = ["Condition: " + c, "Subject: " + safeId(subjectId)];
  if (details.organizationId !== undefined) {
    lines.push("organizationId: " + safeId(details.organizationId));
  }
  for (const key of ALERT_COUNT_KEYS) {
    const value = details[key];
    if (value !== undefined) {
      lines.push(key + ": " + (Number.isSafeInteger(value) && value >= 0 ? String(value) : "[omitted]"));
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
    const key = safeCondition(condition) + "|" + safeId(subjectId);
    const now = this.clock.now().getTime();
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < ALERT_DEDUPE_MS) return false;
    for (const [oldKey, at] of this.lastSent) {
      if (now - at >= ALERT_DEDUPE_MS) this.lastSent.delete(oldKey);
    }
    this.lastSent.set(key, now);
    if (this.to === null) {
      this.logger.warn("Alert " + safeCondition(condition) + " for " + safeId(subjectId) + " not sent: BILLING_ALERT_EMAIL is not set.");
      return false;
    }
    try {
      await this.email.send({ to: this.to, subject, text, html: "<pre>" + escapeHtml(text) + "</pre>", purpose: "Alert email" });
      return true;
    } catch {
      this.lastSent.delete(key);
      this.logger.error("Alert " + safeCondition(condition) + " for " + safeId(subjectId) + " failed to send.");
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
