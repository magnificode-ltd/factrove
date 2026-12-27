import { z } from "zod";

// Capabilities a server may turn on or off. Storage is not listed until it is enforced.
export const ENTITLEMENT_FEATURES = ["share.password"] as const;
// Numeric caps. An omitted value, or null, means there is no cap.
export const ENTITLEMENT_LIMITS = ["members"] as const;
// Checks a caller can ask the server to make. members.invite counts members and pending invitations.
export const ENTITLEMENT_ACTIONS = ["members.invite", "share.password"] as const;

export const ENTITLEMENT_BANNER_TEXT_MAX_LENGTH = 280;
export const ENTITLEMENT_SHARE_NOTICE_MAX_LENGTH = 500;
export const ENTITLEMENT_PATH_MAX_LENGTH = 200;

export const entitlementFeatureSchema = z.enum(ENTITLEMENT_FEATURES);
export const entitlementLimitSchema = z.enum(ENTITLEMENT_LIMITS);
export const entitlementActionSchema = z.enum(ENTITLEMENT_ACTIONS);
export const entitlementStatusSchema = z.enum(["active", "suspended"]);

const plainText = (maxLength: number) =>
  z.string().min(1).max(maxLength).refine((value) => !/[\u0000-\u001F\u007F\u0080-\u009F]/.test(value), {
    message: "Must be plain text."
  });

// Percent-encoded slash or backslash, including a second encoding that still contains one.
const encodedSeparator = /%(?:2f|5c)/i;

// A same-origin path: one leading slash, no scheme, and no slash or backslash hiding in the encoding.
export function isSameOriginPath(value: string): boolean {
  if (hasEncodedSeparator(value) || !isSingleSlashPath(value)) {
    return false;
  }
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  return !hasEncodedSeparator(decoded) && isSingleSlashPath(decoded);
}

function hasEncodedSeparator(value: string): boolean {
  return encodedSeparator.test(value) || value.includes("\\");
}

function isSingleSlashPath(value: string): boolean {
  if (value.length < 1 || value.length > ENTITLEMENT_PATH_MAX_LENGTH) {
    return false;
  }
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
    return false;
  }
  if (value.includes("\\") || value.includes("://")) {
    return false;
  }
  return !/[\u0000-\u001F\u007F\s]/.test(value);
}

const sameOriginPathSchema = z.string().refine(isSameOriginPath, {
  message: "Must be a same-origin path."
});

export const entitlementLimitsSchema = z.object({
  members: z.number().int().nonnegative().nullable().optional()
});

export const entitlementFeaturesSchema = z.object({
  "share.password": z.boolean().optional()
});

export const entitlementSuspensionSchema = z.object({
  redirectTo: sameOriginPathSchema,
  shareNotice: plainText(ENTITLEMENT_SHARE_NOTICE_MAX_LENGTH)
});

export const entitlementBannerSchema = z.object({
  text: plainText(ENTITLEMENT_BANNER_TEXT_MAX_LENGTH),
  href: sameOriginPathSchema.optional(),
  // Shown instead of text and href to a caller who is not an owner. Never sent to clients.
  memberText: plainText(ENTITLEMENT_BANNER_TEXT_MAX_LENGTH).optional()
});

export const entitlementBillingSchema = z.object({
  enabled: z.boolean()
});

export const entitlementsSchema = z.object({
  status: entitlementStatusSchema,
  limits: entitlementLimitsSchema,
  features: entitlementFeaturesSchema.optional(),
  suspension: entitlementSuspensionSchema.optional(),
  banner: entitlementBannerSchema.nullable().optional(),
  billing: entitlementBillingSchema.optional()
});

export type EntitlementFeature = z.infer<typeof entitlementFeatureSchema>;
export type EntitlementLimit = z.infer<typeof entitlementLimitSchema>;
export type EntitlementAction = z.infer<typeof entitlementActionSchema>;
export type EntitlementStatus = z.infer<typeof entitlementStatusSchema>;
export type EntitlementLimits = z.infer<typeof entitlementLimitsSchema>;
export type EntitlementFeatures = z.infer<typeof entitlementFeaturesSchema>;
export type EntitlementSuspension = z.infer<typeof entitlementSuspensionSchema>;
export type EntitlementBanner = z.infer<typeof entitlementBannerSchema>;
export type EntitlementBilling = z.infer<typeof entitlementBillingSchema>;
export type EntitlementsResponse = z.infer<typeof entitlementsSchema>;
