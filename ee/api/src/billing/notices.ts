import { addDays, type OrganizationState, type SubscriptionRow } from "./plan-entitlements.js";
import { DELETE_AFTER_DAYS } from "./plans.js";

export const NOTICE_KINDS = ["trial_ending", "grant_ending_30d", "grant_ending_7d", "access_ended", "deletion_7d", "deletion_1d"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
export type ScheduledNotice = { kind: NoticeKind; periodEndsAt: Date; dueAt: Date };

// The job runs about once a day, not at a fixed instant. Without this slack a run a few minutes early
// would put the final notice off until just before the purge, or past it.
const FINAL_NOTICE_SLACK_MS = 6 * 60 * 60 * 1000;

export function scheduledNotices(state: OrganizationState, subscription: Pick<SubscriptionRow, "provider"> | null): ScheduledNotice[] {
  const source = subscription === null ? "trial" : subscription.provider === "grant" ? "grant" : "paid";
  const endsAt = state.kind === "trial" ? state.endsAt : state.kind === "expired" ? state.endsAt : state.grantEndsAt;
  if (endsAt === null) return [];
  const deletesAt = state.kind === "expired" ? state.deletesAt : addDays(endsAt, DELETE_AFTER_DAYS);

  const kinds: NoticeKind[] =
    source === "trial"
      ? ["trial_ending", "access_ended", "deletion_7d", "deletion_1d"]
      : source === "grant"
        ? ["grant_ending_30d", "grant_ending_7d", "access_ended", "deletion_7d", "deletion_1d"]
        : state.kind === "expired"
          ? ["access_ended", "deletion_7d", "deletion_1d"]
          : [];

  const dueAt: Record<NoticeKind, Date> = {
    trial_ending: addDays(endsAt, -3),
    grant_ending_30d: addDays(endsAt, -30),
    grant_ending_7d: addDays(endsAt, -7),
    access_ended: endsAt,
    deletion_7d: addDays(deletesAt, -7),
    deletion_1d: new Date(addDays(deletesAt, -1).getTime() - FINAL_NOTICE_SLACK_MS),
  };

  return kinds.map((kind) => ({ kind, periodEndsAt: endsAt, dueAt: dueAt[kind] }));
}

export function latestDueNotice(notices: ScheduledNotice[], now: Date): ScheduledNotice | null {
  let best: ScheduledNotice | null = null;
  for (const notice of notices) {
    if (notice.dueAt.getTime() <= now.getTime()) {
      if (best === null || notice.dueAt.getTime() >= best.dueAt.getTime()) {
        best = notice;
      }
    }
  }
  return best;
}

export type NoticeContext = { organizationName: string; endsAt: Date; deletesAt: Date; billingUrl: string };

export function buildNotice(kind: NoticeKind, context: NoticeContext): { subject: string; text: string; html: string } {
  const name = cleanName(context.organizationName);
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const stamp = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ") + " UTC";

  let subject: string;
  let body: string;
  switch (kind) {
    case "trial_ending":
      subject = "The free trial of " + name + " ends in 3 days";
      body = "The free trial of " + name + " on Factrove ends on " + day(context.endsAt) + " (UTC). Choose a plan to keep access.";
      break;
    case "grant_ending_30d":
      subject = "Free Team access for " + name + " ends in 30 days";
      body = "Free Team access for " + name + " ends on " + day(context.endsAt) + " (UTC). Choose a plan to keep access.";
      break;
    case "grant_ending_7d":
      subject = "Free Team access for " + name + " ends in 7 days";
      body = "Free Team access for " + name + " ends on " + day(context.endsAt) + " (UTC). Choose a plan to keep access.";
      break;
    case "access_ended":
      subject = "Access to " + name + " has ended";
      body = "Access to " + name + " ended on " + day(context.endsAt) + " (UTC). Your artifacts, stored files, and projects are kept until " + stamp(context.deletesAt) + " and then deleted. Choose a plan to restore access at once.";
      break;
    case "deletion_7d":
      subject = name + ": artifacts and projects will be deleted from " + stamp(context.deletesAt);
      body = "The artifacts, stored files, and projects of " + name + " will be deleted from " + stamp(context.deletesAt) + " (the earliest deletion time) unless you choose a plan.";
      break;
    case "deletion_1d":
      subject = name + ": artifacts and projects will be deleted from " + stamp(context.deletesAt);
      body = "The artifacts, stored files, and projects of " + name + " will be deleted from " + stamp(context.deletesAt) + " (the earliest deletion time) unless you choose a plan. This is the final notice.";
      break;
  }

  const text = body + "\n\nChoose a plan: " + context.billingUrl + "\n";
  const html = "<p>" + escapeHtml(body) + "</p><p><a href=\"" + escapeHtml(context.billingUrl) + "\">Choose a plan</a></p>";
  return { subject, text, html };
}

function cleanName(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += (code >= 0x0000 && code <= 0x001f) || (code >= 0x007f && code <= 0x009f) ? " " : value[i];
  }
  out = out.replace(/\s+/g, " ").trim().slice(0, 80);
  return out.length === 0 ? "your organization" : out;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
