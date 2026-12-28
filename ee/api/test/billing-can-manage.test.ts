import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { billingSubscriptionResponseSchema } from "@factrove/contracts";
import type { ActorService, ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingController } from "../src/billing/billing.controller.js";
import {
  CHECKOUT_INTENT_OPERATOR_STATE,
  CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
  CHECKOUT_INTENT_REFUSED_STATE,
} from "../src/billing/checkout-intents.js";
import type { Clock } from "../src/billing/clock.js";
import type {
  BillingProvider,
  CheckoutTransaction,
  CustomerBindingResult,
  OfferedPrice,
  TransactionDetails,
} from "../src/billing/provider/billing-provider.js";

const request = { headers: {} };
const originMainSubscriptionResponseSchema = billingSubscriptionResponseSchema
  .omit({ completedCheckoutTransactionId: true, pendingRecoveryTransactionId: true })
  .strict();

type SubscriptionRecord = {
  provider: string;
  status: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  providerUpdatedAt?: Date;
  plan?: string;
  interval?: string;
  extraSeats?: number;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  pendingOperationId?: string | null;
  pendingRecoveryTransactionId?: string | null;
  pendingSeatLimit?: number | null;
};

type ControllerOptions = {
  emailVerified?: boolean;
  otherSubscriptions?: Array<SubscriptionRecord & { organizationId: string }>;
  ownershipRows?: Array<{ organizationId: string; provider?: string; providerCustomerId: string; source?: string }>;
  historyRows?: Array<{
    organizationId: string;
    provider?: string;
    providerCustomerId: string;
    providerTransactionId: string;
    providerSubscriptionId?: string | null;
  }>;
  transaction?: (
    callback: (tx: unknown) => Promise<unknown>,
    options?: { isolationLevel?: string },
  ) => Promise<unknown>;
};

function sessionActor(organizationId: string, membershipId: string | null): ActorWithOrganization {
  return {
    via: "session",
    sessionId: "session_1",
    organizationStatus: "ready",
    apiKey: null,
    membershipId,
    organization: { id: organizationId, name: organizationId },
  } as unknown as ActorWithOrganization;
}

