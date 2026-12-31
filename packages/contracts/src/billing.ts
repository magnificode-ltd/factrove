import { z } from "zod";

// Plan keys come from the server, not from a fixed enum.
export const billingPlanKeySchema = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z][a-z0-9_]*$/);

export const billingIntervalSchema = z.enum(["month", "year"]);

export const billingSubscriptionStatusSchema = z.enum(["trialing", "active", "past_due", "paused", "canceled"]);

export const billingChangeRequestSchema = z
  .object({
    plan: billingPlanKeySchema,
    interval: billingIntervalSchema,
    extraSeats: z.number().int().min(0).max(1000)
  })
  .strict();

export const createCheckoutSessionRequestSchema = billingChangeRequestSchema;
export const planChangePreviewRequestSchema = billingChangeRequestSchema;
export const changeSubscriptionRequestSchema = billingChangeRequestSchema;

// Used by checkout-sessions and portal-sessions, 201.
export const billingRedirectResponseSchema = z
  .object({
    url: z
      .string()
      .url()
      .max(2000)
      .refine(
        (value) => {
          try {
            const protocol = new URL(value).protocol;
            return protocol === "http:" || protocol === "https:";
          } catch {
            return false;
          }
        },
        { message: "Redirect URL must use the http or https scheme" }
      )
  })
  .strict();

export const planChangePreviewResponseSchema = z
  .object({
    amountDueNow: z.number().int(),
    nextRecurringTotal: z.number().int().optional(),
    creditToBalance: z.number().int().optional(),
    creditKind: z.enum(["balance", "proration"]).optional(),
    prorationCredit: z.number().int().optional(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    nextBilledAt: z.string().datetime().nullable()
  })
  .strict();

// 202; a later server event updates the row.
export const changeSubscriptionResponseSchema = z
  .object({
    status: z.literal("pending")
  })
  .strict();

export const billingSubscriptionSchema = z
  .object({
    plan: billingPlanKeySchema,
    interval: billingIntervalSchema,
    status: billingSubscriptionStatusSchema,
    extraSeats: z.number().int().min(0),
    currentPeriodEnd: z.string().datetime().nullable(),
    cancelAtPeriodEnd: z.boolean(),
    source: z.enum(["provider", "grant"])
  })
  .strict();

export const billingSubscriptionResponseSchema = z
  .object({
    subscription: billingSubscriptionSchema.nullable(),
    canManage: z.boolean(),
    // Present, and true, only for an owner while an unpaid checkout can be canceled.
    openCheckout: z.boolean().optional(),
    openCheckoutTransactionId: z.string().optional(),
    // Present when this subscription has a server-recorded completed checkout.
    completedCheckoutTransactionId: z.string().optional(),
    // Present when a payment recovery return is pending for this subscription.
    pendingRecoveryTransactionId: z.string().optional()
  })
  .strict();

// Minor units.
export const billingPriceSchema = z
  .object({
    amount: z.number().int().min(0),
    currency: z.string().regex(/^[A-Z]{3}$/)
  })
  .strict();

const PLAN_TEXT_MAX_LENGTH = 120;
const PLAN_FEATURES_MAX_COUNT = 20;

const plainText = (maxLength: number) =>
  z.string().min(1).max(maxLength).refine((value) => !/[\u0000-\u001F\u007F\u0080-\u009F]/.test(value), {
    message: "Must be plain text."
  });

export const offeredPlanSchema = z
  .object({
    key: billingPlanKeySchema,
    interval: billingIntervalSchema,
    description: plainText(PLAN_TEXT_MAX_LENGTH).optional(),
    features: z.array(plainText(PLAN_TEXT_MAX_LENGTH)).max(PLAN_FEATURES_MAX_COUNT).optional(),
    includedSeats: z.number().int().min(1),
    allowsExtraSeats: z.boolean(),
    price: billingPriceSchema,
    extraSeatPrice: billingPriceSchema.nullable()
  })
  .strict();

export const offeredPlansResponseSchema = z
  .object({
    plans: z.array(offeredPlanSchema).max(50)
  })
  .strict();

// Public client-side token for the pay page; never a server secret.
export const checkoutConfigResponseSchema = z
  .object({
    environment: z.enum(["sandbox", "production"]),
    clientToken: z.string().min(1).max(200)
  })
  .strict();

// Classifies a pay-page transaction for the caller's current organization.
export const billingPayTransactionResponseSchema = z
  .object({
    kind: z.enum(["purchase", "recovery"]),
    confirmed: z.boolean().optional(),
    settled: z.boolean().optional(),
  })
  .strict();

export type BillingPlanKey = z.infer<typeof billingPlanKeySchema>;
export type BillingInterval = z.infer<typeof billingIntervalSchema>;
export type BillingSubscriptionStatus = z.infer<typeof billingSubscriptionStatusSchema>;
export type BillingPayTransactionResponse = z.infer<typeof billingPayTransactionResponseSchema>;
export type BillingChangeRequest = z.infer<typeof billingChangeRequestSchema>;
export type BillingRedirectResponse = z.infer<typeof billingRedirectResponseSchema>;
export type PlanChangePreviewResponse = z.infer<typeof planChangePreviewResponseSchema>;
export type ChangeSubscriptionResponse = z.infer<typeof changeSubscriptionResponseSchema>;
export type BillingSubscription = z.infer<typeof billingSubscriptionSchema>;
export type BillingSubscriptionResponse = z.infer<typeof billingSubscriptionResponseSchema>;
export type BillingPrice = z.infer<typeof billingPriceSchema>;
export type OfferedPlan = z.infer<typeof offeredPlanSchema>;
export type OfferedPlansResponse = z.infer<typeof offeredPlansResponseSchema>;
export type CheckoutConfigResponse = z.infer<typeof checkoutConfigResponseSchema>;
