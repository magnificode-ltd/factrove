import type { Prisma } from "@prisma/client";
import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Query, Req } from "@nestjs/common";
import {
  billingPayTransactionResponseSchema,
  billingRedirectResponseSchema,
  billingSubscriptionResponseSchema,
  changeSubscriptionRequestSchema,
  changeSubscriptionResponseSchema,
  checkoutConfigResponseSchema,
  createCheckoutSessionRequestSchema,
  offeredPlansResponseSchema,
  planChangePreviewRequestSchema,
  planChangePreviewResponseSchema,
} from "@factrove/contracts";
import { jsonBody } from "@factrove/api/dist/controllers/json-body.js";
import { ActorService, type ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { ApiErrorException, type ApiErrorCode } from "@factrove/api/dist/services/api-error.js";
import { BILLING_PROVIDER, type BillingProvider, type ChangePlanOptions, type CheckoutSessionResult, type CheckoutTransaction, type CustomerBindingResult, type SubscriptionLifecycle, type SubscriptionSnapshot, type TransactionDetails, type TransactionItem } from "./provider/billing-provider.js";
import { BillingAlerts } from "./alerts.js";
import { BillingRateLimiter } from "./billing-rate-limit.js";
import { CLOCK, type Clock } from "./clock.js";
import {
  hasCheckoutCustomerOwnership,
  hasVerifiedCustomerOwnership,
  recordServerCustomerOwnership,
} from "./customer-ownership.js";
import { BillingService, isKnownUnsentMarker, PENDING_CHANGE_SETTLE_MS } from "./billing.service.js";
import { countSeatsInUse } from "./plan-entitlements.js";
import { lockOrganization } from "./purge-port.js";
import { isPlanKey, planDisplay, plans, seatCount, type PlanKey } from "./plans.js";
import { CHECKOUT_EXPIRY_MS } from "./reconciliation.js";
import {
  CHECKOUT_INTENT_MISMATCH_CONDITION,
  CHECKOUT_INTENT_OPERATOR_STATE,
  CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
  CHECKOUT_INTENT_REFUSED_STATE,
  isHeldCheckoutIntent,
  CHECKOUT_SEND_DEADLINE_MS,
  checkoutAttemptTransactionId,
  checkoutSubscriptionLifecycle,
  commitCreatingAttemptResolution,
  isCheckoutAttemptTransactionId,
  isHistoricalSubscriptionWitnessTransactionId,
  markCreatingAttemptDispatched,
  markCreatingAttemptSendRefused,
  resolveCreatingAttempt,
  updateCreatingAttempt,
  type CreatingAttempt,
} from "./checkout-intents.js";

type JsonRequest = {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type ChangeRequest = {
  plan: PlanKey;
  interval: "month" | "year";
  extraSeats: number;
};

type PendingMarker = {
  pendingOperationId: string;
  pendingDispatchDeadlineAt: Date | null;
  pendingDispatchMayHaveSent: boolean;
  pendingSettledAt: Date | null;
  pendingSeatLimit: number;
  pendingSeatLimitAt: Date;
  pendingPlan: string | null;
  pendingInterval: string | null;
  pendingExtraSeats: number | null;
};

type HeldPendingChange = {
  providerSubscriptionId: string;
  marker: PendingMarker;
};

type StoredTerms = { plan: string; interval: string; extraSeats: number };

type StoredState = StoredTerms & {
  providerSubscriptionId: string | null;
  providerUpdatedAt: Date;
  status: string;
  pendingSeatLimit: number | null;
  pendingOperationId: string | null;
  pendingSeatLimitAt: Date | null;
};

const STORED_STATE_SELECT = {
  providerSubscriptionId: true,
  providerUpdatedAt: true,
  plan: true,
  interval: true,
  extraSeats: true,
  status: true,
  pendingSeatLimit: true,
  pendingOperationId: true,
  pendingSeatLimitAt: true,
} as const;

function storedState(row: StoredState): StoredState {
  return {
    ...row,
    pendingSeatLimit: row.pendingSeatLimit ?? null,
    pendingOperationId: row.pendingOperationId ?? null,
    pendingSeatLimitAt: row.pendingSeatLimitAt ?? null,
  };
}

function sameMarker(a: StoredState, b: StoredState): boolean {
  return a.pendingOperationId === b.pendingOperationId &&
    a.pendingSeatLimitAt?.getTime() === b.pendingSeatLimitAt?.getTime();
}

function sameTerms(a: StoredTerms, b: StoredTerms): boolean {
  return a.plan === b.plan && a.interval === b.interval && a.extraSeats === b.extraSeats;
}

type ProviderSubscription = {
  providerSubscriptionId: string;
  providerCustomerId: string | null;
  plan: string;
  interval: "month" | "year";
  extraSeats: number;
};

type CheckoutOutcome =
  | { result: "redirect"; url: string }
  | { result: "subscription_exists" }
  | { result: "provider_error" }
  | { result: "seats_full" }
  | { result: "purge_claimed" }
  // What the attempt read changed while it was talking to the provider.
  | { result: "stale" };

type CheckoutAttemptCreated = {
  result: "attempt";
  intentId: string;
  providerTransactionId: string;
};

type CheckoutOwner = { organizationId: string; email: string };

type CheckoutState = {
  row: {
    provider: string;
    status: string;
    providerSubscriptionId: string | null;
    providerCustomerId: string | null;
  } | null;
  intents: Array<{
    id: string;
    providerTransactionId: string;
    providerSubscriptionId: string | null;
    providerCustomerId: string | null;
    plan: string;
    interval: string;
    extraSeats: number;
    status: string;
    createdAt: Date;
  }>;
};

type CancelProviderOutcome = "canceled" | "subscription_exists" | "provider_error";
type CancelCheckoutOutcome = CancelProviderOutcome | "checkout_not_found";

type BillingErrorCode =
  | ApiErrorCode
  | "BILLING_NOT_CONFIGURED"
  | "PLAN_CHANGE_IN_PROGRESS"
  | "SUBSCRIPTION_EXISTS"
  | "SUBSCRIPTION_NOT_FOUND"
  | "BILLING_CUSTOMER_SHARED"
  | "BILLING_CUSTOMER_HISTORY_UNVERIFIED"
  | "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING"
  | "BILLING_HISTORY_AUDIT_IN_PROGRESS"
  | "CHECKOUT_NOT_FOUND"
  | "PROVIDER_ERROR";

const INVALID_REQUEST_MESSAGE = "The request body is invalid.";
const SESSION_MESSAGE = "Billing requires a browser session.";
const OWNER_MESSAGE = "Only an owner can manage billing.";
const NOT_CONFIGURED_MESSAGE = "Billing is not configured.";
const SUBSCRIPTION_EXISTS_MESSAGE = "The organization already has an active subscription.";
const SUBSCRIPTION_NOT_FOUND_MESSAGE = "No active subscription was found.";
const CHECKOUT_NOT_FOUND_MESSAGE = "No open checkout was found for that transaction.";
const INVALID_CHECKOUT_TRANSACTION_MESSAGE = "The checkout transaction id is invalid.";
const PREVIOUS_PLAN_CHANGE_MESSAGE = "A previous subscription change is still being applied. Try again in about 15 minutes.";
const SUBSCRIPTION_CHANGED_MESSAGE = "The subscription has changed. Review it and try again.";
const SEATS_FULL_MESSAGE = "This change does not include enough seats for the organization.";
const PROVIDER_ERROR_MESSAGE = "Billing provider request failed. Try again.";
const CUSTOMER_PROVISIONING_RECOVERY_PENDING_MESSAGE =
  "Paddle customer setup recovery is pending. Verify and attach the existing Paddle customer or close the unsent checkout attempt, then retry.";
const EMAIL_VERIFICATION_REQUIRED_MESSAGE = "Verify your email address before starting checkout.";

function billingError(status: number, code: BillingErrorCode, message: string): ApiErrorException {
  return new ApiErrorException(status, code as ApiErrorCode, message);
}

function invalidRequest(): ApiErrorException {
  return new ApiErrorException(400, "INVALID_REQUEST", INVALID_REQUEST_MESSAGE);
}

function providerError(): ApiErrorException {
  return billingError(502, "PROVIDER_ERROR", PROVIDER_ERROR_MESSAGE);
}

// True when the provider answered that it did not and will not apply the request: any 4xx,
// including 409 and 429. A 408 can come from a proxy that already passed the request on, and
// timeouts and 5xx are unknown too; those keep the pending marker.
function isDefinitiveProviderRejection(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

// A deadline error from the adapter is raised before the request starts, so the PATCH was never
// sent. Errors from the request itself (timeouts, network failures, 5xx) may have reached the
// provider and remain unresolved.
function isKnownUnsentProviderError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { requestNotSent?: unknown };
  return candidate.requestNotSent === true;
}

function isCustomerBindingConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { code?: unknown }).code === "customer_email_conflict";
}

function isCustomerProvisioningUnresolved(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { customerProvisioningUnresolved?: unknown }).customerProvisioningUnresolved === true;
}

function customerProvisioningUnresolved(error: ApiErrorException): ApiErrorException {
  return Object.assign(error, { customerProvisioningUnresolved: true });
}

const CHECKOUT_TRANSACTION_ID_PATTERN = /^txn_[a-z0-9]{26}$/;
const CHECKOUT_ATTEMPTS = 2;
// An older checkout is replaced, not reused, so expiry cannot cancel it just after the buyer reopens it.
const CHECKOUT_REUSE_MS = CHECKOUT_EXPIRY_MS - 60 * 60 * 1000;

function hasLiveSubscription(row: { provider: string; status: string } | null): boolean {
  return (
    row !== null &&
    row.provider !== "grant" &&
    (
      row.status === "active" ||
      row.status === "trialing" ||
      row.status === "past_due" ||
      row.status === "paused"
    )
  );
}

// Eligible recovery origins for pay-page lookups. Confirmation also accepts already
// settled automatic renewals, which stay closed as reopenable checkout sessions.
function hasEligibleRecoveryOrigin(
  transaction: TransactionDetails | null,
  row: { status: string } | null,
  allowSettledRecurring = false,
): boolean {
  if (transaction === null) {
    return false;
  }
  if (
    transaction.origin === undefined ||
    transaction.origin === null ||
    transaction.origin === "subscription_payment_method_change"
  ) {
    return true;
  }
  if (
    transaction.origin !== "subscription_recurring" ||
    transaction.collectionMode !== "automatic"
  ) {
    return false;
  }
  return transaction.status === "past_due" ||
    (row?.status === "past_due" && transaction.status === "billed") ||
    (allowSettledRecurring && ["paid", "completed"].includes(transaction.status));
}

// True when the subscription row, or an open or completed intent, is not what the attempt saw.
// Intents the attempt canceled at the provider are settled and do not count.
function checkoutStateChanged(seen: CheckoutState, current: CheckoutState, canceled: readonly string[]): boolean {
  const rowKey = ({ row }: CheckoutState) =>
    row === null ? "" : [row.provider, row.status, row.providerSubscriptionId].join(" ");
  if (rowKey(seen) !== rowKey(current)) {
    return true;
  }
  return current.intents.some(
    (intent) =>
      !canceled.includes(intent.id) &&
      !seen.intents.some(
        (before) =>
          before.id === intent.id &&
          before.status === intent.status &&
          before.providerSubscriptionId === intent.providerSubscriptionId,
      ),
  );
}