function createController(
  actor: ActorWithOrganization,
  memberRole: "owner" | "member" | null,
  provider: BillingProvider = {} as unknown as BillingProvider,
  openCheckoutIntent: {
    providerTransactionId: string;
    providerCustomerId?: string | null;
    providerSubscriptionId?: string | null;
  } | null = null,
  subscription: SubscriptionRecord | null = null,
  options: ControllerOptions = {},
) {
  const emailVerified = options.emailVerified ?? true;
  const memberFindUnique = vi.fn(async () =>
    memberRole === null
      ? null
      : {
          role: memberRole,
          user: { email: "owner@example.com", emailVerified },
        },
  );
  const subscriptionRow = subscription === null ? null : { ...subscription, organizationId: actor.organization.id };
  const subscriptionFindUnique = vi.fn(async () => subscriptionRow);
  const subscriptionCount = vi.fn(async () => 0);
  const subscriptionUpdateMany = vi.fn(async ({ where, data }: {
    where: {
      organizationId?: string;
      provider?: string;
      providerSubscriptionId?: string | null;
      providerCustomerId?: string | null;
      status?: string;
      providerUpdatedAt?: Date;
      pendingRecoveryTransactionId?: string | null;
      pendingSeatLimit?: null | number;
    };
    data: {
      pendingOperationId?: string | null;
      pendingRecoveryTransactionId?: string | null;
    };
  }) => {
    if (subscriptionRow === null || (where.organizationId !== undefined && subscriptionRow.organizationId !== where.organizationId)) {
      return { count: 0 };
    }
    if (where.provider !== undefined && subscriptionRow.provider !== where.provider) {
      return { count: 0 };
    }
    if (
      where.providerSubscriptionId !== undefined &&
      (subscriptionRow.providerSubscriptionId ?? null) !== where.providerSubscriptionId
    ) {
      return { count: 0 };
    }
    if (
      where.providerCustomerId !== undefined &&
      (subscriptionRow.providerCustomerId ?? null) !== where.providerCustomerId
    ) {
      return { count: 0 };
    }
    if (where.status !== undefined && subscriptionRow.status !== where.status) {
      return { count: 0 };
    }
    if (
      where.providerUpdatedAt !== undefined &&
      (!(subscriptionRow.providerUpdatedAt instanceof Date) ||
        subscriptionRow.providerUpdatedAt.getTime() !== where.providerUpdatedAt.getTime())
    ) {
      return { count: 0 };
    }
    if (
      where.pendingRecoveryTransactionId !== undefined &&
      (subscriptionRow.pendingRecoveryTransactionId ?? null) !== where.pendingRecoveryTransactionId
    ) {
      return { count: 0 };
    }
    if (where.pendingSeatLimit === null && (subscriptionRow.pendingSeatLimit ?? null) !== null) {
      return { count: 0 };
    }
    Object.assign(subscriptionRow, data);
    return { count: 1 };
  });
  const billingCheckoutIntentFindFirst = vi.fn(async ({ where }: {
    where: {
      organizationId: string;
      provider: string;
      status: string | { in: string[] };
      providerTransactionId?: string;
    };
  }) => {
    if (openCheckoutIntent === null) {
      return null;
    }
    const statuses = where.status === undefined
      ? []
      : typeof where.status === "string"
        ? [where.status]
        : Array.isArray(where.status)
          ? where.status
          : where.status.in;
    if (where.status !== undefined && !statuses.includes("open")) {
      return null;
    }
    if (
      where.providerTransactionId !== undefined &&
      openCheckoutIntent.providerTransactionId !== where.providerTransactionId
    ) {
      return null;
    }
    return {
      providerTransactionId: openCheckoutIntent.providerTransactionId,
      providerCustomerId: openCheckoutIntent.providerCustomerId ?? null,
      providerSubscriptionId: openCheckoutIntent.providerSubscriptionId ?? null,
      status: "open",
    };
  });
  const openIntentRows = openCheckoutIntent === null
    ? []
    : [{
        organizationId: actor.organization.id,
        provider: provider.name ?? "paddle",
        providerTransactionId: openCheckoutIntent.providerTransactionId,
        providerCustomerId: openCheckoutIntent.providerCustomerId ?? null,
        providerSubscriptionId: openCheckoutIntent.providerSubscriptionId ?? null,
        status: "open",
      }];
  const subscriptionRows = [
    ...(subscriptionRow === null ? [] : [subscriptionRow]),
    ...(options.otherSubscriptions ?? []),
  ];
  type Filter = {
    organizationId?: string | { not: string };
    provider?: string;
    providerCustomerId?: string | { in: string[] };
    status?: string | string[] | { in: string[] };
  };
  const matchesOrganizationAndProvider = (
    row: { organizationId: string; provider?: string | null },
    where: Filter,
  ) => {
    if (typeof where.organizationId === "string" && row.organizationId !== where.organizationId) {
      return false;
    }
    if (
      typeof where.organizationId === "object" &&
      row.organizationId === where.organizationId.not
    ) {
      return false;
    }
    return where.provider === undefined || row.provider === where.provider;
  };
  const matchesCustomerIds = (
    customerId: string | null,
    where: Filter,
  ) => where.providerCustomerId === undefined ||
    (typeof where.providerCustomerId === "string"
      ? where.providerCustomerId === customerId
      : where.providerCustomerId.in.includes(customerId ?? ""));
  const subscriptionFindMany = vi.fn(async ({ where }: { where: Filter }) =>
    subscriptionRows.filter((subscriptionRow) =>
      matchesOrganizationAndProvider(subscriptionRow, where) &&
      matchesCustomerIds(subscriptionRow.providerCustomerId, where),
    ),
  );
  type TableFilter = {
    organizationId?: string | { not: string };
    provider?: string;
    providerCustomerId?: string | { in: string[] };
    providerTransactionId?: string;
    providerSubscriptionId?: string | null;
    OR?: TableFilter[];
  };
  const matchesTableFilter = (
    row: {
      organizationId: string;
      provider: string;
      providerCustomerId?: string | null;
      providerTransactionId?: string | null;
      providerSubscriptionId?: string | null;
    },
    where: TableFilter,
  ): boolean => {
    if (typeof where.organizationId === "string" && row.organizationId !== where.organizationId) {
      return false;
    }
    if (
      typeof where.organizationId === "object" &&
      row.organizationId === where.organizationId.not
    ) {
      return false;
    }
    if (where.provider !== undefined && row.provider !== where.provider) {
      return false;
    }
    if (where.providerCustomerId !== undefined) {
      if (typeof where.providerCustomerId === "string") {
        if (row.providerCustomerId !== where.providerCustomerId) return false;
      } else if (!where.providerCustomerId.in.includes(row.providerCustomerId ?? "")) {
        return false;
      }
    }
    if (where.providerTransactionId !== undefined && row.providerTransactionId !== where.providerTransactionId) {
      return false;
    }
    if (where.providerSubscriptionId !== undefined && row.providerSubscriptionId !== where.providerSubscriptionId) {
      return false;
    }
    if (where.OR !== undefined && !where.OR.some((clause) => matchesTableFilter(row, clause))) {
      return false;
    }
    return true;
  };
  const ownershipRows = (options.ownershipRows ?? []).map((row) => ({
    provider: "paddle",
    ...row,
  }));
  const historyRows = (options.historyRows ?? []).map((row) => ({
    provider: "paddle",
    providerSubscriptionId: null,
    ...row,
  }));
  const billingCustomerOwnershipFindUnique = vi.fn(async ({ where }: {
    where?: { provider_providerCustomerId?: { provider: string; providerCustomerId: string } };
  }) => {
    const key = where?.provider_providerCustomerId;
    if (key === undefined) return null;
    return ownershipRows.find((row) =>
      row.provider === key.provider && row.providerCustomerId === key.providerCustomerId,
    ) ?? null;
  });
  const billingCustomerOwnershipFindMany = vi.fn(async ({ where }: { where?: TableFilter }) =>
    ownershipRows.filter((row) => matchesTableFilter(row, where ?? {})),
  );
  const billingCustomerOwnershipCount = vi.fn(async ({ where }: { where?: TableFilter }) =>
    ownershipRows.filter((row) => matchesTableFilter(row, where ?? {})).length,
  );
  const billingVerifiedHistoryFindMany = vi.fn(async ({ where }: { where?: TableFilter }) =>
    historyRows.filter((row) => matchesTableFilter(row, where ?? {})),
  );
  const billingVerifiedHistoryCount = vi.fn(async ({ where }: { where?: TableFilter }) =>
    historyRows.filter((row) => matchesTableFilter(row, where ?? {})).length,
  );
  const billingCheckoutIntentFindMany = vi.fn(async ({ where }: { where: Filter }) =>
    openIntentRows.filter((intent) => {
      if (!matchesOrganizationAndProvider(intent, where)) {
        return false;
      }
      if (where.status !== undefined) {
        const statuses =
          typeof where.status === "string"
            ? [where.status]
            : Array.isArray(where.status)
              ? where.status
              : where.status.in;
        if (!statuses.includes(intent.status)) {
          return false;
        }
      }
      return matchesCustomerIds(intent.providerCustomerId, where);
    }),
  );
  const billingCheckoutIntentCount = vi.fn(async () => 0);
  const actors = {
    hasCredentialHeader: () => false,
    requireOrganizationActor: async () => actor,
  } as unknown as ActorService;
  const prismaTables = {
    subscription: {
      findUnique: subscriptionFindUnique,
      findMany: subscriptionFindMany,
      count: subscriptionCount,
      updateMany: subscriptionUpdateMany,
    },
    member: { findUnique: memberFindUnique },
    billingCheckoutIntent: {
      findFirst: billingCheckoutIntentFindFirst,
      findMany: billingCheckoutIntentFindMany,
      count: billingCheckoutIntentCount,
    },
    billingCustomerOwnership: {
      findUnique: billingCustomerOwnershipFindUnique,
      findMany: billingCustomerOwnershipFindMany,
      count: billingCustomerOwnershipCount,
    },
    billingVerifiedHistory: {
      findMany: billingVerifiedHistoryFindMany,
      count: billingVerifiedHistoryCount,
    },
  };
  const transaction = options.transaction ?? ((callback: (tx: unknown) => Promise<unknown>) => callback(prismaTables));
  const prisma = {
    ...prismaTables,
    $transaction: transaction,
  } as unknown as PrismaService;
  const controller = new BillingController(
    actors,
    prisma,
    provider,
    {} as unknown as Clock,
  );

  return {
    controller,
    memberFindUnique,
    subscriptionFindUnique,
    subscriptionFindMany,
    subscriptionCount,
    subscriptionUpdateMany,
    billingCheckoutIntentFindFirst,
    billingCheckoutIntentFindMany,
    billingCheckoutIntentCount,
    billingCustomerOwnershipCount,
    billingVerifiedHistoryCount,
  };
}

function providerWithPurchase(options: {
  transaction?: CheckoutTransaction | null;
  transactionError?: Error;
  binding?: CustomerBindingResult;
  bindingError?: Error;
} = {}) {
  const transaction = options.transaction ?? {
    status: "ready",
    url: "https://example.com/checkout",
    providerSubscriptionId: null,
    providerCustomerId: "ctm_open",
  };
  const getTransactionDetails = vi.fn(async (): Promise<TransactionDetails | null> => null);
  const getCheckoutTransaction = vi.fn(async () => {
    if (options.transactionError !== undefined) {
      throw options.transactionError;
    }
    return transaction;
  });
  const bindingResult = (input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }) => {
    if (options.bindingError !== undefined) {
      throw options.bindingError;
    }
    return options.binding ?? {
      status: "bound",
      providerCustomerId: input.providerCustomerId,
      taggedOrganizationId: input.organizationId,
    };
  };
  const checkCustomerBound = vi.fn(async (input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }) => bindingResult(input));
  const ensureCustomerBound = vi.fn(async (input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }) => bindingResult(input));
  return {
    provider: {
      name: "paddle",
      getTransactionDetails,
      getCheckoutTransaction,
      checkCustomerBound,
      ensureCustomerBound,
    } as unknown as BillingProvider,
    getTransactionDetails,
    getCheckoutTransaction,
    checkCustomerBound,
    ensureCustomerBound,
  };
}

