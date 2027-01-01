import type { OutboundEmail } from "./email-sender.js";
import { escapeHtml, oneLine, renderBrandedEmail } from "./branded-email.js";
import { formatInvitationExpiry } from "./organization-invite-email.js";

export const API_KEY_SHORTENED_PURPOSE = "API key expiry change";

const SUBJECT = "Your API key expiry changed";
const REASON = "You received this email because you created API keys whose expiry changed.";

export type ApiKeyShortenedMessage = {
  email: string;
  organizationName: string;
  keyNames: readonly string[];
  maxDays: number;
  expiresAt: Date;
  supportEmail: string;
  siteUrl: string;
  logoUrl?: string | null;
};

export function buildApiKeyShortenedEmail(input: ApiKeyShortenedMessage): OutboundEmail {
  const organizationName = oneLine(input.organizationName) || "your organization";
  const supportEmail = input.supportEmail.trim();
  const siteUrl = input.siteUrl.trim();
  const keysUrl = `${siteUrl.replace(/\/+$/, "")}/account/api-keys`;
  const sentences = [
    `An owner of ${organizationName} limited API keys to ${input.maxDays} days.`,
    `These keys you created now expire on ${formatInvitationExpiry(input.expiresAt)}:`,
    ...input.keyNames.map((name) => oneLine(name) || "API key"),
    "Create a new key and replace the old one before that date.",
  ];
  return {
    to: input.email.trim(),
    subject: SUBJECT,
    purpose: API_KEY_SHORTENED_PURPOSE,
    html: renderBrandedEmail({
      subject: SUBJECT,
      title: SUBJECT,
      preheaderHtml: escapeHtml(sentences[0] ?? SUBJECT),
      bodyHtml: sentences.map((sentence) => escapeHtml(sentence)).join("<br>"),
      actionLabel: "Open API keys",
      actionUrl: keysUrl,
      supportEmail,
      siteUrl,
      logoUrl: input.logoUrl?.trim() ?? "",
      reason: REASON,
    }),
    text: [
      SUBJECT,
      "",
      ...sentences,
      "",
      "Open API keys:",
      keysUrl,
      "",
      REASON,
      `Contact ${supportEmail} if you need help.`,
      `Factrove: ${siteUrl}`,
    ].join("\n"),
  };
}