// Only for a transaction whose URL was never returned, so a failure here leaves nothing payable.
async function discardProviderCheckout(provider: BillingProvider, providerTransactionId: string): Promise<void> {
  if (typeof provider.cancelCheckoutTransaction === "function") {
    await provider.cancelCheckoutTransaction(providerTransactionId).catch(() => undefined);
  }
}

async function cancelProviderCheckout(
  provider: BillingProvider,
  providerTransactionId: string,
): Promise<CancelProviderOutcome> {
  if (typeof provider.cancelCheckoutTransaction === "function") {
    await provider.cancelCheckoutTransaction(providerTransactionId).catch(() => undefined);
  }
  let transaction: CheckoutTransaction | null;
  try {
    transaction = await provider.getCheckoutTransaction(providerTransactionId);
  } catch {
    return "provider_error";
  }
  if (transaction === null || transaction.status === "canceled") {
    return "canceled";
  }
  return uncancelable(transaction.status);
}

function uncancelable(status: string): CancelProviderOutcome {
  return status === "paid" || status === "completed" || status === "billed"
    ? "subscription_exists"
    : "provider_error";
}

// Reads first, so only an unpaid transaction is ever sent a cancel.
async function cancelUnpaidCheckout(
  provider: BillingProvider,
  providerTransactionId: string,
): Promise<CancelProviderOutcome> {
  let transaction: CheckoutTransaction | null;
  try {
    transaction = await provider.getCheckoutTransaction(providerTransactionId);
  } catch {
    return "provider_error";
  }
  if (transaction === null || transaction.status === "canceled") {
    return "canceled";
  }
  if (transaction.status !== "draft" && transaction.status !== "ready") {
    return uncancelable(transaction.status);
  }
  return cancelProviderCheckout(provider, providerTransactionId);
}

function checkedChange(plan: string, interval: "month" | "year", extraSeats: number): ChangeRequest {
  if (!isPlanKey(plan)) {
    throw invalidRequest();
  }
  if (plan === "standard" && extraSeats !== 0) {
    throw invalidRequest();
  }
  return { plan, interval, extraSeats };
}

@Controller()
export class BillingController {
  private readonly limits = new BillingRateLimiter();

  constructor(
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(BillingAlerts) private readonly alerts?: BillingAlerts,
  ) {}

  @Get("billing/availability")
  getAvailability(): { enabled: true } {
    return { enabled: true };
  }

