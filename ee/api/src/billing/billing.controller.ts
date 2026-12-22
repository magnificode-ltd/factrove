import type { Prisma } from "@prisma/client";
import { Controller, Delete, Get, HttpCode, Inject, Post, Put, Query, Req } from "@nestjs/common";
import {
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
import { BILLING_PROVIDER, type BillingProvider, type CheckoutSessionResult, type CheckoutTransaction, type SubscriptionSnapshot } from "./provider/billing-provider.js";
import { BillingRateLimiter } from "./billing-rate-limit.js";
import { CLOCK, type Clock } from "./clock.js";
import { countSeatsInUse } from "./plan-entitlements.js";
import { lockOrganization } from "./purge-port.js";
import { isPlanKey, planDisplay, plans, seatCount, type PlanKey } from "./plans.js";
import { CHECKOUT_EXPIRY_MS } from "./reconciliation.js";

type JsonRequest = {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type ChangeRequest = {
  plan: PlanKey;
  interval: "month" | "year";
  extraSeats: number;
};

type ProviderSubscription = {
  providerSubscriptionId: string;
  providerCustomerId: string | null;
  plan: string;
  extraSeats: number;
};

type CheckoutOutcome =
  | { result: "redirect"; url: string }
  | { result: "subscription_exists" }
  | { result: "provider_error" }
  | { result: "seats_full" }
  // What the attempt read changed while it was talking to the provider.
  | { result: "stale" };

type CheckoutOwner = { organizationId: string; email: string };

type CheckoutState = {
  row: { provider: string; status: string; providerSubscriptionId: string | null } | null;
  intents: Array<{
    id: string;
    providerTransactionId: string;
    providerSubscriptionId: string | null;
    plan: string;
    interval: string;
    extraSeats: number;
    status: string;
    createdAt: Date;
  }>;
};

type CancelCheckoutOutcome = "canceled" | "subscription_exists" | "provider_error";

type BillingErrorCode =
  | ApiErrorCode
  | "BILLING_NOT_CONFIGURED"
  | "PLAN_CHANGE_IN_PROGRESS"
  | "SUBSCRIPTION_EXISTS"
  | "SUBSCRIPTION_NOT_FOUND"
  | "PROVIDER_ERROR";

const INVALID_REQUEST_MESSAGE = "The request body is invalid.";
const SESSION_MESSAGE = "Billing requires a browser session.";
const OWNER_MESSAGE = "Only an owner can manage billing.";
const NOT_CONFIGURED_MESSAGE = "Billing is not configured.";
const SUBSCRIPTION_EXISTS_MESSAGE = "The organization already has an active subscription.";
const SUBSCRIPTION_NOT_FOUND_MESSAGE = "No active subscription was found.";
const PREVIOUS_PLAN_CHANGE_MESSAGE = "A previous subscription change is still being applied.";
const PLAN_CHANGE_RECOVERY_WINDOW_MS = 15 * 60 * 1000;
const SEATS_FULL_MESSAGE = "This change does not include enough seats for the organization.";
const PROVIDER_ERROR_MESSAGE = "Billing provider request failed. Try again.";

function billingError(status: number, code: BillingErrorCode, message: string): ApiErrorException {
  return new ApiErrorException(status, code as ApiErrorCode, message);
}

function invalidRequest(): ApiErrorException {
  return new ApiErrorException(400, "INVALID_REQUEST", INVALID_REQUEST_MESSAGE);
}

function providerError(): ApiErrorException {
  return billingError(502, "PROVIDER_ERROR", PROVIDER_ERROR_MESSAGE);
}

function isDefinitiveProviderRejection(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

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
): Promise<CancelCheckoutOutcome> {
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

function uncancelable(status: string): CancelCheckoutOutcome {
  return status === "paid" || status === "completed" || status === "billed"
    ? "subscription_exists"
    : "provider_error";
}

// Reads first, so only an unpaid transaction is ever sent a cancel.
async function cancelUnpaidCheckout(
  provider: BillingProvider,
  providerTransactionId: string,
): Promise<CancelCheckoutOutcome> {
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
  ) {}

  @Get("billing/availability")
  getAvailability(): { enabled: true } {
    return { enabled: true };
  }

  @Get("billing/subscription")
  async getSubscription(@Req() request: JsonRequest): Promise<unknown> {
    const actor = await this.requireMemberSession(request);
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
      },
    });
    const membership = actor.membershipId === null
      ? null
      : await this.prisma.member.findUnique({
          where: { id: actor.membershipId },
          select: { role: true },
        });
    const canManage = membership?.role === "owner";
    const openCheckout =
      canManage &&
      !hasLiveSubscription(row) &&
      (await this.prisma.billingCheckoutIntent.findFirst({
        where: { organizationId: actor.organization.id, provider: provider.name, status: "open" },
        select: { id: true },
      })) !== null;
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
      canManage,
      ...(openCheckout ? { openCheckout } : {}),
    });
  }

  @Get("billing/plans")
  async listPlans(
    @Req() request: JsonRequest,
    @Query("display") display?: unknown,
  ): Promise<unknown> {
    await this.requireMemberSession(request);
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
    await this.requireMemberSession(request);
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
  async cancelCheckoutSession(@Req() request: JsonRequest): Promise<void> {
    const owner = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    const organizationId = owner.actor.organization.id;
    const outcome = await this.limits.run(organizationId, "cancel", async (): Promise<CancelCheckoutOutcome> => {
      const seen = await this.readCheckoutState(this.prisma, organizationId, provider.name);
      // A paid checkout is no longer open, so an empty list alone does not mean nothing was bought.
      if (hasLiveSubscription(seen.row)) {
        return "subscription_exists";
      }
      const canceled: string[] = [];
      let result: CancelCheckoutOutcome = "canceled";
      for (const intent of seen.intents.filter((candidate) => candidate.status === "open")) {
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
    if (outcome === "provider_error") {
      throw providerError();
    }
  }

  @Post("billing/portal-sessions")
  @HttpCode(201)
  async createPortalSession(@Req() request: JsonRequest): Promise<unknown> {
    const actor = await this.requireOwnerSession(request);
    const provider = this.configuredProvider();
    const subscription = await this.requireProviderSubscription(actor.actor.organization.id, true);
    return this.limits.run(actor.actor.organization.id, "portal", async () => {
      try {
        const result = await provider.createPortalSession({
          providerCustomerId: subscription.providerCustomerId as string,
          providerSubscriptionId: subscription.providerSubscriptionId,
        });
        return billingRedirectResponseSchema.parse(result);
      } catch {
        throw providerError();
      }
    });
  }

  @Post("billing/plan-change-previews")
  @HttpCode(200)
  async previewPlanChange(@Req() request: JsonRequest): Promise<unknown> {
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
        return planChangePreviewResponseSchema.parse({
          amountDueNow: preview.amountDueNow,
          currency: preview.currency,
          nextBilledAt: preview.nextBilledAt === null ? null : preview.nextBilledAt.toISOString(),
        });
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
      select: {
        provider: true,
        providerSubscriptionId: true,
        plan: true,
        extraSeats: true,
        pendingSeatLimit: true,
        pendingSeatLimitAt: true,
        pendingPlan: true,
        pendingInterval: true,
        pendingExtraSeats: true,
      },
    });
    if (
      storedSubscription === null ||
      storedSubscription.provider === "grant" ||
      storedSubscription.providerSubscriptionId === null
    ) {
      throw billingError(404, "SUBSCRIPTION_NOT_FOUND", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    }

    let pendingMarker: {
      pendingSeatLimit: number;
      pendingSeatLimitAt: Date;
      pendingPlan: string | null;
      pendingInterval: string | null;
      pendingExtraSeats: number | null;
    } | null = null;
    let pendingOutcome: "settled" | "retryable" | null = null;
    if (
      storedSubscription.pendingSeatLimit !== null &&
      storedSubscription.pendingSeatLimit !== undefined
    ) {
      if (
        storedSubscription.pendingSeatLimitAt === null ||
        storedSubscription.pendingSeatLimitAt === undefined
      ) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
      pendingMarker = {
        pendingSeatLimit: storedSubscription.pendingSeatLimit,
        pendingSeatLimitAt: storedSubscription.pendingSeatLimitAt,
        pendingPlan: storedSubscription.pendingPlan ?? null,
        pendingInterval: storedSubscription.pendingInterval ?? null,
        pendingExtraSeats: storedSubscription.pendingExtraSeats ?? null,
      };
      let snapshot: SubscriptionSnapshot | null;
      try {
        snapshot = await provider.getSubscription(storedSubscription.providerSubscriptionId);
      } catch {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
      if (snapshot === null) {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
      const termsDiffer =
        snapshot.plan !== storedSubscription.plan ||
        snapshot.extraSeats !== storedSubscription.extraSeats;
      const hasPendingTarget =
        pendingMarker.pendingPlan !== null ||
        pendingMarker.pendingInterval !== null ||
        pendingMarker.pendingExtraSeats !== null;
      const matchesPendingTarget =
        pendingMarker.pendingPlan !== null &&
        pendingMarker.pendingInterval !== null &&
        pendingMarker.pendingExtraSeats !== null &&
        snapshot.plan === pendingMarker.pendingPlan &&
        snapshot.interval === pendingMarker.pendingInterval &&
        snapshot.extraSeats === pendingMarker.pendingExtraSeats;
      const previousChangeApplied =
        hasPendingTarget ? matchesPendingTarget : termsDiffer;
      if (
        snapshot.status === "canceled" ||
        (snapshot.occurredAt.getTime() > pendingMarker.pendingSeatLimitAt.getTime() &&
          previousChangeApplied)
      ) {
        pendingOutcome = "settled";
      } else if (
        !termsDiffer &&
        this.clock.now().getTime() - pendingMarker.pendingSeatLimitAt.getTime() >
          PLAN_CHANGE_RECOVERY_WINDOW_MS
      ) {
        pendingOutcome = "retryable";
      } else {
        throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
      }
    }

    const pending = await this.prisma.$transaction(async (tx) => {
      await lockOrganization(tx, organizationId);
      await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
      const subscription = await tx.subscription.findUnique({
        where: { organizationId },
        select: {
          provider: true,
          providerSubscriptionId: true,
          plan: true,
          extraSeats: true,
          pendingSeatLimit: true,
          pendingSeatLimitAt: true,
          pendingPlan: true,
          pendingInterval: true,
          pendingExtraSeats: true,
        },
      });
      if (
        subscription === null ||
        subscription.provider === "grant" ||
        subscription.providerSubscriptionId === null
      ) {
        throw billingError(404, "SUBSCRIPTION_NOT_FOUND", SUBSCRIPTION_NOT_FOUND_MESSAGE);
      }
      if (
        subscription.pendingSeatLimit !== null &&
        subscription.pendingSeatLimit !== undefined
      ) {
        if (pendingMarker === null || pendingOutcome === null) {
          throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
        }
        if (
          subscription.pendingSeatLimit !== pendingMarker.pendingSeatLimit ||
          subscription.pendingSeatLimitAt === null ||
          subscription.pendingSeatLimitAt === undefined ||
          subscription.pendingSeatLimitAt.getTime() !==
            pendingMarker.pendingSeatLimitAt.getTime() ||
          (subscription.pendingPlan ?? null) !== pendingMarker.pendingPlan ||
          (subscription.pendingInterval ?? null) !== pendingMarker.pendingInterval ||
          (subscription.pendingExtraSeats ?? null) !== pendingMarker.pendingExtraSeats
        ) {
          throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
        }
        if (pendingOutcome === "settled") {
          const cleared = await tx.subscription.updateMany({
            where: {
              organizationId,
              pendingSeatLimit: pendingMarker.pendingSeatLimit,
              pendingSeatLimitAt: pendingMarker.pendingSeatLimitAt,
              pendingPlan: pendingMarker.pendingPlan,
              pendingInterval: pendingMarker.pendingInterval,
              pendingExtraSeats: pendingMarker.pendingExtraSeats,
            },
            data: {
              pendingSeatLimit: null,
              pendingSeatLimitAt: null,
              pendingPlan: null,
              pendingInterval: null,
              pendingExtraSeats: null,
            },
          });
          if (cleared.count !== 1) {
            throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
          }
        }
      }
      if (pendingOutcome === "retryable") {
        if (
          pendingMarker === null ||
          pendingMarker.pendingPlan !== change.plan ||
          pendingMarker.pendingInterval !== change.interval ||
          pendingMarker.pendingExtraSeats !== change.extraSeats
        ) {
          throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
        }
      }
      const currentSeats = isPlanKey(subscription.plan)
        ? seatCount(subscription.plan, subscription.extraSeats)
        : requestedSeats;
      await this.assertSeatCapacity(organizationId, change.plan, change.extraSeats, tx);
      const pendingSeatLimitAt = this.clock.now();
      let pendingSeatLimit = Math.min(currentSeats, requestedSeats);
      let pendingPlan: string | null = change.plan;
      let pendingInterval: string | null = change.interval;
      let pendingExtraSeats: number | null = change.extraSeats;
      if (pendingOutcome === "retryable" && pendingMarker !== null) {
        pendingSeatLimit = pendingMarker.pendingSeatLimit;
        pendingPlan = pendingMarker.pendingPlan;
        pendingInterval = pendingMarker.pendingInterval;
        pendingExtraSeats = pendingMarker.pendingExtraSeats;
        const replaced = await tx.subscription.updateMany({
          where: {
            organizationId,
            pendingSeatLimit: pendingMarker.pendingSeatLimit,
            pendingSeatLimitAt: pendingMarker.pendingSeatLimitAt,
            pendingPlan: pendingMarker.pendingPlan,
            pendingInterval: pendingMarker.pendingInterval,
            pendingExtraSeats: pendingMarker.pendingExtraSeats,
          },
          data: {
            pendingSeatLimit,
            pendingSeatLimitAt,
            pendingPlan,
            pendingInterval,
            pendingExtraSeats,
          },
        });
        if (replaced.count !== 1) {
          throw billingError(409, "PLAN_CHANGE_IN_PROGRESS", PREVIOUS_PLAN_CHANGE_MESSAGE);
        }
      } else {
        await tx.subscription.update({
          where: { organizationId },
          data: {
            pendingSeatLimit,
            pendingSeatLimitAt,
            pendingPlan,
            pendingInterval,
            pendingExtraSeats,
          },
        });
      }
      return {
        providerSubscriptionId: subscription.providerSubscriptionId,
        pendingSeatLimit,
        pendingSeatLimitAt,
        pendingPlan,
        pendingInterval,
        pendingExtraSeats,
        retry: pendingOutcome === "retryable",
      };
    });
    try {
      await provider.changePlan({
        providerSubscriptionId: pending.providerSubscriptionId,
        plan: change.plan,
        interval: change.interval,
        extraSeats: change.extraSeats,
      });
      return changeSubscriptionResponseSchema.parse({ status: "pending" });
    } catch (error) {
      if (
        pending.pendingSeatLimitAt !== null &&
        !pending.retry &&
        isDefinitiveProviderRejection(error)
      ) {
        await this.prisma
          .$transaction(async (tx) => {
            await lockOrganization(tx, organizationId);
            await tx.subscription.updateMany({
              where: {
                organizationId,
                pendingSeatLimit: pending.pendingSeatLimit,
                pendingSeatLimitAt: pending.pendingSeatLimitAt,
                pendingPlan: pending.pendingPlan,
                pendingInterval: pending.pendingInterval,
                pendingExtraSeats: pending.pendingExtraSeats,
              },
              data: {
                pendingSeatLimit: null,
                pendingSeatLimitAt: null,
                pendingPlan: null,
                pendingInterval: null,
                pendingExtraSeats: null,
              },
            });
          })
          .catch(() => undefined);
      }
      throw providerError();
    }
  }

  // No database transaction is open, and no connection is held, across any provider call here:
  // read, call the provider, then commit under the organization lock only if what was read still holds.
  private async attemptCheckout(
    provider: BillingProvider,
    owner: CheckoutOwner,
    change: ChangeRequest,
  ): Promise<CheckoutOutcome> {
    const { organizationId } = owner;
    const seen = await this.readCheckoutState(this.prisma, organizationId, provider.name);
    const { row } = seen;
    if (hasLiveSubscription(row)) {
      return { result: "subscription_exists" };
    }
    for (const intent of seen.intents.filter((candidate) => candidate.status === "completed")) {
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
      if (
        transaction !== null &&
        (
          transaction.status === "paid" ||
          transaction.status === "completed" ||
          transaction.status === "billed"
        )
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
      return this.commitCheckout(organizationId, provider.name, canceled, async (tx, current) => {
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
      });
    }

    let session: CheckoutSessionResult;
    try {
      session = await provider.createCheckoutSession({
        organizationId,
        email: owner.email,
        plan: change.plan,
        interval: change.interval,
        extraSeats: change.extraSeats,
      });
    } catch {
      return settle({ result: "provider_error" });
    }
    let outcome: CheckoutOutcome;
    try {
      outcome = await this.commitCheckout(organizationId, provider.name, canceled, async (tx, current) => {
        if (hasLiveSubscription(current.row)) {
          return { result: "subscription_exists" };
        }
        // Any open intent left here was committed by someone else, so only theirs stays payable.
        if (checkoutStateChanged(seen, current, canceled)) {
          return { result: "stale" };
        }
        if (!(await this.hasSeatCapacity(organizationId, change.plan, change.extraSeats, tx))) {
          return { result: "seats_full" };
        }
        await tx.billingCheckoutIntent.create({
          data: {
            organizationId,
            provider: provider.name,
            providerTransactionId: session.providerTransactionId,
            providerCustomerId: session.providerCustomerId,
            plan: change.plan,
            interval: change.interval,
            extraSeats: change.extraSeats,
            expectedItems: session.items as unknown as Prisma.InputJsonValue,
            status: "open",
          },
        });
        return { result: "redirect", url: session.url };
      });
    } catch {
      await discardProviderCheckout(provider, session.providerTransactionId);
      throw providerError();
    }
    if (outcome.result !== "redirect") {
      await discardProviderCheckout(provider, session.providerTransactionId);
    }
    return outcome;
  }

  private async readCheckoutState(
    db: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    providerName: string,
  ): Promise<CheckoutState> {
    const row = await db.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, status: true, providerSubscriptionId: true },
    });
    const intents = await db.billingCheckoutIntent.findMany({
      where: { organizationId, provider: providerName, status: { in: ["open", "completed"] } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        providerTransactionId: true,
        providerSubscriptionId: true,
        plan: true,
        interval: true,
        extraSeats: true,
        status: true,
        createdAt: true,
      },
    });
    // Copies, so the state stays what was read even if the rows change later.
    return { row: row === null ? null : { ...row }, intents: intents.map((intent) => ({ ...intent })) };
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
    return commit.catch(() => {
      throw providerError();
    });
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

  private async requireOwnerSession(request: JsonRequest): Promise<{ actor: ActorWithOrganization; email: string }> {
    const actor = await this.requireMemberSession(request);
    const membership = actor.membershipId === null
      ? null
      : await this.prisma.member.findUnique({
          where: { id: actor.membershipId },
          select: { role: true, user: { select: { email: true } } },
        });
    if (membership === null || membership.role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    return { actor, email: membership.user.email };
  }

  private async requireProviderSubscription(organizationId: string, requireCustomer: boolean): Promise<ProviderSubscription> {
    const row = await this.prisma.subscription.findUnique({
      where: { organizationId },
      select: { provider: true, providerCustomerId: true, providerSubscriptionId: true, plan: true, extraSeats: true },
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
