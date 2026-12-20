import type { OutboundEmail } from "./email-sender.js";
import { escapeHtml, oneLine, renderBrandedEmail } from "./branded-email.js";

export const MEMBER_REMOVAL_RECIPIENT_PURPOSE = "Artifact transfer";
export const MEMBER_REMOVAL_NOTICE_PURPOSE = "Member removal";

const RECIPIENT_REASON = "You received this email because artifacts were transferred to you.";
const REMOVED_REASON = "You received this email because you were removed from an organization.";

export function buildMemberRemovalRecipientEmail(input: {
  email: string;
  ownerName: string;
  memberName: string;
  organizationName: string;
  artifactCount: number;
  supportEmail: string;
  siteUrl: string;
  logoUrl?: string | null;
}): OutboundEmail {
  const organizationName = label(input.organizationName, "an organization");
  const ownerName = label(input.ownerName, "An owner");
  const memberName = label(input.memberName, "A member");
  const count = artifactPhrase(input.artifactCount);
  const sentence = `${ownerName} removed ${memberName} from ${organizationName} and transferred ${count} to you.`;
  const subject = oneLine(`Artifacts transferred to you`);
  return branded({
    email: input.email,
    subject,
    sentences: [sentence],
    purpose: MEMBER_REMOVAL_RECIPIENT_PURPOSE,
    reason: RECIPIENT_REASON,
    supportEmail: input.supportEmail,
    siteUrl: input.siteUrl,
    logoUrl: input.logoUrl,
  });
}

export function buildMemberRemovalNoticeEmail(input: {
  email: string;
  organizationName: string;
  artifactCount: number;
  action: "transfer" | "delete";
  recipientName: string;
  supportEmail: string;
  siteUrl: string;
  logoUrl?: string | null;
}): OutboundEmail {
  const organizationName = label(input.organizationName, "the organization");
  const sentences = [`You were removed from ${organizationName}.`];
  if (input.artifactCount > 0 && input.action === "transfer") {
    const recipientName = label(input.recipientName, "another member");
    sentences.push(`${possessiveArtifactSentence(input.artifactCount)} transferred to ${recipientName}.`);
  }
  if (input.artifactCount > 0 && input.action === "delete") {
    sentences.push(`${possessiveArtifactSentence(input.artifactCount)} deleted.`);
  }
  const subject = oneLine(`You were removed from ${organizationName}`);
  return branded({
    email: input.email,
    subject,
    sentences,
    purpose: MEMBER_REMOVAL_NOTICE_PURPOSE,
    reason: REMOVED_REASON,
    supportEmail: input.supportEmail,
    siteUrl: input.siteUrl,
    logoUrl: input.logoUrl,
  });
}

function branded(input: {
  email: string;
  subject: string;
  sentences: readonly string[];
  purpose: string;
  reason: string;
  supportEmail: string;
  siteUrl: string;
  logoUrl?: string | null;
}): OutboundEmail {
  const email = input.email.trim();
  const supportEmail = input.supportEmail.trim();
  const siteUrl = input.siteUrl.trim();
  const logoUrl = input.logoUrl?.trim() ?? "";
  const text = [
    input.subject,
    "",
    ...input.sentences,
    "",
    "Open Factrove:",
    siteUrl,
    "",
    input.reason,
    `Contact ${supportEmail} if you need help.`,
    `Factrove: ${siteUrl}`,
  ].join("\n");
  const bodyHtml = input.sentences.map((sentence) => escapeHtml(sentence)).join("<br>");
  return {
    to: email,
    subject: input.subject,
    purpose: input.purpose,
    html: renderBrandedEmail({
      subject: input.subject,
      title: input.subject,
      preheaderHtml: escapeHtml(input.sentences[0] ?? input.subject),
      bodyHtml,
      actionLabel: "Open Factrove",
      actionUrl: siteUrl,
      supportEmail,
      siteUrl,
      logoUrl,
      reason: input.reason,
    }),
    text,
  };
}

function label(value: string, fallback: string): string {
  const line = oneLine(value);
  return line.length > 0 ? line : fallback;
}

function artifactPhrase(count: number): string {
  return `${count} ${count === 1 ? "artifact" : "artifacts"}`;
}

function possessiveArtifactSentence(count: number): string {
  if (count === 1) {
    return "Your 1 artifact was";
  }
  return `Your ${count} artifacts were`;
}