describe("BillingController.getSubscription canManage", () => {
  it("is true for an owner in an active organization", async () => {
    const { controller } = createController(sessionActor("org_active", "membership_owner"), "owner");

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: true });
  });

  it("rejects a member from every billing read", async () => {
    const { controller, subscriptionFindUnique } = createController(
      sessionActor("org_active", "membership_member"),
      "member",
    );

    for (const read of [
      () => controller.getSubscription(request),
      () => controller.listPlans(request),
      () => controller.getCheckoutConfig(request),
    ]) {
      await expect(read()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    expect(subscriptionFindUnique).not.toHaveBeenCalled();
  });

  it("is true for an owner in a suspended organization", async () => {
    const { controller } = createController(sessionActor("org_suspended", "membership_owner"), "owner");

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: true });
  });

  it("rejects a session without a membership id and skips the membership lookup", async () => {
    const { controller, memberFindUnique } = createController(sessionActor("org_active", null), null);

    await expect(controller.getSubscription(request)).rejects.toMatchObject({ status: 403 });
    expect(memberFindUnique).not.toHaveBeenCalled();
  });

  it("rejects when the membership row is missing", async () => {
    const { controller } = createController(sessionActor("org_active", "membership_missing"), null);

    await expect(controller.getSubscription(request)).rejects.toMatchObject({ status: 403 });
  });

  it("returns a locally owned open checkout transaction id without provider calls", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const {
      provider,
      getCheckoutTransaction,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
    );

    const result = await controller.getSubscription(request);

    expect(result).toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    await expect(controller.getSubscription(request)).resolves.toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: { organizationId: "org_active", provider: "paddle", status: "open" },
      select: { providerTransactionId: true, providerCustomerId: true },
    });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("advertises an open checkout to an unverified owner", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { provider, checkCustomerBound, getCheckoutTransaction, ensureCustomerBound } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
      null,
      { emailVerified: false },
    );

    const result = await controller.getSubscription(request);

    expect(result).toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: { organizationId: "org_active", provider: "paddle", status: "open" },
      select: { providerTransactionId: true, providerCustomerId: true },
    });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("advertises a local open checkout without checking the provider binding", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { provider, checkCustomerBound, getCheckoutTransaction, ensureCustomerBound } = providerWithPurchase({
      binding: {
        status: "foreign",
        providerCustomerId: "ctm_open",
        taggedOrganizationId: "org_other",
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
    );

    const result = await controller.getSubscription(request);

    expect(result).toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("advertises a legacy checkout whose customer is shared with another organization", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { provider, checkCustomerBound, getCheckoutTransaction, ensureCustomerBound } = providerWithPurchase();
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: null },
      null,
      {
        otherSubscriptions: [{
          organizationId: "org_other",
          provider: "paddle",
          providerSubscriptionId: "sub_other",
          providerCustomerId: "ctm_shared",
          status: "canceled",
        }],
      },
    );

    const result = await controller.getSubscription(request);

    expect(result).toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("advertises a legacy checkout whose customer is uniquely attributable", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { provider, checkCustomerBound, getCheckoutTransaction, ensureCustomerBound } = providerWithPurchase();
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: null },
      {
        provider: "paddle",
        status: "canceled",
        providerSubscriptionId: "sub_old",
        providerCustomerId: "ctm_legacy",
        plan: "team",
        interval: "month",
        extraSeats: 0,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      },
      {
        ownershipRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_legacy",
          source: "operator_review",
        }],
      },
    );

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("does not advertise a creating placeholder as an open checkout", async () => {
    const transactionId = "creating_0123456789abcdefghjkmnpqrs";
    const { provider, checkCustomerBound, getCheckoutTransaction, ensureCustomerBound } = providerWithPurchase();
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: null },
    );

    const result = await controller.getSubscription(request);

    expect(result).toEqual({ subscription: null, canManage: true });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("returns a server-recorded completed checkout for its live subscription", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const subscription = {
      provider: "paddle",
      status: "active",
      providerSubscriptionId: "sub_stored",
      providerCustomerId: "ctm_stored",
      plan: "team",
      interval: "month",
      extraSeats: 1,
      currentPeriodEnd: new Date("2030-01-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
    };
    const { provider } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscription,
    );
    billingCheckoutIntentFindFirst.mockImplementation(async ({ where }) =>
      where.status === undefined
        ? {
            status: "completed",
            providerSubscriptionId: "sub_stored",
            providerTransactionId: transactionId,
            providerCustomerId: "ctm_stored",
          }
        : null,
    );

    const result = await controller.getSubscription(request, "v2");

    expect(result).toEqual({
      subscription: {
        plan: "team",
        interval: "month",
        status: "active",
        extraSeats: 1,
        currentPeriodEnd: "2030-01-01T00:00:00.000Z",
        cancelAtPeriodEnd: false,
        source: "provider",
      },
      canManage: true,
      completedCheckoutTransactionId: transactionId,
    });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: {
        organizationId: "org_active",
        provider: "paddle",
      },
      orderBy: { createdAt: "desc" },
      select: { status: true, providerSubscriptionId: true, providerTransactionId: true },
    });
  });

  it("keeps the actual default subscription response compatible with older decoders", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const subscription = {
      provider: "paddle",
      status: "active",
      providerSubscriptionId: "sub_stored",
      providerCustomerId: "ctm_stored",
      plan: "team",
      interval: "month",
      extraSeats: 1,
      currentPeriodEnd: new Date("2030-01-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
    };
    const { provider } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscription,
    );
    billingCheckoutIntentFindFirst.mockResolvedValue({
      status: "completed",
      providerSubscriptionId: "sub_stored",
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_stored",
    });

    const result = await controller.getSubscription(request);

    expect(originMainSubscriptionResponseSchema.parse(result)).toEqual(result);
    expect(result).toEqual({
      subscription: {
        plan: "team",
        interval: "month",
        status: "active",
        extraSeats: 1,
        currentPeriodEnd: "2030-01-01T00:00:00.000Z",
        cancelAtPeriodEnd: false,
        source: "provider",
      },
      canManage: true,
    });
  });

  it("does not expose an older completed purchase while a newer recovery attempt is pending", async () => {
    const subscription = {
      provider: "paddle",
      status: "active",
      providerSubscriptionId: "sub_stored",
      providerCustomerId: "ctm_stored",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    };
    const { provider } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscription,
    );
    billingCheckoutIntentFindFirst.mockResolvedValue({
      status: CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
      providerSubscriptionId: null,
      providerTransactionId: "txn_newer_recovery",
      providerCustomerId: null,
    });

    const result = await controller.getSubscription(request, "v2");

    expect(result).toEqual({
      subscription: {
        plan: "team",
        interval: "month",
        status: "active",
        extraSeats: 0,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        source: "provider",
      },
      canManage: true,
    });
  });

  it("does not expose a historical subscription witness as completed checkout", async () => {
    const subscription = {
      provider: "paddle",
      status: "active",
      providerSubscriptionId: "sub_stored",
      providerCustomerId: "ctm_stored",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    };
    const { provider } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscription,
    );
    billingCheckoutIntentFindFirst.mockImplementation(async ({ where }) =>
      where.status === undefined
        ? {
            status: "completed",
            providerSubscriptionId: "sub_stored",
            providerTransactionId: "legacy-subscription:sub_stored",
            providerCustomerId: "ctm_stored",
          }
        : null,
    );

    const result = await controller.getSubscription(request, "v2");

    expect(result).toEqual({
      subscription: {
        plan: "team",
        interval: "month",
        status: "active",
        extraSeats: 0,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        source: "provider",
      },
      canManage: true,
    });
  });
});