  @Get("billing/subscription")
  async getSubscription(
    @Req() request: JsonRequest,
    @Query("extensions") extensions?: unknown,
  ): Promise<unknown> {
    const { actor } = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId: actor.organization.id },
      select: {
        plan: true,
        interval: true,
        status: true,
        extraSeats: true,
        currentPeriodEnd: true,
        cancelAtPeriodEnd: true,
        provider: true,
        providerSubscriptionId: true,
        pendingRecoveryTransactionId: true,
      },
    });
    const liveSubscription = hasLiveSubscription(row);
    const openIntent =
      !liveSubscription
        ? await this.openCheckoutIntent(actor.organization.id, provider.name)
        : null;
    const latestIntent = await this.prisma.billingCheckoutIntent.findFirst({
      where: {
        organizationId: actor.organization.id,
        provider: provider.name,
      },
      orderBy: { createdAt: "desc" },
      select: { status: true, providerSubscriptionId: true, providerTransactionId: true },
    });
    const pendingRecoveryTransactionId =
      liveSubscription &&
      row?.provider === provider.name &&
      row.providerSubscriptionId !== null &&
      row.pendingRecoveryTransactionId !== null &&
      CHECKOUT_TRANSACTION_ID_PATTERN.test(row.pendingRecoveryTransactionId)
        ? row.pendingRecoveryTransactionId
        : null;
    const completedIntent =
      liveSubscription &&
      pendingRecoveryTransactionId === null &&
      row?.provider === provider.name &&
      row.providerSubscriptionId !== null &&
      latestIntent?.status === "completed" &&
      latestIntent.providerSubscriptionId === row.providerSubscriptionId
        ? latestIntent
        : null;
    const openCheckoutTransactionId =
      openIntent !== null &&
      !isCheckoutAttemptTransactionId(openIntent.providerTransactionId)
        ? openIntent.providerTransactionId
        : null;
    const completedCheckoutTransactionId =
      completedIntent !== null &&
      !isCheckoutAttemptTransactionId(completedIntent.providerTransactionId) &&
      !isHistoricalSubscriptionWitnessTransactionId(completedIntent.providerTransactionId)
        ? completedIntent.providerTransactionId
        : null;
    return billingSubscriptionResponseSchema.parse({
      subscription: row === null
        ? null
        : {
            plan: row.plan,
            interval: row.interval,
            status: row.status,
            extraSeats: row.extraSeats,
            currentPeriodEnd: row.currentPeriodEnd === null ? null : row.currentPeriodEnd.toISOString(),
            cancelAtPeriodEnd: row.cancelAtPeriodEnd,
            source: row.provider === "grant" ? "grant" : "provider",
          },
      canManage: true,
      ...(openCheckoutTransactionId === null
        ? {}
        : { openCheckout: true, openCheckoutTransactionId }),
      ...(extensions !== "v2" || completedCheckoutTransactionId === null
        ? {}
        : { completedCheckoutTransactionId }),
      ...(extensions !== "v2" || pendingRecoveryTransactionId === null
        ? {}
        : { pendingRecoveryTransactionId }),
    });
  }

  @Get("billing/pay-transactions/:transactionId")
  async getPayTransaction(
    @Req() request: JsonRequest,
    @Param("transactionId") transactionId: unknown,
    @Query("extensions") extensions?: unknown,
  ): Promise<unknown> {
    const owner = await this.requireOwnerSession(request);
    if (
      typeof transactionId !== "string" ||
      !CHECKOUT_TRANSACTION_ID_PATTERN.test(transactionId)
    ) {
      throw new ApiErrorException(400, "INVALID_REQUEST", INVALID_CHECKOUT_TRANSACTION_MESSAGE);
    }
    const provider = this.configuredProvider();
    return this.classifyPayTransaction(owner, provider, transactionId, extensions, false);
  }

  @Post("billing/pay-transactions/:transactionId")
  async registerPayTransactionRecovery(
    @Req() request: JsonRequest,
    @Param("transactionId") transactionId: unknown,
    @Query("extensions") extensions?: unknown,
  ): Promise<unknown> {
    const owner = await this.requireOwnerSession(request);
    if (
      typeof transactionId !== "string" ||
      !CHECKOUT_TRANSACTION_ID_PATTERN.test(transactionId)
    ) {
      throw new ApiErrorException(400, "INVALID_REQUEST", INVALID_CHECKOUT_TRANSACTION_MESSAGE);
    }
    const provider = this.configuredProvider();
    return this.classifyPayTransaction(owner, provider, transactionId, extensions, true);
  }

  private async assertNoForeignBillingClaims(
    organizationId: string,
    provider: BillingProvider,
    transactionId: string,
    transaction: TransactionDetails | null,
    intent: {
      providerCustomerId: string | null;
      providerSubscriptionId: string | null;
    } | null,
  ): Promise<void> {
    const customerIds = [...new Set([
      transaction?.providerCustomerId ?? null,
      intent?.providerCustomerId ?? null,
    ].filter((id): id is string => id !== null))];
    const subscriptionIds = [...new Set([
      transaction?.providerSubscriptionId ?? null,
      intent?.providerSubscriptionId ?? null,
    ].filter((id): id is string => id !== null))];
    const conflictWhere: Prisma.BillingCheckoutIntentWhereInput[] = [
      { provider: provider.name, providerTransactionId: transactionId, organizationId: { not: organizationId } },
      ...customerIds.map((providerCustomerId) => ({ provider: provider.name, providerCustomerId, organizationId: { not: organizationId } })),
      ...subscriptionIds.map((providerSubscriptionId) => ({ provider: provider.name, providerSubscriptionId, organizationId: { not: organizationId } })),
    ];
    const historyConflictWhere: Prisma.BillingVerifiedHistoryWhereInput[] = [
      { provider: provider.name, providerTransactionId: transactionId, organizationId: { not: organizationId } },
      ...customerIds.map((providerCustomerId) => ({ provider: provider.name, providerCustomerId, organizationId: { not: organizationId } })),
      ...subscriptionIds.map((providerSubscriptionId) => ({ provider: provider.name, providerSubscriptionId, organizationId: { not: organizationId } })),
    ];
    const subscriptionConflictWhere: Prisma.SubscriptionWhereInput[] = [
      ...customerIds.map((providerCustomerId) => ({ providerCustomerId })),
      ...subscriptionIds.map((providerSubscriptionId) => ({ providerSubscriptionId })),
    ];
    const [foreignIntentCount, foreignSubscriptionCount, foreignOwnershipCount, foreignHistoryCount] = await Promise.all([
      this.prisma.billingCheckoutIntent.count({ where: { OR: conflictWhere } }),
      subscriptionConflictWhere.length === 0 ? Promise.resolve(0) : this.prisma.subscription.count({ where: {
        provider: provider.name, organizationId: { not: organizationId }, OR: subscriptionConflictWhere,
      } }),
      customerIds.length === 0 ? Promise.resolve(0) : this.prisma.billingCustomerOwnership.count({
        where: { provider: provider.name, organizationId: { not: organizationId }, providerCustomerId: { in: customerIds } },
      }),
      this.prisma.billingVerifiedHistory.count({ where: { OR: historyConflictWhere } }),
    ]);
    if (foreignIntentCount > 0 || foreignSubscriptionCount > 0 || foreignOwnershipCount > 0 || foreignHistoryCount > 0) {
      throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
    }
  }

  private async classifyPayTransaction(
    owner: { actor: ActorWithOrganization; emailVerified: boolean },
    provider: BillingProvider,
    transactionId: string,
    extensions: unknown,
    registerRecovery: boolean,
  ): Promise<unknown> {
    const organizationId = owner.actor.organization.id;
    return this.limits.run(organizationId, "payTransaction", async () => {
      const readSubscription = () => this.prisma.subscription.findUnique({
        where: { organizationId },
        select: {
          provider: true,
          status: true,
          providerSubscriptionId: true,
          providerCustomerId: true,
          providerUpdatedAt: true,
          pendingRecoveryTransactionId: true,
          pendingOperationId: true,
          pendingSeatLimit: true,
        },
      });
      const row = await readSubscription();
      const completedPurchase = await this.prisma.billingCheckoutIntent.findFirst({
        where: { organizationId, provider: provider.name, providerTransactionId: transactionId, status: "completed" },
        select: { id: true },
      });
      if (completedPurchase != null) {
        throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
      }
      // Automatic renewals that have already settled are not reopenable checkout
      // sessions. Their status is confirmed through the confirmation endpoint.
      if (!hasLiveSubscription(row)) {
        const openIntent = await this.openCheckoutIntent(
          organizationId,
          provider.name,
          transactionId,
        );
        if (openIntent !== null) {
          if (!owner.emailVerified) {
            throw billingError(403, "EMAIL_VERIFICATION_REQUIRED", EMAIL_VERIFICATION_REQUIRED_MESSAGE);
          }
          if (
            !(await this.existingPurchaseIsReopenable(
              organizationId,
              provider,
              openIntent,
              row?.providerCustomerId ?? null,
            ))
          ) {
            throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
          }
          return billingPayTransactionResponseSchema.parse(extensions === "v2" ? { kind: "purchase", confirmed: false } : { kind: "purchase" });
        }
      }
      let transaction: TransactionDetails | null;
      try {
        transaction = await provider.getTransactionDetails(transactionId);
      } catch {
        throw providerError();
      }
      const originAccepted = hasEligibleRecoveryOrigin(transaction, row);
      if (
        transaction === null ||
        row === null ||
        row.provider === "grant" ||
        row.providerSubscriptionId === null ||
        transaction.providerSubscriptionId !== row.providerSubscriptionId ||
        (transaction.providerCustomerId !== null && transaction.providerCustomerId !== row.providerCustomerId) ||
        !originAccepted
      ) {
        throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
      }
      let transactionSettled = ["paid", "completed"].includes(transaction.status);
      let settled = transactionSettled && row.status !== "past_due";
      await this.assertNoForeignBillingClaims(organizationId, provider, transactionId, transaction, null);
      if (registerRecovery) {
        if (transactionSettled) {
          await this.prisma.subscription.updateMany({
            where: {
              organizationId,
              provider: provider.name,
              providerSubscriptionId: row.providerSubscriptionId,
              providerCustomerId: row.providerCustomerId,
              pendingRecoveryTransactionId: transactionId,
            },
            data: { pendingRecoveryTransactionId: null },
          });
        } else {
          const registration = await this.prisma.subscription.updateMany({
            where: {
              organizationId,
              provider: provider.name,
              providerSubscriptionId: row.providerSubscriptionId,
              providerCustomerId: row.providerCustomerId,
              status: row.status,
              providerUpdatedAt: row.providerUpdatedAt,
              pendingRecoveryTransactionId: row.pendingRecoveryTransactionId,
            },
            data: { pendingRecoveryTransactionId: transactionId },
          });
          if (registration.count !== 1) {
            const refreshedRow = await readSubscription();
            let refreshedTransaction: TransactionDetails | null;
            try {
              refreshedTransaction = await provider.getTransactionDetails(transactionId);
            } catch {
              throw providerError();
            }
            if (
              refreshedTransaction === null ||
              refreshedRow === null ||
              refreshedRow.provider === "grant" ||
              refreshedRow.providerSubscriptionId === null ||
              refreshedTransaction.providerSubscriptionId !== refreshedRow.providerSubscriptionId ||
              (refreshedTransaction.providerCustomerId !== null &&
                refreshedTransaction.providerCustomerId !== refreshedRow.providerCustomerId) ||
              !hasEligibleRecoveryOrigin(refreshedTransaction, refreshedRow)
            ) {
              throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
            }
            await this.assertNoForeignBillingClaims(organizationId, provider, transactionId, refreshedTransaction, null);
            if (
              row.pendingRecoveryTransactionId === transactionId &&
              refreshedRow.pendingRecoveryTransactionId !== transactionId
            ) {
              throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
            }
            transaction = refreshedTransaction;
            transactionSettled = ["paid", "completed"].includes(transaction.status);
            settled = transactionSettled && refreshedRow.status !== "past_due";
            if (transactionSettled) {
              await this.prisma.subscription.updateMany({
                where: {
                  organizationId,
                  provider: provider.name,
                  providerSubscriptionId: refreshedRow.providerSubscriptionId,
                  providerCustomerId: refreshedRow.providerCustomerId,
                  pendingRecoveryTransactionId: transactionId,
                },
                data: { pendingRecoveryTransactionId: null },
              });
            } else {
              const retried = await this.prisma.subscription.updateMany({
                where: {
                  organizationId,
                  provider: provider.name,
                  providerSubscriptionId: refreshedRow.providerSubscriptionId,
                  providerCustomerId: refreshedRow.providerCustomerId,
                  status: refreshedRow.status,
                  providerUpdatedAt: refreshedRow.providerUpdatedAt,
                  pendingRecoveryTransactionId: refreshedRow.pendingRecoveryTransactionId,
                },
                data: { pendingRecoveryTransactionId: transactionId },
              });
              if (retried.count !== 1) {
                throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
              }
            }
          }
        }
      }
      return billingPayTransactionResponseSchema.parse(extensions === "v2" ? {
        kind: "recovery",
        confirmed: ["paid", "completed"].includes(transaction.status),
        ...(settled ? { settled: true } : {}),
      } : { kind: "recovery" });
    });
  }

  @Get("billing/checkout-confirmations/:transactionId")
  async getCheckoutConfirmation(
    @Req() request: JsonRequest,
    @Param("transactionId") transactionId: unknown,
  ): Promise<unknown> {
    const owner = await this.requireOwnerSession(request);
    if (typeof transactionId !== "string" || !CHECKOUT_TRANSACTION_ID_PATTERN.test(transactionId)) {
      throw new ApiErrorException(400, "INVALID_REQUEST", INVALID_CHECKOUT_TRANSACTION_MESSAGE);
    }
    const provider = this.configuredProvider();
    const organizationId = owner.actor.organization.id;
    return this.limits.run(organizationId, "payTransaction", async () => {
      const [row, intent] = await this.prisma.$transaction(async (tx) => {
        const row = await tx.subscription.findUnique({
          where: { organizationId },
          select: { status: true, provider: true, providerSubscriptionId: true, providerCustomerId: true, currentPeriodEnd: true },
        });
        const intent = await tx.billingCheckoutIntent.findFirst({
          where: { organizationId, provider: provider.name, providerTransactionId: transactionId, status: { in: ["open", "completed"] } },
          select: { providerTransactionId: true, providerCustomerId: true, providerSubscriptionId: true, status: true },
        });
        return [row, intent] as const;
      }, { isolationLevel: "RepeatableRead" });
      // Avoid a Paddle lookup unless local ownership can potentially attribute
      // this ID to the caller. A current subscription is independent evidence
      // for a renewal whose transaction customer_id is null.
      if (intent === null && (row === null || row.provider !== provider.name || row.providerSubscriptionId === null)) {
        throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
      }
      let transaction: TransactionDetails | null;
      try { transaction = await provider.getTransactionDetails(transactionId); } catch { throw providerError(); }
      await this.assertNoForeignBillingClaims(organizationId, provider, transactionId, transaction, intent);
      if (intent !== null && intent.status === "open") {
        if (transaction !== null) {
          const intentMatchesTransaction =
            (intent.providerCustomerId === null || transaction.providerCustomerId === null || intent.providerCustomerId === transaction.providerCustomerId) &&
            (intent.providerSubscriptionId === null || transaction.providerSubscriptionId === null || intent.providerSubscriptionId === transaction.providerSubscriptionId);
          if (!intentMatchesTransaction) {
            throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
          }
        }
        return billingPayTransactionResponseSchema.parse({ kind: "purchase", confirmed: false });
      }
      if (transaction === null) throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
      const transactionMatchesCurrentSubscription = row !== null &&
        row.provider === provider.name &&
        hasLiveSubscription(row) &&
        row.providerSubscriptionId !== null &&
        transaction.providerSubscriptionId === row.providerSubscriptionId &&
        (transaction.providerCustomerId === null || transaction.providerCustomerId === row.providerCustomerId);
      const attributedByIntent = intent !== null && intent.status === "completed" &&
        intent.providerSubscriptionId !== null &&
        transaction.providerSubscriptionId === intent.providerSubscriptionId &&
        transactionMatchesCurrentSubscription &&
        (intent.providerCustomerId === null || intent.providerCustomerId === row!.providerCustomerId) &&
        (transaction.providerCustomerId === null || intent.providerCustomerId === transaction.providerCustomerId);
      if (intent !== null) {
        if (!attributedByIntent) {
          throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
        }
      } else if (
        !transactionMatchesCurrentSubscription ||
        !hasEligibleRecoveryOrigin(transaction, row, true)
      ) {
        throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
      }
      const settled = ["paid", "completed"].includes(transaction.status) &&
        (intent !== null ? attributedByIntent : transactionMatchesCurrentSubscription) &&
        (transaction.origin !== "subscription_recurring" || (
          transaction.billingPeriodEnd !== null && transaction.billingPeriodEnd !== undefined &&
          row !== null && row.currentPeriodEnd !== null && row.currentPeriodEnd >= transaction.billingPeriodEnd
        ));
      return billingPayTransactionResponseSchema.parse({ kind: intent?.status === "completed" ? "purchase" : "recovery", confirmed: settled, ...(settled ? { settled: true } : {}) });
    });
  }

  @Get("billing/plans")
  async listPlans(
    @Req() request: JsonRequest,
    @Query("display") display?: unknown,
  ): Promise<unknown> {
    await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    try {
      const prices = await provider.listOfferedPrices();
      const offered = prices.map((price) => ({
        key: price.plan,
        interval: price.interval,
        ...(display === "1"
          ? {
              description: planDisplay[price.plan].description,
              features: planDisplay[price.plan].features,
            }
          : {}),
        includedSeats: plans[price.plan].includedSeats,
        allowsExtraSeats: plans[price.plan].extraSeats,
        price: price.price,
        extraSeatPrice: price.extraSeatPrice,
      }));
      return offeredPlansResponseSchema.parse({ plans: offered });
    } catch {
      throw providerError();
    }
  }

  @Get("billing/checkout-config")
  async getCheckoutConfig(@Req() request: JsonRequest): Promise<unknown> {
    await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    try {
      return checkoutConfigResponseSchema.parse(provider.clientConfig());
    } catch {
      throw providerError();
    }
  }

  @Post("billing/checkout-sessions")
  @HttpCode(201)
  async createCheckoutSession(@Req() request: JsonRequest): Promise<unknown> {
    const owner = await this.requireOwnerSession(request);
    if (!owner.emailVerified) {
      throw billingError(403, "EMAIL_VERIFICATION_REQUIRED", EMAIL_VERIFICATION_REQUIRED_MESSAGE);
    }
    const provider = this.configuredProvider();
    const parsed = createCheckoutSessionRequestSchema.safeParse(jsonBody(request));
    if (!parsed.success) {
      throw invalidRequest();
    }
    const change = checkedChange(parsed.data.plan, parsed.data.interval, parsed.data.extraSeats);
    const organizationId = owner.actor.organization.id;
    const outcome = await this.limits.run(organizationId, "checkout", async (): Promise<CheckoutOutcome> => {
      // A concurrent checkout can change what an attempt read. The second attempt sees its result.
      for (let attempt = 0; attempt < CHECKOUT_ATTEMPTS; attempt += 1) {
        const result = await this.attemptCheckout(provider, { organizationId, email: owner.email }, change);
        if (result.result !== "stale") {
          return result;
        }
      }
      return { result: "provider_error" };
    });
    if (outcome.result === "seats_full") {
      throw new ApiErrorException(409, "LIMIT_REACHED", SEATS_FULL_MESSAGE);
    }
    if (outcome.result === "subscription_exists") {
      throw billingError(409, "SUBSCRIPTION_EXISTS", SUBSCRIPTION_EXISTS_MESSAGE);
    }
    if (outcome.result !== "redirect") {
      throw providerError();
    }
    try {
      return billingRedirectResponseSchema.parse({ url: outcome.url });
    } catch {
      throw providerError();
    }
  }

  @Delete("billing/checkout-sessions")
  @HttpCode(204)
  async cancelCheckoutSession(
    @Req() request: JsonRequest,
    @Query("transactionId") transactionId?: unknown,
  ): Promise<void> {
    const owner = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    let targetTransactionId: string | undefined;
    if (transactionId !== undefined) {
      if (
        typeof transactionId !== "string" ||
        !CHECKOUT_TRANSACTION_ID_PATTERN.test(transactionId)
      ) {
        throw new ApiErrorException(400, "INVALID_REQUEST", INVALID_CHECKOUT_TRANSACTION_MESSAGE);
      }
      targetTransactionId = transactionId;
    }
    const organizationId = owner.actor.organization.id;
    const outcome = await this.limits.run(organizationId, "cancel", async (): Promise<CancelCheckoutOutcome> => {
      const seen = await this.readCheckoutState(this.prisma, organizationId, provider.name);
      const openIntents = seen.intents.filter(
        (candidate) =>
          candidate.status === "open" &&
          !isCheckoutAttemptTransactionId(candidate.providerTransactionId),
      );
      const intents =
        targetTransactionId === undefined
          ? openIntents
          : openIntents.filter((intent) => intent.providerTransactionId === targetTransactionId);
      if (targetTransactionId !== undefined && intents.length === 0) {
        return "checkout_not_found";
      }
      // A paid checkout is no longer open, so an empty list alone does not mean nothing was bought.
      if (hasLiveSubscription(seen.row)) {
        return "subscription_exists";
      }
      const canceled: string[] = [];
      let result: CancelProviderOutcome = "canceled";
      for (const intent of intents) {
        result = await cancelUnpaidCheckout(provider, intent.providerTransactionId);
        if (result !== "canceled") {
          break;
        }
        canceled.push(intent.id);
      }
      if (result !== "canceled" && canceled.length === 0) {
        return result;
      }
      const paidMeanwhile = await this.commitCheckout(
        organizationId,
        provider.name,
        canceled,
        async (_tx, current) => hasLiveSubscription(current.row),
      );
      return result === "canceled" && paidMeanwhile ? "subscription_exists" : result;
    });
    if (outcome === "subscription_exists") {
      throw billingError(409, "SUBSCRIPTION_EXISTS", SUBSCRIPTION_EXISTS_MESSAGE);
    }
    if (outcome === "checkout_not_found") {
      throw billingError(404, "CHECKOUT_NOT_FOUND", CHECKOUT_NOT_FOUND_MESSAGE);
    }
    if (outcome === "provider_error") {
      throw providerError();
    }
  }

  @Post("billing/portal-sessions")
  @HttpCode(201)
  async createPortalSession(@Req() request: JsonRequest): Promise<unknown> {
    const actor = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    const organizationId = actor.actor.organization.id;
    return this.limits.run(organizationId, "portal", async () => {
      const subscription = await this.requireProviderSubscription(organizationId, true);
      const providerCustomerId = subscription.providerCustomerId as string;
      // Check our own records first so known cross-organization reuse gets the
      // more specific refusal, even when the provider history marker is absent.
      const [otherSubscriptions, otherIntents, otherOwnerships, otherHistory] = await Promise.all([
        this.prisma.subscription.count({
          where: {
            providerCustomerId,
            organizationId: { not: organizationId },
          },
        }),
        this.prisma.billingCheckoutIntent.count({
          where: {
            provider: provider.name,
            providerCustomerId,
            organizationId: { not: organizationId },
          },
        }),
        this.prisma.billingCustomerOwnership.count({
          where: {
            provider: provider.name,
            providerCustomerId,
            organizationId: { not: organizationId },
          },
        }),
        this.prisma.billingVerifiedHistory.count({
          where: {
            provider: provider.name,
            providerCustomerId,
            organizationId: { not: organizationId },
          },
        }),
      ]);
      if (otherSubscriptions > 0 || otherIntents > 0 || otherOwnerships > 0 || otherHistory > 0) {
        throw billingError(409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
      }
      let customerBinding;
      try {
        customerBinding = await provider.checkCustomerBound({
          organizationId,
          providerCustomerId,
          attributableCustomerIds: [providerCustomerId],
        });
      } catch {
        throw providerError();
      }
      if (customerBinding.status === "foreign") {
        throw billingError(409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
      }
      const [ownedIntents, ownedSubscriptions, ownedHistory] = await Promise.all([
        this.prisma.billingCheckoutIntent.findMany({
          where: { provider: provider.name, providerCustomerId, organizationId, status: "completed" },
          select: { providerTransactionId: true, providerSubscriptionId: true },
        }),
        this.prisma.subscription.findMany({
          where: { provider: provider.name, providerCustomerId, organizationId },
          select: { providerSubscriptionId: true },
        }),
        this.prisma.billingVerifiedHistory.findMany({
          where: { provider: provider.name, providerCustomerId, organizationId },
          select: { providerTransactionId: true, providerSubscriptionId: true },
        }),
      ]);
      const transactionIds = [...new Set([
        ...ownedIntents
          .filter((intent) => !isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId))
          .map((intent) => intent.providerTransactionId),
        ...ownedHistory
          .filter((history) => !isHistoricalSubscriptionWitnessTransactionId(history.providerTransactionId))
          .map((history) => history.providerTransactionId),
      ])];
      const historicalSubscriptionIds = [...ownedIntents, ...ownedHistory]
        .flatMap((record) => record.providerSubscriptionId === null ? [] : [record.providerSubscriptionId]);
      const subscriptionIds = [...new Set([
        ...ownedSubscriptions.flatMap((owned) => owned.providerSubscriptionId === null ? [] : [owned.providerSubscriptionId]),
        ...historicalSubscriptionIds,
      ])];
      // Recheck every recorded claim before minting an authenticated session.
      const foreignIntentWhere: Prisma.BillingCheckoutIntentWhereInput[] = [
        { provider: provider.name, providerCustomerId, organizationId: { not: organizationId } },
        ...transactionIds.map((providerTransactionId) => ({ providerTransactionId, organizationId: { not: organizationId } })),
        ...subscriptionIds.map((providerSubscriptionId) => ({ providerSubscriptionId, organizationId: { not: organizationId } })),
      ];
      const foreignHistoryWhere: Prisma.BillingVerifiedHistoryWhereInput[] = [
        { provider: provider.name, providerCustomerId, organizationId: { not: organizationId } },
        ...transactionIds.map((providerTransactionId) => ({ providerTransactionId, organizationId: { not: organizationId } })),
        ...subscriptionIds.map((providerSubscriptionId) => ({ providerSubscriptionId, organizationId: { not: organizationId } })),
      ];
      const [foreignIntents, foreignSubscriptions, foreignOwnerships, foreignHistory] = await Promise.all([
        this.prisma.billingCheckoutIntent.count({
          where: { provider: provider.name, organizationId: { not: organizationId }, OR: foreignIntentWhere },
        }),
        this.prisma.subscription.count({
          where: {
            provider: provider.name,
            organizationId: { not: organizationId },
            OR: [
              { providerCustomerId },
              ...subscriptionIds.map((providerSubscriptionId) => ({ providerSubscriptionId })),
            ],
          },
        }),
        this.prisma.billingCustomerOwnership.count({
          where: { provider: provider.name, providerCustomerId, organizationId: { not: organizationId } },
        }),
        this.prisma.billingVerifiedHistory.count({
          where: { provider: provider.name, organizationId: { not: organizationId }, OR: foreignHistoryWhere },
        }),
      ]);
      if (foreignIntents > 0 || foreignSubscriptions > 0 || foreignOwnerships > 0 || foreignHistory > 0) {
        throw billingError(409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
      }
      // Paddle portal sessions expose the customer's entire history. Provider
      // tags and lazy writes are never ownership evidence; require durable
      // customer-level ownership recorded at server customer creation or
      // operator review of the full legacy history. Check foreign claims first
      // so a known conflict keeps the more specific shared-customer refusal.
      const ownership = await this.prisma.billingCustomerOwnership.findUnique({
        where: {
          provider_providerCustomerId: {
            provider: provider.name,
            providerCustomerId,
          },
        },
      });
      if (!hasVerifiedCustomerOwnership(ownership, organizationId, providerCustomerId)) {
        throw billingError(409, "BILLING_CUSTOMER_HISTORY_UNVERIFIED", "Billing history could not be verified. Contact support to restore subscription management.");
      }
      if (!subscriptionIds.includes(subscription.providerSubscriptionId)) {
        throw billingError(409, "BILLING_CUSTOMER_HISTORY_UNVERIFIED", "Billing history could not be verified. Contact support to restore subscription management.");
      }
      if (customerBinding.taggedOrganizationId === null) {
        try {
          customerBinding = await provider.ensureCustomerBound({
            organizationId,
            providerCustomerId,
            attributableCustomerIds: [providerCustomerId],
          });
        } catch {
          throw providerError();
        }
        if (customerBinding.status === "foreign") {
          throw billingError(409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
        }
        if (customerBinding.status !== "bound" || customerBinding.taggedOrganizationId !== organizationId) {
          throw billingError(409, "BILLING_CUSTOMER_HISTORY_UNVERIFIED", "Billing history could not be verified. Contact support to restore subscription management.");
        }
      }
      try {
        const result = await provider.createPortalSession({
          providerCustomerId,
          providerSubscriptionIds: subscriptionIds,
        });
        return billingRedirectResponseSchema.parse(result);
      } catch {
        throw providerError();
      }
    });
  }

  @Post("billing/plan-change-previews")
  @HttpCode(200)
  async previewPlanChange(@Req() request: JsonRequest, @Query("extensions") extensions?: unknown): Promise<unknown> {
    const owner = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    const parsed = planChangePreviewRequestSchema.safeParse(jsonBody(request));
    if (!parsed.success) {
      throw invalidRequest();
    }
    const change = checkedChange(parsed.data.plan, parsed.data.interval, parsed.data.extraSeats);
    const subscription = await this.requireProviderSubscription(owner.actor.organization.id, false);
    await this.assertSeatCapacity(owner.actor.organization.id, change.plan, change.extraSeats);
    return this.limits.run(owner.actor.organization.id, "preview", async () => {
      try {
        const preview = await provider.previewPlanChange({
          providerSubscriptionId: subscription.providerSubscriptionId,
          plan: change.plan,
          interval: change.interval,
          extraSeats: change.extraSeats,
        });
        const response = {
          amountDueNow: preview.amountDueNow,
          currency: preview.currency,
          nextBilledAt: preview.nextBilledAt === null ? null : preview.nextBilledAt.toISOString(),
          ...(extensions === "v2" || extensions === "v3"
            ? {
                creditToBalance: preview.creditToBalance,
                creditKind: preview.creditKind,
                ...(preview.prorationCredit === undefined ? {} : { prorationCredit: preview.prorationCredit }),
                ...(extensions === "v3" && preview.nextRecurringTotal !== undefined
                  ? { nextRecurringTotal: preview.nextRecurringTotal }
                  : {}),
              }
            : {}),
        };
        return planChangePreviewResponseSchema.parse(response);
      } catch {
        throw providerError();
      }
    });
  }

  @Put("billing/subscription")
  @HttpCode(202)
  async changeSubscription(@Req() request: JsonRequest): Promise<unknown> {
    const owner = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    const parsed = changeSubscriptionRequestSchema.safeParse(jsonBody(request));
    if (!parsed.success) {
      throw invalidRequest();
    }
    const change = checkedChange(parsed.data.plan, parsed.data.interval, parsed.data.extraSeats);
    const organizationId = owner.actor.organization.id;
    const requestedSeats = seatCount(change.plan, change.extraSeats);
    this.limits.charge(organizationId, "change");

    const storedSubscription = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, ...STORED_STATE_SELECT },
    });
    if (
      storedSubscription === null ||
      storedSubscription.provider === "grant" ||
      storedSubscription.providerSubscriptionId === null
    ) {
      throw billingError(404, "SUBSCRIPTION_NOT_FOUND", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    }
    const providerSubscriptionId = storedSubscription.providerSubscriptionId;

    // The stored terms the request is judged against, and what the provider says now. No marker is
    // written, and nothing is sent, before the provider has been read.
    const stored = storedState(storedSubscription);
    let seen = stored;
    let actual: SubscriptionSnapshot | null = null;
    // Another owner's change that landed during the read must not be overwritten. This runs before
    // the read is applied, so only someone else can have moved the row or its marker.
    const refuseIfMoved = async () => {
      const current = await this.readStoredState(organizationId);
      if (current === null) return;
      if (current.pendingSeatLimit !== null && !sameMarker(current, stored)) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
      if (!sameTerms(current, stored) && !sameTerms(current, change)) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", SUBSCRIPTION_CHANGED_MESSAGE);
      }
    };
    if (stored.pendingSeatLimit !== null) {
      actual = await this.refreshSubscription(provider, organizationId, providerSubscriptionId, refuseIfMoved);
      if (actual === null) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
      const held = await this.readHeldPendingChange(organizationId);
      if (held !== null) {
        // A marker whose dispatch may have reached the provider keeps its reservation until the
        // outcome is conclusive, so nothing else is admitted while that PATCH could still land.
        // One whose dispatch was never recorded sent nothing: once it is old enough it is retired,
        // which also stops its worker from sending later.
        const retired =
          isKnownUnsentMarker(held.marker) &&
          this.clock.now().getTime() >=
            held.marker.pendingSeatLimitAt.getTime() + PENDING_CHANGE_SETTLE_MS &&
          (await this.billing.retireUnsentPendingChange(organizationId, held.marker));
        if (!retired) {
          throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
        }
      }
      seen = (await this.readStoredState(organizationId)) ?? seen;
      // A marker without an operation id is not held above, but it still blocks.
      if (seen.pendingSeatLimit !== null) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
    } else if (stored.status !== "canceled") {
      actual = await this.refreshSubscription(provider, organizationId, providerSubscriptionId, refuseIfMoved);
      if (actual === null) {
        throw providerError();
      }
    }
    // A canceled row is not revived by a read, so it decides on its own.
    if (actual === null || actual.status === "canceled" || seen.status === "canceled") {
      throw billingError(404, "SUBSCRIPTION_NOT_FOUND", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    }
    // A provider read can be older than the row, for example after a webhook. It does not show that
    // the requested terms are in effect unless the row shows them too.
    const current = (await this.readStoredState(organizationId)) ?? seen;
    if (
      sameTerms(actual, change) &&
      (actual.occurredAt >= current.providerUpdatedAt || sameTerms(current, change))
    ) {
      // Applying the read leaves a row it disagrees with at the same revision time. Correct it here,
      // or the organization would stay limited to the old terms with nothing left to send.
      if (!sameTerms(seen, actual) || seen.status !== actual.status) {
        try {
          await this.billing.applySnapshot(
            provider.name,
            { ...actual, organizationId },
            false,
            this.clock.now(),
            undefined,
            null,
            { ...seen, providerSubscriptionId },
          );
        } catch {
          throw providerError();
        }
      }
      // The response schema only has "pending"; these terms are already in effect.
      return changeSubscriptionResponseSchema.parse({ status: "pending" });
    }
    const read = actual;

    const pending = await this.prisma.$transaction(async (tx) => {
      await lockOrganization(tx, organizationId);
      await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
      const subscription = await tx.subscription.findUnique({
        where: { organizationId },
        select: {
          provider: true,
          providerSubscriptionId: true,
          plan: true,
          interval: true,
          extraSeats: true,
          status: true,
          pendingSeatLimit: true,
        },
      });
      if (
        subscription === null ||
        subscription.provider === "grant" ||
        subscription.providerSubscriptionId === null ||
        subscription.status === "canceled"
      ) {
        throw billingError(404, "SUBSCRIPTION_NOT_FOUND", SUBSCRIPTION_NOT_FOUND_MESSAGE);
      }
      if ((subscription.pendingSeatLimit ?? null) !== null) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
      // Ask the owner to look again when the row turned out to be behind a request that matched
      // it, or when it moved to a subscription or terms that this request did not see.
      if (
        subscription.providerSubscriptionId !== providerSubscriptionId ||
        (sameTerms(seen, change) && !sameTerms(subscription, change)) ||
        (!sameTerms(subscription, seen) && !sameTerms(subscription, read))
      ) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", SUBSCRIPTION_CHANGED_MESSAGE);
      }
      const storedSeats = isPlanKey(subscription.plan)
        ? seatCount(subscription.plan, subscription.extraSeats)
        : requestedSeats;
      const currentSeats = Math.min(storedSeats, seatCount(read.plan, read.extraSeats));
      await this.assertSeatCapacity(organizationId, change.plan, change.extraSeats, tx);
      const marker = {
        pendingOperationId: (globalThis as { crypto: { randomUUID(): string } }).crypto.randomUUID(),
        pendingDispatchDeadlineAt: null,
        pendingDispatchMayHaveSent: false,
        pendingSettledAt: null,
        pendingSeatLimit: Math.min(currentSeats, requestedSeats),
        pendingSeatLimitAt: this.clock.now(),
        pendingPlan: change.plan,
        pendingInterval: change.interval,
        pendingExtraSeats: change.extraSeats,
      };
      await tx.subscription.update({ where: { organizationId }, data: marker });
      return { providerSubscriptionId: subscription.providerSubscriptionId, marker };
    });
    await this.dispatchPlanChange(provider, organizationId, pending, change);
    return changeSubscriptionResponseSchema.parse({ status: "pending" });
  }

  // No database transaction is open, and no connection is held, across any provider call here:
  // read, call the provider, then commit under the organization lock only if what was read still holds.
  private async attemptCheckout(
    provider: BillingProvider,
    owner: CheckoutOwner,
    change: ChangeRequest,
  ): Promise<CheckoutOutcome> {
    const { organizationId } = owner;
    let seen = await this.readCheckoutState(this.prisma, organizationId, provider.name);
    if (hasLiveSubscription(seen.row)) {
      return { result: "subscription_exists" };
    }
    let staleAttempts: CreatingAttempt[];
    try {
      staleAttempts = await this.staleCreatingAttempts(organizationId, provider.name);
    } catch {
      return { result: "provider_error" };
    }
    for (const attempt of staleAttempts) {
      const resolution = await resolveCreatingAttempt(
        provider,
        attempt,
        undefined,
        this.clock.now().getTime(),
      );
      if (resolution.kind === "unresolved") {
        await this.alertCreatingAttemptExpired(attempt.id, organizationId);
        return { result: "provider_error" };
      }
      const committed = await commitCreatingAttemptResolution(this.prisma, attempt, resolution, provider);
      if (committed === "failed") {
        await this.alertCreatingAttemptExpired(attempt.id, organizationId);
        return { result: "provider_error" };
      }
      if (committed === "operator_review") {
        await this.alertCheckoutIntentMismatch(attempt.id, organizationId);
      }
      await this.alertCreatingAttemptExpired(attempt.id, organizationId);
    }
    if (staleAttempts.length > 0) {
      // Reconciliation may have adopted an open or completed transaction. Re-read so the
      // existing reuse, paid-checkout, and subscription checks decide from the fresh rows.
      seen = await this.readCheckoutState(this.prisma, organizationId, provider.name);
      if (hasLiveSubscription(seen.row)) {
        return { result: "subscription_exists" };
      }
    }
    const row = seen.row;
    const attributableCustomerIds = await this.attributableCustomerIds(
      organizationId,
      provider.name,
      seen,
    );
    // An operator-review or refused intent was paid but failed recovery validation. Its transaction can
    // still name a provider subscription; read that subscription's raw lifecycle so a catalog
    // mapping failure cannot keep checkout locked forever. Block while the subscription is live
    // or unknown, and allow replacement only once the provider reports it canceled.
    for (const intent of seen.intents.filter((candidate) => isHeldCheckoutIntent(candidate.status))) {
      if (isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
        return { result: "provider_error" };
      }
      let transaction: CheckoutTransaction | null;
      try {
        transaction = await provider.getCheckoutTransaction(intent.providerTransactionId);
      } catch {
        return { result: "provider_error" };
      }
      if (transaction?.status === "canceled") {
        continue;
      }
      // A 404 proves nothing about a payment already seen (it can be an environment mismatch), so
      // the subscription linked to the intent must be confirmed canceled.
      const providerSubscriptionId =
        transaction?.providerSubscriptionId ?? intent.providerSubscriptionId;
      if (providerSubscriptionId === null) {
        return { result: transaction === null ? "provider_error" : "subscription_exists" };
      }
      if (
        intent.providerSubscriptionId !== null &&
        intent.providerSubscriptionId !== providerSubscriptionId
      ) {
        return { result: "provider_error" };
      }
      let lifecycle: SubscriptionLifecycle | null;
      try {
        lifecycle = await checkoutSubscriptionLifecycle(
          provider,
          providerSubscriptionId,
          transaction?.providerCustomerId ?? intent.providerCustomerId,
        );
      } catch {
        return { result: "provider_error" };
      }
      if (lifecycle === null) {
        return { result: "provider_error" };
      }
      if (lifecycle.status === "canceled") {
        continue;
      }
      if (
        lifecycle.status === "active" ||
        lifecycle.status === "trialing" ||
        lifecycle.status === "past_due" ||
        lifecycle.status === "paused"
      ) {
        return { result: "subscription_exists" };
      }
      return { result: "provider_error" };
    }
    for (const intent of seen.intents.filter((candidate) => candidate.status === "completed")) {
      if (isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
        return { result: "provider_error" };
      }
      const needsProviderCheck =
        row === null ||
        row.provider === "grant" ||
        row.status === "canceled" ||
        (intent.providerSubscriptionId !== null && row.providerSubscriptionId !== intent.providerSubscriptionId);
      if (!needsProviderCheck) {
        continue;
      }
      if (intent.providerSubscriptionId !== null) {
        let subscription: SubscriptionSnapshot | null;
        try {
          subscription = await provider.getSubscription(intent.providerSubscriptionId);
        } catch {
          return { result: "provider_error" };
        }
        if (subscription === null) {
          return { result: "provider_error" };
        }
        if (
          subscription.status === "active" ||
          subscription.status === "trialing" ||
          subscription.status === "past_due" ||
          subscription.status === "paused"
        ) {
          return { result: "subscription_exists" };
        }
        continue;
      }
      let transaction: CheckoutTransaction | null;
      try {
        transaction = await provider.getCheckoutTransaction(intent.providerTransactionId);
      } catch {
        return { result: "provider_error" };
      }
      // The intent was paid, so a missing transaction is inconclusive.
      if (transaction === null) {
        return { result: "provider_error" };
      }
      if (
        transaction.status === "paid" ||
        transaction.status === "completed" ||
        transaction.status === "billed"
      ) {
        return { result: "subscription_exists" };
      }
    }
    await this.assertSeatCapacity(organizationId, change.plan, change.extraSeats);

    // Intents confirmed canceled at the provider. Every later exit closes them.
    const canceled: string[] = [];
    const settle = async (outcome: CheckoutOutcome): Promise<CheckoutOutcome> => {
      if (canceled.length > 0) {
        await this.commitCheckout(organizationId, provider.name, canceled, async () => undefined);
      }
      return outcome;
    };

    for (const intent of seen.intents.filter((candidate) => candidate.status === "open")) {
      if (isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
        return settle({ result: "provider_error" });
      }
      let transaction: CheckoutTransaction | null;
      try {
        transaction = await provider.getCheckoutTransaction(intent.providerTransactionId);
      } catch {
        return settle({ result: "provider_error" });
      }
      if (transaction === null || transaction.status === "canceled") {
        canceled.push(intent.id);
        continue;
      }
      if (
        transaction.status === "paid" ||
        transaction.status === "completed" ||
        transaction.status === "billed"
      ) {
        return settle({ result: "subscription_exists" });
      }
      const sameTerms =
        intent.plan === change.plan &&
        intent.interval === change.interval &&
        intent.extraSeats === change.extraSeats;
      const expiring =
        (transaction.status === "draft" || transaction.status === "ready") &&
        this.clock.now().getTime() - intent.createdAt.getTime() >= CHECKOUT_REUSE_MS;
      if (!sameTerms || expiring) {
        const cancellation = await cancelProviderCheckout(provider, intent.providerTransactionId);
        if (cancellation !== "canceled") {
          return settle({ result: cancellation });
        }
        canceled.push(intent.id);
        continue;
      }
      const url = transaction.status === "draft" || transaction.status === "ready" ? transaction.url : null;
      if (url === null) {
        return settle({ result: "subscription_exists" });
      }
      const bindingStatus = await this.checkoutCustomerBinding(
        organizationId,
        provider,
        intent.providerCustomerId,
        transaction.providerCustomerId ?? null,
        attributableCustomerIds,
        true,
      );
      if (bindingStatus === "provider_error") {
        await this.sendCustomerBindingAlert(organizationId);
        return settle({ result: "provider_error" });
      }
      if (bindingStatus === "ownership_unverified") {
        await this.sendCustomerBindingAlert(organizationId);
        throw billingError(409, "BILLING_CUSTOMER_HISTORY_UNVERIFIED", "Billing history could not be verified. Contact support to restore subscription management.");
      }
      if (bindingStatus !== "bound") {
        await this.sendCustomerBindingAlert(organizationId);
        const cancellation = await cancelProviderCheckout(provider, intent.providerTransactionId);
        if (cancellation !== "canceled") {
          return settle({ result: cancellation });
        }
        canceled.push(intent.id);
        continue;
      }
      const outcome = await this.commitCheckout<CheckoutOutcome>(
        organizationId,
        provider.name,
        canceled,
        async (tx, current) => {
          if (await this.artifactsClaimedForPurge(tx, organizationId)) {
            return { result: "purge_claimed" };
          }
          if (hasLiveSubscription(current.row)) {
            return { result: "subscription_exists" };
          }
          const stillOpen = current.intents.some(
            (candidate) => candidate.id === intent.id && candidate.status === "open",
          );
          if (!stillOpen || checkoutStateChanged(seen, current, canceled)) {
            return { result: "stale" };
          }
          if (!(await this.hasSeatCapacity(organizationId, change.plan, change.extraSeats, tx))) {
            return { result: "seats_full" };
          }
          return { result: "redirect", url };
        },
      );
      if (outcome.result === "purge_claimed") {
        await discardProviderCheckout(provider, intent.providerTransactionId);
      }
      return outcome;
    }

    let expectedItems: TransactionItem[];
    try {
      const resolvedItems = await provider.expectedCheckoutItems(
        change.plan,
        change.interval,
        change.extraSeats,
      );
      if (resolvedItems === null) {
        return settle({ result: "provider_error" });
      }
      expectedItems = resolvedItems;
    } catch {
      return settle({ result: "provider_error" });
    }

    const attempt = await this.commitCheckout<CheckoutAttemptCreated | CheckoutOutcome>(
      organizationId,
      provider.name,
      canceled,
      async (tx, current) => {
        if (await this.artifactsClaimedForPurge(tx, organizationId)) {
          return { result: "purge_claimed" };
        }
        if (hasLiveSubscription(current.row)) {
          return { result: "subscription_exists" };
        }
        if (checkoutStateChanged(seen, current, canceled)) {
          return { result: "stale" };
        }
        const unresolvedAttempt = await this.unresolvedCreatingAttemptState(
          tx,
          organizationId,
          provider.name,
        );
        if (unresolvedAttempt === "recovery_pending") {
          throw billingError(
            409,
            "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING",
            CUSTOMER_PROVISIONING_RECOVERY_PENDING_MESSAGE,
          );
        }
        if (unresolvedAttempt === "blocked") {
          return { result: "stale" };
        }
        if (!(await this.hasSeatCapacity(organizationId, change.plan, change.extraSeats, tx))) {
          return { result: "seats_full" };
        }
        const providerTransactionId = checkoutAttemptTransactionId();
        const created = await tx.billingCheckoutIntent.create({
          data: {
            organizationId,
            provider: provider.name,
            providerTransactionId,
            plan: change.plan,
            interval: change.interval,
            extraSeats: change.extraSeats,
            expectedItems: expectedItems as unknown as Prisma.InputJsonValue,
            status: "creating",
            transactionDispatched: false,
            transactionSendRefused: false,
          },
        });
        return { result: "attempt", intentId: created.id, providerTransactionId };
      },
    );
    if (attempt.result !== "attempt") {
      return attempt;
    }

    let dispatchMarked = false;
    const checkoutOptions: Parameters<BillingProvider["createCheckoutSession"]>[0] = {
      organizationId,
      email: owner.email,
      plan: change.plan,
      interval: change.interval,
      extraSeats: change.extraSeats,
      attemptId: attempt.providerTransactionId,
      attributableCustomerIds,
      deadline: undefined,
      onCustomerResolved: async (providerCustomerId, serverCreated) => {
        const updated = await updateCreatingAttempt(
          this.prisma,
          {
            id: attempt.intentId,
            organizationId,
            providerTransactionId: attempt.providerTransactionId,
            transactionDispatched: false,
          },
          { providerCustomerId },
        );
        if (updated !== "updated") {
          throw customerProvisioningUnresolved(providerError());
        }
        if (serverCreated === true) {
          let recorded = false;
          try {
            recorded = await recordServerCustomerOwnership(
              this.prisma,
              organizationId,
              provider.name,
              providerCustomerId,
            );
          } catch {
            throw customerProvisioningUnresolved(providerError());
          }
          if (!recorded) {
            throw customerProvisioningUnresolved(providerError());
          }
          return;
        }
        const ownership = await this.prisma.billingCustomerOwnership.findUnique({
          where: {
            provider_providerCustomerId: {
              provider: provider.name,
              providerCustomerId,
            },
          },
          select: { organizationId: true, providerCustomerId: true, source: true },
        });
        if (!hasCheckoutCustomerOwnership(ownership, organizationId, providerCustomerId)) {
          throw customerProvisioningUnresolved(providerError());
        }
      },
      onBeforeTransactionCreate: async () => {
        const sendDeadlineAt = new Date(this.clock.now().getTime() + CHECKOUT_SEND_DEADLINE_MS);
        const marked = await markCreatingAttemptDispatched(
          this.prisma,
          {
            id: attempt.intentId,
            organizationId,
            providerTransactionId: attempt.providerTransactionId,
          },
          sendDeadlineAt,
        );
        if (marked !== "updated") {
          throw providerError();
        }
        dispatchMarked = true;
        checkoutOptions.deadline = sendDeadlineAt.getTime();
      },
    };
    let session: CheckoutSessionResult;
    try {
      session = await provider.createCheckoutSession(checkoutOptions);
    } catch (error) {
      if (isCustomerBindingConflict(error)) {
        await this.sendCustomerBindingAlert(organizationId);
      }
      if (isCustomerProvisioningUnresolved(error)) {
        const updated = await updateCreatingAttempt(
          this.prisma,
          {
            id: attempt.intentId,
            organizationId,
            providerTransactionId: attempt.providerTransactionId,
            transactionDispatched: false,
          },
          {
            status: CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
            transactionSendRefused: true,
          },
        );
        if (updated === "updated") {
          await this.alerts?.send(
            "checkout.customer_provisioning_unresolved",
            attempt.intentId,
            { organizationId },
          ).catch(() => undefined);
        }
        throw billingError(
          409,
          "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING",
          CUSTOMER_PROVISIONING_RECOVERY_PENDING_MESSAGE,
        );
      }
      // The dispatch mark commits immediately before POST /transactions. If dispatch was never
      // committed, or the adapter rejected the request before sending it, record a definitive
      // refusal so expiry can retire the attempt without treating it as possibly transmitted.
      if (!dispatchMarked || isKnownUnsentProviderError(error)) {
        await markCreatingAttemptSendRefused(this.prisma, {
          id: attempt.intentId,
          organizationId,
          providerTransactionId: attempt.providerTransactionId,
          transactionDispatched: dispatchMarked,
        });
      }
      if (isDefinitiveProviderRejection(error)) {
        await this.deleteCreatingAttempt(
          organizationId,
          provider.name,
          attempt.intentId,
          attempt.providerTransactionId,
          dispatchMarked,
        );
      }
      return settle({ result: "provider_error" });
    }
    let outcome: CheckoutOutcome;
    try {
      outcome = await this.commitCheckout<CheckoutOutcome>(
        organizationId,
        provider.name,
        canceled,
        async (tx, current) => {
          if (await this.artifactsClaimedForPurge(tx, organizationId)) {
            return { result: "purge_claimed" };
          }
          if (hasLiveSubscription(current.row)) {
            return { result: "subscription_exists" };
          }
          const pending = await tx.billingCheckoutIntent.findUnique({
            where: { id: attempt.intentId },
            select: {
              organizationId: true,
              providerTransactionId: true,
              status: true,
              transactionDispatched: true,
            },
          });
          if (
            pending === null ||
            pending.organizationId !== organizationId ||
            pending.providerTransactionId !== attempt.providerTransactionId ||
            pending.status !== "creating" ||
            pending.transactionDispatched !== true
          ) {
            return { result: "stale" };
          }
          // Any open intent left here was committed by someone else, so only theirs stays payable.
          if (checkoutStateChanged(seen, current, canceled)) {
            return { result: "stale" };
          }
          if (!(await this.hasSeatCapacity(organizationId, change.plan, change.extraSeats, tx))) {
            return { result: "seats_full" };
          }
          await tx.billingCheckoutIntent.update({
            where: { id: attempt.intentId },
            data: {
              providerTransactionId: session.providerTransactionId,
              providerCustomerId: session.providerCustomerId,
              expectedItems: session.items as unknown as Prisma.InputJsonValue,
              status: "open",
            },
          });
          return { result: "redirect", url: session.url };
        },
      );
    } catch {
      await this.persistReturnedSession(organizationId, attempt, session);
      await discardProviderCheckout(provider, session.providerTransactionId);
      throw providerError();
    }
    if (outcome.result !== "redirect") {
      await this.persistReturnedSession(organizationId, attempt, session);
      await discardProviderCheckout(provider, session.providerTransactionId);
    }
    return outcome;
  }

  private async checkoutCustomerBinding(
    organizationId: string,
    provider: BillingProvider,
    intentCustomerId: string | null,
    transactionCustomerId: string | null,
    attributableCustomerIds: readonly string[],
    bindLegacy: boolean,
  ): Promise<"bound" | "foreign" | "ownership_unverified" | "ambiguous" | "provider_error"> {
    const customerMismatch =
      intentCustomerId !== null &&
      transactionCustomerId !== null &&
      intentCustomerId !== transactionCustomerId;
    if (customerMismatch) {
      return "ambiguous";
    }
    const providerCustomerId = intentCustomerId ?? transactionCustomerId;
    const binding = bindLegacy
      ? provider.ensureCustomerBound
      : provider.checkCustomerBound;
    if (providerCustomerId === null || typeof binding !== "function") {
      return "ambiguous";
    }
    let bindingStatus: CustomerBindingResult["status"];
    try {
      bindingStatus = (
        await binding.call(provider, {
          organizationId,
          providerCustomerId,
          attributableCustomerIds,
        })
      ).status;
    } catch {
      return "provider_error";
    }
    if (bindingStatus === "foreign") {
      return "foreign";
    }
    if (bindingStatus !== "bound") {
      return bindingStatus === "ambiguous" ? "ambiguous" : "provider_error";
    }
    const ownership = await this.prisma.billingCustomerOwnership.findUnique({
      where: {
        provider_providerCustomerId: {
          provider: provider.name,
          providerCustomerId,
        },
      },
      select: { organizationId: true, providerCustomerId: true, source: true },
    });
    if (ownership !== null && ownership.organizationId !== organizationId) {
      return "foreign";
    }
    if (!hasCheckoutCustomerOwnership(ownership, organizationId, providerCustomerId)) {
      return "ownership_unverified";
    }
    return "bound";
  }

  private async existingPurchaseIsReopenable(
    organizationId: string,
    provider: BillingProvider,
    intent: { providerTransactionId: string; providerCustomerId: string | null },
    subscriptionCustomerId: string | null,
  ): Promise<boolean> {
    if (isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
      return false;
    }
    let transaction: CheckoutTransaction | null;
    try {
      transaction = await provider.getCheckoutTransaction(intent.providerTransactionId);
    } catch {
      throw providerError();
    }
    if (
      transaction === null ||
      transaction.url === null ||
      (transaction.status !== "draft" && transaction.status !== "ready")
    ) {
      return false;
    }
    const attributableCustomerIds = await this.attributableCustomerIdsForOwnership(
      organizationId,
      provider.name,
      [subscriptionCustomerId],
    );
    const bindingStatus = await this.checkoutCustomerBinding(
      organizationId,
      provider,
      intent.providerCustomerId,
      transaction.providerCustomerId ?? null,
      attributableCustomerIds,
      false,
    );
    if (bindingStatus === "provider_error") {
      await this.sendCustomerBindingAlert(organizationId);
      throw providerError();
    }
    if (bindingStatus === "ownership_unverified") {
      await this.sendCustomerBindingAlert(organizationId);
      throw billingError(409, "BILLING_CUSTOMER_HISTORY_UNVERIFIED", "Billing history could not be verified. Contact support to restore subscription management.");
    }
    if (bindingStatus !== "bound") {
      await this.sendCustomerBindingAlert(organizationId);
      return false;
    }
    return true;
  }

  private async openCheckoutIntent(
    organizationId: string,
    providerName: string,
    transactionId?: string,
  ): Promise<{ providerTransactionId: string; providerCustomerId: string | null } | null> {
    const intent = await this.prisma.billingCheckoutIntent.findFirst({
      where: {
        organizationId,
        provider: providerName,
        status: "open",
        ...(transactionId === undefined ? {} : { providerTransactionId: transactionId }),
      },
      select: { providerTransactionId: true, providerCustomerId: true },
    });
    return intent === null
      ? null
      : {
          providerTransactionId: intent.providerTransactionId,
          providerCustomerId: intent.providerCustomerId ?? null,
        };
  }

  private async attributableCustomerIds(
    organizationId: string,
    providerName: string,
    seen: CheckoutState,
  ): Promise<string[]> {
    return this.attributableCustomerIdsForOwnership(
      organizationId,
      providerName,
      [
        seen.row?.providerCustomerId,
        ...seen.intents.map((intent) => intent.providerCustomerId),
      ],
    );
  }

  private async attributableCustomerIdsForOwnership(
    organizationId: string,
    providerName: string,
    ownedCustomerIds: readonly (string | null | undefined)[],
  ): Promise<string[]> {
    const owned = new Set<string>();
    const addOwned = (providerCustomerId: string | null | undefined) => {
      if (typeof providerCustomerId === "string" && providerCustomerId.length > 0) {
        owned.add(providerCustomerId);
      }
    };
    for (const providerCustomerId of ownedCustomerIds) {
      addOwned(providerCustomerId);
    }
    const [organizationIntents, organizationOwnerships] = await Promise.all([
      this.prisma.billingCheckoutIntent.findMany({
        where: { organizationId, provider: providerName },
        select: { providerCustomerId: true },
      }),
      this.prisma.billingCustomerOwnership.findMany({
        where: { organizationId, provider: providerName },
        select: { providerCustomerId: true },
      }),
    ]);
    for (const intent of organizationIntents) {
      addOwned(intent.providerCustomerId);
    }
    for (const ownership of organizationOwnerships) {
      addOwned(ownership.providerCustomerId);
    }
    if (owned.size === 0) {
      return [];
    }
    const customerIds = [...owned];
    const [otherSubscriptions, otherIntents, otherOwnerships, otherHistory] = await Promise.all([
      this.prisma.subscription.findMany({
        where: {
          providerCustomerId: { in: customerIds },
          organizationId: { not: organizationId },
        },
        select: { providerCustomerId: true },
      }),
      this.prisma.billingCheckoutIntent.findMany({
        where: {
          providerCustomerId: { in: customerIds },
          organizationId: { not: organizationId },
        },
        select: { providerCustomerId: true },
      }),
      this.prisma.billingCustomerOwnership.findMany({
        where: {
          providerCustomerId: { in: customerIds },
          organizationId: { not: organizationId },
        },
        select: { providerCustomerId: true },
      }),
      this.prisma.billingVerifiedHistory.findMany({
        where: {
          providerCustomerId: { in: customerIds },
          organizationId: { not: organizationId },
        },
        select: { providerCustomerId: true },
      }),
    ]);
    const shared = new Set<string>();
    const addShared = (providerCustomerId: string | null | undefined) => {
      if (typeof providerCustomerId === "string" && providerCustomerId.length > 0) {
        shared.add(providerCustomerId);
      }
    };
    for (const subscription of otherSubscriptions) {
      addShared(subscription.providerCustomerId);
    }
    for (const intent of otherIntents) {
      addShared(intent.providerCustomerId);
    }
    for (const ownership of otherOwnerships) {
      addShared(ownership.providerCustomerId);
    }
    for (const history of otherHistory) {
      addShared(history.providerCustomerId);
    }
    return customerIds.filter((providerCustomerId) => !shared.has(providerCustomerId));
  }

  private async sendCustomerBindingAlert(organizationId: string): Promise<void> {
    if (this.alerts === undefined) {
      return;
    }
    await this.alerts
      .send("billing.customer_binding_conflict", organizationId, { organizationId })
      .catch(() => undefined);
  }

  private async readCheckoutState(
    db: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    providerName: string,
  ): Promise<CheckoutState> {
    const row = await db.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, status: true, providerSubscriptionId: true, providerCustomerId: true },
    });
    const intents = await db.billingCheckoutIntent.findMany({
      where: {
        organizationId,
        provider: providerName,
        status: { in: ["open", "completed", CHECKOUT_INTENT_OPERATOR_STATE, CHECKOUT_INTENT_REFUSED_STATE] },
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        providerTransactionId: true,
        providerSubscriptionId: true,
        providerCustomerId: true,
        plan: true,
        interval: true,
        extraSeats: true,
        status: true,
        createdAt: true,
      },
    });
    // Copies, so the state stays what was read even if the rows change later.
    const purchaseIntents = intents.filter(
      (intent) => !isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId),
    );
    return {
      row: row === null ? null : { ...row, providerCustomerId: row.providerCustomerId ?? null },
      intents: purchaseIntents.map((intent) => ({
        ...intent,
        providerCustomerId: intent.providerCustomerId ?? null,
      })),
    };
  }

  // A short transaction under the organization lock: closes the canceled intents, then lets
  // the caller decide from freshly read state.
  private async commitCheckout<T>(
    organizationId: string,
    providerName: string,
    canceled: readonly string[],
    decide: (tx: Prisma.TransactionClient, current: CheckoutState) => Promise<T>,
  ): Promise<T> {
    const commit = this.prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, organizationId);
        await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
        const current = await this.readCheckoutState(tx, organizationId, providerName);
        for (const intent of current.intents) {
          if (intent.status === "open" && canceled.includes(intent.id)) {
            await tx.billingCheckoutIntent.update({ where: { id: intent.id }, data: { status: "closed" } });
          }
        }
        return decide(tx, current);
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
    return commit.catch((error) => {
      // ApiErrorException carries deliberate owner-facing billing refusals; preserve them.
      if (error instanceof ApiErrorException) throw error;
      throw providerError();
    });
  }

  private async artifactsClaimedForPurge(
    db: Pick<Prisma.TransactionClient, "artifact">,
    organizationId: string,
  ): Promise<boolean> {
    return (await db.artifact.findFirst({
      where: { organizationId, deletionClaim: { not: null } },
      select: { id: true },
    })) !== null;
  }

  private async staleCreatingAttempts(
    organizationId: string,
    providerName: string,
  ): Promise<CreatingAttempt[]> {
    const cutoff = new Date(this.clock.now().getTime() - CHECKOUT_EXPIRY_MS);
    const attempts = await this.prisma.billingCheckoutIntent.findMany({
      where: {
        organizationId,
        provider: providerName,
        status: "creating",
        createdAt: { lte: cutoff },
      },
      select: {
        id: true,
        organizationId: true,
        providerTransactionId: true,
        providerCustomerId: true,
        plan: true,
        interval: true,
        extraSeats: true,
        expectedItems: true,
        transactionDispatched: true,
        transactionSendRefused: true,
        sendDeadlineAt: true,
      },
      orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
    });
    return attempts.map((attempt) => ({
      id: attempt.id,
      organizationId: attempt.organizationId,
      providerTransactionId: attempt.providerTransactionId,
      providerCustomerId: attempt.providerCustomerId ?? null,
      transactionDispatched: attempt.transactionDispatched ?? false,
      transactionSendRefused: attempt.transactionSendRefused ?? false,
      sendDeadlineAt: attempt.sendDeadlineAt ?? null,
      plan: attempt.plan,
      interval: attempt.interval,
      extraSeats: attempt.extraSeats,
      expectedItems: attempt.expectedItems ?? null,
    }));
  }

  private async unresolvedCreatingAttemptState(
    db: Pick<Prisma.TransactionClient, "billingCheckoutIntent" | "billingCustomerOwnership">,
    organizationId: string,
    providerName: string,
  ): Promise<"none" | "blocked" | "recovery_pending"> {
    const attempts = await db.billingCheckoutIntent.findMany({
      where: {
        organizationId,
        provider: providerName,
        status: { in: ["creating", CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE] },
      },
      select: {
        id: true,
        status: true,
        providerCustomerId: true,
        transactionSendRefused: true,
        transactionDispatched: true,
      },
    });
    for (const attempt of attempts) {
      if (attempt.status === "creating") {
        return "blocked";
      }
      if (
        attempt.transactionSendRefused !== true ||
        attempt.transactionDispatched !== false ||
        attempt.providerCustomerId === null
      ) {
        return "recovery_pending";
      }
      const ownership = await db.billingCustomerOwnership.findUnique({
        where: {
          provider_providerCustomerId: {
            provider: providerName,
            providerCustomerId: attempt.providerCustomerId,
          },
        },
        select: { organizationId: true, providerCustomerId: true, source: true },
      });
      if (!hasCheckoutCustomerOwnership(ownership, organizationId, attempt.providerCustomerId)) {
        return "recovery_pending";
      }
      const closed = await db.billingCheckoutIntent.updateMany({
        where: {
          id: attempt.id,
          organizationId,
          provider: providerName,
          status: CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
          providerCustomerId: attempt.providerCustomerId,
          transactionSendRefused: true,
          transactionDispatched: false,
        },
        data: { status: "closed" },
      });
      if (closed.count !== 1) {
        return "blocked";
      }
    }
    return "none";
  }

  private async persistReturnedSession(
    organizationId: string,
    attempt: CheckoutAttemptCreated,
    session: CheckoutSessionResult,
  ): Promise<void> {
    await updateCreatingAttempt(
      this.prisma,
      {
        id: attempt.intentId,
        organizationId,
        providerTransactionId: attempt.providerTransactionId,
        transactionDispatched: true,
      },
      {
        providerTransactionId: session.providerTransactionId,
        ...(session.providerCustomerId === null
          ? {}
          : { providerCustomerId: session.providerCustomerId }),
      },
    );
  }

  private async alertCreatingAttemptExpired(
    intentId: string,
    organizationId: string,
  ): Promise<void> {
    if (this.alerts === undefined) {
      return;
    }
    await this.alerts
      .send("checkout.creating_expired", intentId, { organizationId })
      .catch(() => undefined);
  }

  private async alertCheckoutIntentMismatch(
    intentId: string,
    organizationId: string,
  ): Promise<void> {
    if (this.alerts === undefined) {
      return;
    }
    await this.alerts
      .send(CHECKOUT_INTENT_MISMATCH_CONDITION, intentId, { organizationId })
      .catch(() => undefined);
  }

  private async deleteCreatingAttempt(
    organizationId: string,
    providerName: string,
    intentId: string,
    providerTransactionId: string,
    transactionDispatched: boolean,
  ): Promise<void> {
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await lockOrganization(tx, organizationId);
          await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
          await tx.billingCheckoutIntent.deleteMany({
            where: {
              id: intentId,
              organizationId,
              provider: providerName,
              providerTransactionId,
              status: "creating",
              transactionDispatched,
            },
          });
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
    } catch {
      // Leave the attempt unresolved; purge stays blocked until reconciliation resolves it.
    }
  }

  private async readHeldPendingChange(organizationId: string): Promise<HeldPendingChange | null> {
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: {
        providerSubscriptionId: true,
        pendingOperationId: true,
        pendingDispatchDeadlineAt: true,
        pendingDispatchMayHaveSent: true,
        pendingSettledAt: true,
        pendingSeatLimit: true,
        pendingSeatLimitAt: true,
        pendingPlan: true,
        pendingInterval: true,
        pendingExtraSeats: true,
      },
    });
    if (
      row === null ||
      row.providerSubscriptionId === null ||
      row.pendingOperationId === null ||
      row.pendingSeatLimit === null ||
      row.pendingSeatLimitAt === null
    ) {
      return null;
    }
    return {
      providerSubscriptionId: row.providerSubscriptionId,
      marker: {
        pendingOperationId: row.pendingOperationId,
        pendingDispatchDeadlineAt: row.pendingDispatchDeadlineAt ?? null,
        pendingDispatchMayHaveSent: row.pendingDispatchMayHaveSent ?? false,
        pendingSettledAt: row.pendingSettledAt ?? null,
        pendingSeatLimit: row.pendingSeatLimit,
        pendingSeatLimitAt: row.pendingSeatLimitAt,
        pendingPlan: row.pendingPlan ?? null,
        pendingInterval: row.pendingInterval ?? null,
        pendingExtraSeats: row.pendingExtraSeats ?? null,
      },
    };
  }

  private async readStoredState(organizationId: string): Promise<StoredState | null> {
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: STORED_STATE_SELECT,
    });
    return row === null ? null : storedState(row);
  }

  // Sends one provider PATCH under a held reservation. The adapter calls onDispatch after its own
  // preparation and immediately before the send, and only that records that the PATCH may have been
  // sent, together with the deadline past which the adapter refuses to send. Until it commits,
  // nothing was sent, so any failure releases the reservation. It also releases on a definitive
  // rejection or a known-unsent result. Ambiguous outcomes leave it held until a conclusive
  // provider read or operator resolution.
  private async dispatchPlanChange(
    provider: BillingProvider,
    organizationId: string,
    pending: HeldPendingChange,
    change: ChangeRequest,
  ): Promise<void> {
    let recorded = false;
    const changeOptions: ChangePlanOptions = {
      operationId: pending.marker.pendingOperationId,
      onDispatch: async () => {
        const dispatchDeadlineAt = new Date(
          this.clock.now().getTime() + PENDING_CHANGE_SETTLE_MS,
        );
        await this.prisma.$transaction(async (tx) => {
          await lockOrganization(tx, organizationId);
          const updated = await tx.subscription.updateMany({
            where: {
              organizationId,
              pendingOperationId: pending.marker.pendingOperationId,
              pendingSeatLimitAt: pending.marker.pendingSeatLimitAt,
              pendingDispatchDeadlineAt: null,
              pendingDispatchMayHaveSent: false,
              pendingSettledAt: null,
            },
            data: { pendingDispatchMayHaveSent: true, pendingDispatchDeadlineAt: dispatchDeadlineAt },
          });
          if (updated.count !== 1) {
            throw billingError(
              409,
              "PLAN_CHANGE_IN_PROGRESS",
              PREVIOUS_PLAN_CHANGE_MESSAGE,
            );
          }
        });
        recorded = true;
        // The adapter reads this after onDispatch and refuses to send once it has passed.
        changeOptions.deadline = dispatchDeadlineAt.getTime();
      },
    };
    try {
      await provider.changePlan(
        {
          providerSubscriptionId: pending.providerSubscriptionId,
          plan: change.plan,
          interval: change.interval,
          extraSeats: change.extraSeats,
        },
        changeOptions,
      );
      await this.prisma.$transaction(async (tx) => {
        await lockOrganization(tx, organizationId);
        await tx.subscription.updateMany({
          where: {
            organizationId,
            pendingOperationId: pending.marker.pendingOperationId,
            pendingSeatLimitAt: pending.marker.pendingSeatLimitAt,
            pendingDispatchMayHaveSent: true,
          },
          data: { pendingSettledAt: this.clock.now() },
        });
      });
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      if (!recorded || isKnownUnsentProviderError(error) || isDefinitiveProviderRejection(error)) {
        // Tried twice. If both fail, a reservation that recorded no dispatch is retired once old.
        const release = () =>
          this.prisma.$transaction(async (tx) => {
            await lockOrganization(tx, organizationId);
            await tx.subscription.updateMany({
              where: {
                organizationId,
                pendingOperationId: pending.marker.pendingOperationId,
                pendingSeatLimitAt: pending.marker.pendingSeatLimitAt,
                pendingSettledAt: null,
              },
              data: {
                pendingOperationId: null,
                pendingDispatchDeadlineAt: null,
                pendingDispatchMayHaveSent: false,
                pendingSettledAt: null,
                pendingSeatLimit: null,
                pendingSeatLimitAt: null,
                pendingPlan: null,
                pendingInterval: null,
                pendingExtraSeats: null,
              },
            });
          });
        await release().catch(release).catch(() => undefined);
      }
      throw providerError();
    }
  }

  // Reads the subscription from the provider and applies it, which also settles or drops a pending
  // change when that read can decide it. Null, with nothing changed, when it cannot be read.
  // beforeApply runs between the read and applying it, and may refuse the request.
  private async refreshSubscription(
    provider: BillingProvider,
    organizationId: string,
    providerSubscriptionId: string,
    beforeApply?: () => Promise<void>,
  ): Promise<SubscriptionSnapshot | null> {
    try {
      const pendingSubscription = await this.prisma.subscription.findUnique({
        where: { organizationId },
        select: {
          pendingOperationId: true,
          pendingSeatLimitAt: true,
          pendingDispatchDeadlineAt: true,
          pendingDispatchMayHaveSent: true,
        },
      });
      const pendingRead =
        pendingSubscription !== null && pendingSubscription.pendingSeatLimitAt != null
          ? {
              pendingOperationId: pendingSubscription.pendingOperationId ?? null,
              pendingSeatLimitAt: pendingSubscription.pendingSeatLimitAt,
              pendingDispatchDeadlineAt: pendingSubscription.pendingDispatchDeadlineAt ?? null,
              pendingDispatchMayHaveSent: pendingSubscription.pendingDispatchMayHaveSent ?? false,
            }
          : null;
      const readAt = this.clock.now();
      const snapshot = await provider.getSubscription(providerSubscriptionId);
      if (snapshot === null) {
        return null;
      }
      await beforeApply?.();
      await this.billing.applySnapshot(
        provider.name,
        { ...snapshot, organizationId },
        false,
        readAt,
        undefined,
        pendingRead,
      );
      return snapshot;
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      return null;
    }
  }

  private configuredProvider(): BillingProvider {
    if (this.provider === null) {
      throw billingError(404, "BILLING_NOT_CONFIGURED", NOT_CONFIGURED_MESSAGE);
    }
    return this.provider;
  }

  private async requireMemberSession(request: JsonRequest): Promise<ActorWithOrganization> {
    if (this.actors.hasCredentialHeader(request)) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", SESSION_MESSAGE);
    }
    const actor = await this.actors.requireOrganizationActor(request);
    if (actor.via !== "session" || actor.sessionId === null) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", SESSION_MESSAGE);
    }
    return actor;
  }

  private async requireOwnerSession(request: JsonRequest): Promise<{ actor: ActorWithOrganization; email: string; emailVerified: boolean }> {
    const actor = await this.requireMemberSession(request);
    const membership = actor.membershipId === null
      ? null
      : await this.prisma.member.findUnique({
          where: { id: actor.membershipId },
          select: { role: true, user: { select: { email: true, emailVerified: true } } },
        });
    if (membership === null || membership.role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    return { actor, email: membership.user.email, emailVerified: membership.user.emailVerified };
  }

  private async requireProviderSubscription(organizationId: string, requireCustomer: boolean): Promise<ProviderSubscription> {
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, providerCustomerId: true, providerSubscriptionId: true, plan: true, interval: true, extraSeats: true },
    });
    if (
      row === null ||
      row.provider === "grant" ||
      row.providerSubscriptionId === null ||
      (requireCustomer && row.providerCustomerId === null)
    ) {
      throw billingError(404, "SUBSCRIPTION_NOT_FOUND", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    }
    return {
      providerSubscriptionId: row.providerSubscriptionId,
      providerCustomerId: row.providerCustomerId,
      plan: row.plan,
      interval: row.interval,
      extraSeats: row.extraSeats,
    };
  }

  private async hasSeatCapacity(
    organizationId: string,
    plan: PlanKey,
    extraSeats: number,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const used = await countSeatsInUse(tx ?? this.prisma, organizationId);
    return seatCount(plan, extraSeats) >= used.members + used.pending;
  }

  private async assertSeatCapacity(
    organizationId: string,
    plan: PlanKey,
    extraSeats: number,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!(await this.hasSeatCapacity(organizationId, plan, extraSeats, tx))) {
      throw new ApiErrorException(409, "LIMIT_REACHED", SEATS_FULL_MESSAGE);
    }
  }
}