describe("BillingController.createPortalSession", () => {
  const storedSubscription: SubscriptionRecord = {
    provider: "paddle",
    status: "active",
    providerSubscriptionId: "sub_stored",
    providerCustomerId: "ctm_stored",
    providerUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
    pendingRecoveryTransactionId: null,
  };

  it("keeps a witness subscription in portal scope without treating its synthetic transaction id as a purchase transaction", async () => {
    const base = providerWithPurchase();
    const createPortalSession = vi.fn(async () => ({ url: "https://example.com/portal" }));
    const provider = {
      ...base.provider,
      createPortalSession,
    } as unknown as BillingProvider;
    const {
      controller,
      billingCheckoutIntentFindMany,
      billingCheckoutIntentCount,
    } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
      {
        ownershipRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_stored",
          source: "server_checkout",
        }],
      },
    );
    billingCheckoutIntentFindMany.mockImplementation(async ({ where }) =>
      where.status === "completed"
        ? [{
            organizationId: "org_active",
            provider: "paddle",
            providerTransactionId: "legacy-subscription:sub_old",
            providerCustomerId: "ctm_stored",
            providerSubscriptionId: "sub_old",
            status: "completed",
          }]
        : [],
    );

    await expect(controller.createPortalSession(request)).resolves.toEqual({
      url: "https://example.com/portal",
    });
    expect(createPortalSession).toHaveBeenCalledWith({
      providerCustomerId: "ctm_stored",
      providerSubscriptionIds: ["sub_stored", "sub_old"],
    });

    const foreignIntentCountCall = billingCheckoutIntentCount.mock.calls.find(
      ([input]) => input?.where?.OR !== undefined,
    );
    const conflictClauses = foreignIntentCountCall?.[0]?.where?.OR ?? [];
    expect(conflictClauses).toContainEqual({
      providerSubscriptionId: "sub_old",
      organizationId: { not: "org_active" },
    });
    expect(conflictClauses).not.toContainEqual({
      providerTransactionId: "legacy-subscription:sub_old",
      organizationId: { not: "org_active" },
    });
  });

  it("rejects checkout recovery ownership until full Paddle history has been reviewed", async () => {
    const base = providerWithPurchase();
    const createPortalSession = vi.fn(async () => ({ url: "https://example.com/portal" }));
    const provider = {
      ...base.provider,
      createPortalSession,
    } as unknown as BillingProvider;
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
      {
        ownershipRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_stored",
          source: "checkout_recovery",
        }],
      },
    );

    await expect(controller.createPortalSession(request)).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_HISTORY_UNVERIFIED",
    });
    expect(createPortalSession).not.toHaveBeenCalled();
  });

  it("allows portal access after operator approval promotes checkout recovery ownership", async () => {
    const base = providerWithPurchase();
    const createPortalSession = vi.fn(async () => ({ url: "https://example.com/portal" }));
    const provider = {
      ...base.provider,
      createPortalSession,
    } as unknown as BillingProvider;
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
      {
        ownershipRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_stored",
          source: "operator_review",
        }],
      },
    );

    await expect(controller.createPortalSession(request)).resolves.toEqual({
      url: "https://example.com/portal",
    });
    expect(createPortalSession).toHaveBeenCalledWith({
      providerCustomerId: "ctm_stored",
      providerSubscriptionIds: ["sub_stored"],
    });
  });
});

describe("BillingController.getPayTransaction", () => {
  const transactionId = "txn_0123456789abcdefghjkmnpqrs";
  const storedSubscription: SubscriptionRecord = {
    provider: "paddle",
    status: "active",
    providerSubscriptionId: "sub_stored",
    providerCustomerId: "ctm_stored",
    providerUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
    pendingRecoveryTransactionId: null,
  };

  it("keeps completed purchases off the reopen lookup", async () => {
    const { provider, getTransactionDetails } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );
    billingCheckoutIntentFindFirst.mockImplementation(async ({ where }) =>
      where.status === "completed" ? { providerTransactionId: "txn_0123456789abcdefghjkmnpqrs", providerCustomerId: "ctm_stored" } : null,
    );
    await expect(controller.getPayTransaction(request, "txn_0123456789abcdefghjkmnpqrs"))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("confirms a paid checkout through the dedicated return lookup", async () => {
    const { provider, getTransactionDetails } = providerWithPurchase();
    getTransactionDetails.mockResolvedValue({
      status: "paid", providerCustomerId: "ctm_stored", providerSubscriptionId: "sub_stored", items: [],
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );
    await expect(controller.getCheckoutConfirmation(request, "txn_0123456789abcdefghjkmnpqrs"))
      .resolves.toEqual({ kind: "recovery", confirmed: true, settled: true });
    expect(getTransactionDetails).toHaveBeenCalledWith("txn_0123456789abcdefghjkmnpqrs");
  });

  it("rejects a historical API-origin transaction as recovery confirmation", async () => {
    const { provider } = providerWithTransaction(transactionDetails({ status: "paid", origin: "api" }));
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );

    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
  });

  it("rejects a historical API-origin transaction as recovery lookup", async () => {
    const { provider } = providerWithTransaction(transactionDetails({ status: "paid", origin: "api" }));
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2"))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
  });

  it("rejects confirmation when another organization's subscription claims the transaction customer", async () => {
    const { provider } = providerWithTransaction(transactionDetails({ status: "paid" }));
    const { controller, subscriptionCount } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );
    subscriptionCount.mockResolvedValue(1);

    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
    expect(subscriptionCount).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([{ providerCustomerId: "ctm_stored" }]),
      }),
    }));
  });

  it("keeps an operator backfilled renewal out of purchase lookup and confirms it as recovery", async () => {
    const renewal = transactionDetails({
      status: "paid",
      origin: "subscription_recurring",
      collectionMode: "automatic",
      billingPeriodEnd: new Date("2030-01-01T00:00:00.000Z"),
    });
    const { provider, getTransactionDetails } = providerWithTransaction(renewal);
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null,
      { ...storedSubscription, status: "active", currentPeriodEnd: new Date("2030-01-01T00:00:00.000Z") },
      {
        historyRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_stored",
          providerTransactionId: transactionId,
        }],
      },
    );
    billingCheckoutIntentFindFirst.mockImplementation(async ({ where }) => {
      if (where.status === "completed") return null;
      return null;
    });

    await expect(controller.getPayTransaction(request, transactionId, "v2"))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
    expect(getTransactionDetails).toHaveBeenCalledTimes(1);
    await expect(controller.getCheckoutConfirmation(request, transactionId)).resolves.toEqual({
      kind: "recovery", confirmed: true, settled: true,
    });
  });

  it("returns pending for an attributable open intent when provider details are unavailable", async () => {
    const { provider } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
    );

    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .resolves.toEqual({ kind: "purchase", confirmed: false });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: {
        organizationId: "org_active",
        provider: "paddle",
        providerTransactionId: transactionId,
        status: { in: ["open", "completed"] },
      },
      select: {
        providerTransactionId: true,
        providerCustomerId: true,
        providerSubscriptionId: true,
        status: true,
      },
    });
  });

  it("reads subscription and intent from one snapshot when a webhook commits between them", async () => {
    const subscriptionSnapshot = {
      provider: "paddle",
      status: "canceled",
      providerSubscriptionId: "sub_stored",
      providerCustomerId: "ctm_stored",
    };
    const intentSnapshot = {
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_stored",
      providerSubscriptionId: "sub_stored",
    };
    const { provider } = providerWithTransaction(transactionDetails({
      status: "paid",
      providerCustomerId: "ctm_stored",
      providerSubscriptionId: "sub_stored",
    }));
    let intentReadObservedCommit = false;
    const { controller, subscriptionFindUnique, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      intentSnapshot,
      subscriptionSnapshot,
      {
        transaction: async (callback, options) => {
          expect(options).toEqual({ isolationLevel: "RepeatableRead" });
          const snapshotIntent = await billingCheckoutIntentFindFirst({
            where: {
              organizationId: "org_active",
              provider: "paddle",
              providerTransactionId: transactionId,
              status: { in: ["open", "completed"] },
            },
          });
          let webhookCommitted = false;
          subscriptionFindUnique.mockImplementation(async () => {
            // The webhook commits after the subscription read in the confirmation snapshot.
            webhookCommitted = true;
            billingCheckoutIntentFindFirst.mockImplementation(async () => ({
              providerTransactionId: transactionId,
              providerCustomerId: "ctm_stored",
              providerSubscriptionId: "sub_stored",
              status: "completed",
            }));
            return subscriptionSnapshot;
          });
          const tx = {
            subscription: {
              findUnique: async () => {
                await subscriptionFindUnique();
                return subscriptionSnapshot;
              },
            },
            billingCheckoutIntent: {
              findFirst: async (args: unknown) => {
                expect(webhookCommitted).toBe(true);
                intentReadObservedCommit = true;
                await billingCheckoutIntentFindFirst(args as never);
                return snapshotIntent;
              },
            },
          };
          return callback(tx);
        },
      },
    );

    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .resolves.toEqual({ kind: "purchase", confirmed: false });
    expect(intentReadObservedCommit).toBe(true);
  });

  it("rejects a completed intent whose transaction targets a subscription other than the live one", async () => {
    const currentSubscription = { ...storedSubscription, providerSubscriptionId: "sub_current" };
    const { provider } = providerWithTransaction(transactionDetails({
      status: "paid",
      providerSubscriptionId: "sub_other",
    }));
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, currentSubscription,
    );
    billingCheckoutIntentFindFirst.mockImplementation(async () => ({
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_stored",
      providerSubscriptionId: "sub_other",
      status: "completed",
    }));

    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
  });

  it("rejects a completed intent whose customer does not match the live subscription", async () => {
    const { provider } = providerWithTransaction(transactionDetails({
      status: "paid",
      providerCustomerId: null,
    }));
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );
    billingCheckoutIntentFindFirst.mockImplementation(async () => ({
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_other",
      providerSubscriptionId: "sub_stored",
      status: "completed",
    }));

    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
  });

  function providerWithTransaction(transaction: TransactionDetails | null | Error) {
    const getTransactionDetails = vi.fn(async () => {
      if (transaction instanceof Error) {
        throw transaction;
      }
      return transaction;
    });
    return {
      provider: { name: "paddle", getTransactionDetails, getLastPaidPeriodEnd: async () => new Date("2030-01-01T00:00:00.000Z") } as unknown as BillingProvider,
      getTransactionDetails,
    };
  }

  function transactionDetails(overrides: Partial<TransactionDetails> = {}): TransactionDetails {
    return {
      status: "ready",
      providerCustomerId: "ctm_stored",
      providerSubscriptionId: "sub_stored",
      items: [],
      origin: "subscription_payment_method_change",
      ...overrides,
    };
  }

  it("classifies a validated open checkout intent as purchase", async () => {
    const {
      provider,
      getTransactionDetails,
      getCheckoutTransaction,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase();
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
      null,
      {
        ownershipRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_open",
          source: "server_checkout",
        }],
      },
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).resolves.toEqual({
      kind: "purchase",
      confirmed: false,
    });
    await expect(controller.getPayTransaction(request, transactionId)).resolves.toEqual({ kind: "purchase" });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: {
        organizationId: "org_active",
        provider: "paddle",
        status: "open",
        providerTransactionId: transactionId,
      },
      select: { providerTransactionId: true, providerCustomerId: true },
    });
    expect(getCheckoutTransaction).toHaveBeenCalledWith(transactionId);
    expect(checkCustomerBound).toHaveBeenCalledWith({
      organizationId: "org_active",
      providerCustomerId: "ctm_open",
      attributableCustomerIds: ["ctm_open"],
    });
    expect(ensureCustomerBound).not.toHaveBeenCalled();
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("refuses a legacy checkout draft without durable customer ownership", async () => {
    const { provider, checkCustomerBound, ensureCustomerBound } = providerWithPurchase({
      transaction: {
        status: "ready",
        url: "https://example.com/checkout",
        providerSubscriptionId: null,
        providerCustomerId: "ctm_unowned",
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: null },
      null,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_HISTORY_UNVERIFIED",
    });
    expect(checkCustomerBound).toHaveBeenCalledWith({
      organizationId: "org_active",
      providerCustomerId: "ctm_unowned",
      attributableCustomerIds: [],
    });
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("rejects a purchase reclassify when the owner's email is unverified", async () => {
    const {
      provider,
      getTransactionDetails,
      getCheckoutTransaction,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase();
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
      null,
      { emailVerified: false },
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 403,
      code: "EMAIL_VERIFICATION_REQUIRED",
      message: "Verify your email address before starting checkout.",
    });
    expect(getCheckoutTransaction).not.toHaveBeenCalled();
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("does not expose a purchase checkout bound to another organization", async () => {
    const {
      provider,
      getTransactionDetails,
      getCheckoutTransaction,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase({
      binding: {
        status: "foreign",
        providerCustomerId: "ctm_open",
        taggedOrganizationId: "org_other",
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
      null,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
      message: "No open checkout was found for that transaction.",
    });
    expect(getCheckoutTransaction).toHaveBeenCalledWith(transactionId);
    expect(checkCustomerBound).toHaveBeenCalledWith({
      organizationId: "org_active",
      providerCustomerId: "ctm_open",
      attributableCustomerIds: ["ctm_open"],
    });
    expect(ensureCustomerBound).not.toHaveBeenCalled();
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("does not expose a legacy checkout whose customer is shared with another organization", async () => {
    const { provider, checkCustomerBound, ensureCustomerBound } = providerWithPurchase({
      transaction: {
        status: "ready",
        url: "https://example.com/checkout",
        providerSubscriptionId: null,
        providerCustomerId: "ctm_shared",
      },
      binding: {
        status: "ambiguous",
        providerCustomerId: "ctm_shared",
        taggedOrganizationId: null,
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: null },
      null,
      {
        otherSubscriptions: [{
          organizationId: "org_other",
          provider: "paddle",
          providerSubscriptionId: "sub_other",
          providerCustomerId: "ctm_shared",
          status: "canceled",
        }],
      },
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
    expect(checkCustomerBound).toHaveBeenCalledWith({
      organizationId: "org_active",
      providerCustomerId: "ctm_shared",
      attributableCustomerIds: [],
    });
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it.each(["operator_review", "checkout_recovery"])(
    "reopens a legacy checkout whose customer has %s ownership",
    async (source) => {
    const {
      provider,
      getTransactionDetails,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase({
      transaction: {
        status: "ready",
        url: "https://example.com/checkout",
        providerSubscriptionId: null,
        providerCustomerId: "ctm_legacy",
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: null },
      {
        provider: "paddle",
        status: "canceled",
        providerSubscriptionId: "sub_old",
        providerCustomerId: "ctm_legacy",
        plan: "team",
        interval: "month",
        extraSeats: 0,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      },
      {
        ownershipRows: [{
          organizationId: "org_active",
          providerCustomerId: "ctm_legacy",
          source,
        }],
      },
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).resolves.toEqual({
      kind: "purchase",
      confirmed: false,
    });
    expect(checkCustomerBound).toHaveBeenCalledWith({
      organizationId: "org_active",
      providerCustomerId: "ctm_legacy",
      attributableCustomerIds: ["ctm_legacy"],
    });
    expect(ensureCustomerBound).not.toHaveBeenCalled();
    expect(getTransactionDetails).not.toHaveBeenCalled();
    },
  );

  it("does not expose a checkout whose intent and transaction customers differ", async () => {
    const {
      provider,
      getTransactionDetails,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase({
      transaction: {
        status: "ready",
        url: "https://example.com/checkout",
        providerSubscriptionId: null,
        providerCustomerId: "ctm_transaction",
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_intent" },
      null,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("does not expose a checkout transaction that is no longer payable", async () => {
    const { provider, checkCustomerBound, ensureCustomerBound } = providerWithPurchase({
      transaction: {
        status: "canceled",
        url: null,
        providerSubscriptionId: null,
        providerCustomerId: "ctm_open",
      },
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
      null,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
    expect(checkCustomerBound).not.toHaveBeenCalled();
    expect(ensureCustomerBound).not.toHaveBeenCalled();
  });

  it("maps a binding lookup failure to 502", async () => {
    const {
      provider,
      getTransactionDetails,
      checkCustomerBound,
      ensureCustomerBound,
    } = providerWithPurchase({
      bindingError: new Error("binding lookup failed"),
    });
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId, providerCustomerId: "ctm_open" },
      null,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
    expect(checkCustomerBound).toHaveBeenCalledWith({
      organizationId: "org_active",
      providerCustomerId: "ctm_open",
      attributableCustomerIds: ["ctm_open"],
    });
    expect(ensureCustomerBound).not.toHaveBeenCalled();
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("still classifies recovery for an owner whose email is unverified", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(
      transactionDetails({
        status: "past_due",
        origin: "subscription_recurring",
        collectionMode: "automatic",
      }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      { ...storedSubscription, status: "past_due" },
      { emailVerified: false },
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).resolves.toEqual({
      kind: "recovery",
      confirmed: false,
    });
    expect(getTransactionDetails).toHaveBeenCalledWith(transactionId);
  });

  it("classifies a transaction attached to the stored subscription as recovery", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(transactionDetails());
    const { controller, subscriptionFindUnique } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).resolves.toEqual({
      kind: "recovery",
      confirmed: false,
    });
    expect(subscriptionFindUnique).toHaveBeenCalledWith({
      where: { organizationId: "org_active" },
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
    expect(getTransactionDetails).toHaveBeenCalledWith(transactionId);
  });

  it("carries a pending renewal return identifier instead of an older completed purchase", async () => {
    const olderTransactionId = "txn_0123456789abcdefghjkmnpqrz";
    const renewalTransactionId = "txn_0123456789abcdefghjkmnpqrw";
    const subscription = {
      provider: "paddle",
      status: "active",
      providerSubscriptionId: "sub_stored",
      providerCustomerId: "ctm_stored",
      providerUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
      pendingRecoveryTransactionId: null,
      plan: "team",
      interval: "month",
      extraSeats: 0,
      currentPeriodEnd: new Date("2026-01-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
    };
    const renewal = transactionDetails({
      status: "past_due",
      origin: "subscription_recurring",
      collectionMode: "automatic",
      billingPeriodEnd: new Date("2030-01-01T00:00:00.000Z"),
    });
    const { provider } = providerWithTransaction(renewal);
    const {
      controller,
      billingCheckoutIntentFindFirst,
      subscriptionUpdateMany,
    } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscription,
    );
    billingCheckoutIntentFindFirst.mockImplementation(async ({ where }) => {
      if (where.providerTransactionId === renewalTransactionId) return null;
      return {
        status: "completed",
        providerSubscriptionId: "sub_stored",
        providerTransactionId: olderTransactionId,
        providerCustomerId: "ctm_stored",
      };
    });

    await expect(controller.getPayTransaction(request, renewalTransactionId, "v2"))
      .resolves.toEqual({ kind: "recovery", confirmed: false });
    expect(subscriptionUpdateMany).not.toHaveBeenCalled();

    await expect(controller.registerPayTransactionRecovery(request, renewalTransactionId, "v2"))
      .resolves.toEqual({ kind: "recovery", confirmed: false });
    expect(subscriptionUpdateMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org_active",
        provider: "paddle",
        providerSubscriptionId: "sub_stored",
        providerCustomerId: "ctm_stored",
        status: "active",
        providerUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
        pendingRecoveryTransactionId: null,
      },
      data: { pendingRecoveryTransactionId: renewalTransactionId },
    });

    await expect(controller.getSubscription(request, "v2")).resolves.toEqual({
      subscription: {
        plan: "team",
        interval: "month",
        status: "active",
        extraSeats: 0,
        currentPeriodEnd: "2026-01-01T00:00:00.000Z",
        cancelAtPeriodEnd: false,
        source: "provider",
      },
      canManage: true,
      pendingRecoveryTransactionId: renewalTransactionId,
    });
  });

  it("retries recovery registration after the subscription revision changes", async () => {
    const renewalTransactionId = "txn_0123456789abcdefghjkmnpqrw";
    const initialRevision = new Date("2026-01-01T00:00:00.000Z");
    const changedRevision = new Date("2026-01-01T00:00:01.000Z");
    const renewal = transactionDetails({
      status: "past_due",
      origin: "subscription_recurring",
      collectionMode: "automatic",
    });
    const { provider, getTransactionDetails } = providerWithTransaction(renewal);
    let subscriptionRow = {
      ...storedSubscription,
      organizationId: "org_active",
      status: "active",
      providerUpdatedAt: initialRevision,
      pendingRecoveryTransactionId: null,
    };
    const {
      controller,
      subscriptionFindUnique,
      subscriptionUpdateMany,
    } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscriptionRow,
    );
    subscriptionFindUnique.mockImplementation(async () => subscriptionRow);
    subscriptionUpdateMany.mockImplementation(async ({ where, data }) => {
      if (
        subscriptionRow.organizationId !== where.organizationId ||
        subscriptionRow.provider !== where.provider ||
        subscriptionRow.providerSubscriptionId !== where.providerSubscriptionId ||
        subscriptionRow.providerCustomerId !== where.providerCustomerId ||
        subscriptionRow.status !== where.status ||
        subscriptionRow.providerUpdatedAt?.getTime() !== where.providerUpdatedAt?.getTime() ||
        subscriptionRow.pendingRecoveryTransactionId !== where.pendingRecoveryTransactionId
      ) {
        return { count: 0 };
      }
      Object.assign(subscriptionRow, data);
      return { count: 1 };
    });
    getTransactionDetails.mockImplementation(async () => {
      subscriptionRow = {
        ...subscriptionRow,
        status: "past_due",
        providerUpdatedAt: changedRevision,
      };
      return renewal;
    });

    await expect(controller.registerPayTransactionRecovery(request, renewalTransactionId, "v2"))
      .resolves.toEqual({ kind: "recovery", confirmed: false });
    expect(subscriptionFindUnique).toHaveBeenCalledTimes(2);
    expect(subscriptionUpdateMany).toHaveBeenCalledTimes(2);
    expect(subscriptionUpdateMany).toHaveBeenNthCalledWith(1, {
      where: {
        organizationId: "org_active",
        provider: "paddle",
        providerSubscriptionId: "sub_stored",
        providerCustomerId: "ctm_stored",
        status: "active",
        providerUpdatedAt: initialRevision,
        pendingRecoveryTransactionId: null,
      },
      data: { pendingRecoveryTransactionId: renewalTransactionId },
    });
    expect(subscriptionUpdateMany).toHaveBeenNthCalledWith(2, {
      where: {
        organizationId: "org_active",
        provider: "paddle",
        providerSubscriptionId: "sub_stored",
        providerCustomerId: "ctm_stored",
        status: "past_due",
        providerUpdatedAt: changedRevision,
        pendingRecoveryTransactionId: null,
      },
      data: { pendingRecoveryTransactionId: renewalTransactionId },
    });
    expect(subscriptionRow.pendingRecoveryTransactionId).toBe(renewalTransactionId);
  });

  it("does not register a renewal that settles while the first registration loses compare-and-set", async () => {
    const renewalTransactionId = "txn_0123456789abcdefghjkmnpqrw";
    const initialRevision = new Date("2026-01-01T00:00:00.000Z");
    const settledRevision = new Date("2026-01-01T00:00:02.000Z");
    const unpaidRenewal = transactionDetails({
      status: "past_due",
      origin: "subscription_recurring",
      collectionMode: "automatic",
    });
    const settledRenewal = transactionDetails({
      status: "paid",
      origin: "subscription_recurring",
      collectionMode: "automatic",
    });
    const { provider, getTransactionDetails } = providerWithTransaction(unpaidRenewal);
    let subscriptionRow = {
      ...storedSubscription,
      organizationId: "org_active",
      status: "active",
      providerUpdatedAt: initialRevision,
      pendingRecoveryTransactionId: null,
    };
    const {
      controller,
      subscriptionFindUnique,
      subscriptionUpdateMany,
    } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      subscriptionRow,
    );
    subscriptionFindUnique.mockImplementation(async () => subscriptionRow);
    subscriptionUpdateMany.mockImplementation(async ({ where, data }) => {
      if (
        subscriptionRow.organizationId !== where.organizationId ||
        subscriptionRow.provider !== where.provider ||
        subscriptionRow.providerSubscriptionId !== where.providerSubscriptionId ||
        subscriptionRow.providerCustomerId !== where.providerCustomerId ||
        subscriptionRow.status !== where.status ||
        subscriptionRow.providerUpdatedAt?.getTime() !== where.providerUpdatedAt?.getTime() ||
        subscriptionRow.pendingRecoveryTransactionId !== where.pendingRecoveryTransactionId
      ) {
        return { count: 0 };
      }
      Object.assign(subscriptionRow, data);
      return { count: 1 };
    });
    let transactionReads = 0;
    getTransactionDetails.mockImplementation(async () => {
      transactionReads += 1;
      if (transactionReads === 1) {
        subscriptionRow = {
          ...subscriptionRow,
          providerUpdatedAt: settledRevision,
        };
        return unpaidRenewal;
      }
      return settledRenewal;
    });

    await expect(controller.registerPayTransactionRecovery(request, renewalTransactionId, "v2"))
      .rejects.toMatchObject({
        status: 404,
        code: "CHECKOUT_NOT_FOUND",
        message: "No open checkout was found for that transaction.",
      });
    expect(getTransactionDetails).toHaveBeenCalledTimes(2);
    expect(subscriptionFindUnique).toHaveBeenCalledTimes(2);
    expect(subscriptionUpdateMany).toHaveBeenCalledTimes(1);
    expect(subscriptionRow.pendingRecoveryTransactionId).toBeNull();
  });

  it("returns 404 for a transaction attached to another organization's subscription", async () => {
    const { provider } = providerWithTransaction(
      transactionDetails({ providerSubscriptionId: "sub_other" }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
      message: "No open checkout was found for that transaction.",
    });
  });

  it("returns 404 when a transaction customer does not match the stored customer", async () => {
    const { provider } = providerWithTransaction(
      transactionDetails({ providerCustomerId: "ctm_other" }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it("returns 404 when the transaction has an unrelated origin", async () => {
    const { provider } = providerWithTransaction(
      transactionDetails({ origin: "subscription_renewal" }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it.each(["past_due", "billed"])(
    "classifies an overdue automatically collected recurring renewal with status %s as recovery",
    async (status) => {
      const { provider } = providerWithTransaction(
        transactionDetails({
          status,
          origin: "subscription_recurring",
          collectionMode: "automatic",
        }),
      );
      const { controller } = createController(
        sessionActor("org_active", "membership_owner"),
        "owner",
        provider,
        null,
        { ...storedSubscription, status: "past_due" },
      );

      await expect(controller.getPayTransaction(request, transactionId, "v2")).resolves.toEqual({
        kind: "recovery",
        confirmed: false,
      });
    },
  );

  it("classifies a past_due recurring renewal as recovery while the local subscription is still active", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(
      transactionDetails({
        status: "past_due",
        origin: "subscription_recurring",
        collectionMode: "automatic",
      }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).resolves.toEqual({
      kind: "recovery",
      confirmed: false,
    });
    expect(getTransactionDetails).toHaveBeenCalledWith(transactionId);
  });

  it.each([
    {
      label: "a ready recurring renewal",
      transaction: transactionDetails({ status: "ready", origin: "subscription_recurring", collectionMode: "automatic" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "a manually collected recurring renewal",
      transaction: transactionDetails({ status: "billed", origin: "subscription_recurring", collectionMode: "manual" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "a recurring renewal without a collection mode",
      transaction: transactionDetails({ status: "billed", origin: "subscription_recurring" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "an overdue recurring renewal on a subscription that is not past_due",
      transaction: transactionDetails({ status: "billed", origin: "subscription_recurring", collectionMode: "automatic" }),
      subscriptionStatus: "active",
    },
    {
      label: "a manually collected past_due renewal",
      transaction: transactionDetails({ status: "past_due", origin: "subscription_recurring", collectionMode: "manual" }),
      subscriptionStatus: "active",
    },
    {
      label: "a past_due renewal attached to another organization's subscription",
      transaction: transactionDetails({
        status: "past_due",
        origin: "subscription_recurring",
        collectionMode: "automatic",
        providerSubscriptionId: "sub_other",
      }),
      subscriptionStatus: "active",
    },
    {
      label: "a past_due renewal attached to another customer",
      transaction: transactionDetails({
        status: "past_due",
        origin: "subscription_recurring",
        collectionMode: "automatic",
        providerCustomerId: "ctm_other",
      }),
      subscriptionStatus: "active",
    },
    {
      label: "a past_due renewal with an unrelated origin",
      transaction: transactionDetails({
        status: "past_due",
        origin: "subscription_renewal",
        collectionMode: "automatic",
      }),
      subscriptionStatus: "active",
    },
  ])("returns 404 for $label", async ({ transaction, subscriptionStatus }) => {
    const { provider } = providerWithTransaction(transaction);
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      { ...storedSubscription, status: subscriptionStatus },
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it("returns 404 for an unknown transaction", async () => {
    const { provider } = providerWithTransaction(null);
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it("keeps the legacy recovery result when Paddle omits transaction customer_id", async () => {
    const { provider } = providerWithTransaction(transactionDetails({
      status: "ready",
      providerCustomerId: null,
      origin: "subscription_payment_method_change",
    }));
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null, storedSubscription,
    );
    await expect(controller.getPayTransaction(request, transactionId))
      .resolves.toEqual({ kind: "recovery" });
  });

  it("does not scan payment history or fail when the requested renewal lacks a billing period", async () => {
    const getTransactionDetails = vi.fn(async () => transactionDetails({
      status: "paid", origin: "subscription_recurring", collectionMode: "automatic",
      billingPeriodEnd: null,
    }));
    const getLastPaidPeriodEnd = vi.fn(async () => { throw new Error("should not scan history"); });
    const provider = { name: "paddle", getTransactionDetails, getLastPaidPeriodEnd } as unknown as BillingProvider;
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null,
      { ...storedSubscription, currentPeriodEnd: new Date("2030-01-01T00:00:00.000Z") },
    );
    await expect(controller.getCheckoutConfirmation(request, transactionId))
      .resolves.toEqual({ kind: "recovery", confirmed: false });
    expect(getTransactionDetails).toHaveBeenCalledTimes(1);
    expect(getLastPaidPeriodEnd).not.toHaveBeenCalled();
  });

  it("rejects a paid renewal on the reopen route and confirms it after the stored period advances", async () => {
    const { provider } = providerWithTransaction(transactionDetails({
      status: "paid",
      origin: "subscription_recurring",
      collectionMode: "automatic",
      billingPeriodEnd: new Date("2030-01-01T00:00:00.000Z"),
      providerCustomerId: storedSubscription.providerCustomerId,
      providerSubscriptionId: storedSubscription.providerSubscriptionId,
    }));
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null,
      { ...storedSubscription, status: "active", currentPeriodEnd: new Date("2029-01-01T00:00:00.000Z") },
    );
    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({ status: 404, code: "CHECKOUT_NOT_FOUND" });
    await expect(controller.getCheckoutConfirmation(request, transactionId)).resolves.toEqual({ kind: "recovery", confirmed: false });
    const { controller: updatedController } = createController(
      sessionActor("org_active", "membership_owner"), "owner", provider, null,
      { ...storedSubscription, status: "active", currentPeriodEnd: new Date("2030-01-01T00:00:00.000Z") },
    );
    await expect(updatedController.getCheckoutConfirmation(request, transactionId)).resolves.toEqual({
      kind: "recovery", confirmed: true, settled: true,
    });
  });

  it("rejects a member before looking up the transaction", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(transactionDetails());
    const { controller } = createController(
      sessionActor("org_active", "membership_member"),
      "member",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      message: "Only an owner can manage billing.",
    });
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("rejects an invalid transaction id", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(null);
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, "txn_bad")).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
      message: "The checkout transaction id is invalid.",
    });
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("maps provider lookup failures to 502", async () => {
    const { provider } = providerWithTransaction(new Error("provider unavailable"));
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId, "v2")).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
  });
});

describe("BillingController.cancelCheckoutSession", () => {
  const transactionId = "txn_0123456789abcdefghjkmnpqrs";
  const recoverySubscription: SubscriptionRecord = {
    provider: "paddle",
    status: "past_due",
    providerSubscriptionId: "sub_stored",
    providerCustomerId: "ctm_stored",
  };

  it("does not treat a recovery transaction as a cancelable purchase checkout", async () => {
    const cancelCheckoutTransaction = vi.fn(async () => {});
    const provider = {
      name: "paddle",
      cancelCheckoutTransaction,
    } as unknown as BillingProvider;
    const { controller, billingCheckoutIntentFindMany } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      recoverySubscription,
    );

    await expect(controller.cancelCheckoutSession(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
      message: "No open checkout was found for that transaction.",
    });
    expect(billingCheckoutIntentFindMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org_active",
        provider: "paddle",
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
    expect(cancelCheckoutTransaction).not.toHaveBeenCalled();
  });
});

describe("BillingController.listPlans", () => {
  const offeredPrices: OfferedPrice[] = [
    {
      plan: "standard",
      interval: "month",
      price: { amount: 1200, currency: "USD" },
      extraSeatPrice: null,
    },
    {
      plan: "team",
      interval: "year",
      price: { amount: 12000, currency: "USD" },
      extraSeatPrice: { amount: 600, currency: "USD" },
    },
  ];

  const plansWithoutDisplay = [
    {
      key: "standard",
      interval: "month",
      includedSeats: 1,
      allowsExtraSeats: false,
      price: { amount: 1200, currency: "USD" },
      extraSeatPrice: null,
    },
    {
      key: "team",
      interval: "year",
      includedSeats: 10,
      allowsExtraSeats: true,
      price: { amount: 12000, currency: "USD" },
      extraSeatPrice: { amount: 600, currency: "USD" },
    },
  ];

  function controllerWithOfferedPrices() {
    const provider = {
      listOfferedPrices: async () => offeredPrices,
    } as unknown as BillingProvider;
    return createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
    ).controller;
  }

  it("omits description and features by default and for non-1 display values", async () => {
    const controller = controllerWithOfferedPrices();

    for (const display of [undefined, "0", "true", "01", ["1", "0"]]) {
      await expect(controller.listPlans(request, display)).resolves.toEqual({
        plans: plansWithoutDisplay,
      });
    }
  });

  it("includes description and features when display=1", async () => {
    const controller = controllerWithOfferedPrices();

    await expect(controller.listPlans(request, "1")).resolves.toEqual({
      plans: [
        {
          key: "standard",
          interval: "month",
          description: "For solo builders",
          features: [
            "1 seat included",
            "Unlimited artifacts",
            "2 GB storage",
            "Public share link for each artifact",
            "Share artifacts with your organization",
            "CLI, REST API, and MCP server access",
            "Unlimited API keys",
          ],
          includedSeats: 1,
          allowsExtraSeats: false,
          price: { amount: 1200, currency: "USD" },
          extraSeatPrice: null,
        },
        {
          key: "team",
          interval: "year",
          description: "For teams sharing and collaborating",
          features: [
            "10 seats included, plus optional extra seats",
            "Everything in Standard",
            "10 GB storage (+ 2 GB per extra seat)",
            "Password-protected share links",
            "Invite teammates up to your seat count",
            "Manage team members and invitations",
          ],
          includedSeats: 10,
          allowsExtraSeats: true,
          price: { amount: 12000, currency: "USD" },
          extraSeatPrice: { amount: 600, currency: "USD" },
        },
      ],
    });
  });
});
