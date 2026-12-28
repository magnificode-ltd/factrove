// Unit tests for BillingReconciliation with in-memory fakes for Prisma,
// the provider, BillingService, alerts, and the clock.

import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { BillingAlerts } from "../src/billing/alerts.js";
import { BillingService, type ApplyOutcome } from "../src/billing/billing.service.js";
import {
  CHECKOUT_INTENT_MISMATCH_CONDITION,
  CHECKOUT_INTENT_OPERATOR_STATE,
  CHECKOUT_SEND_DEADLINE_MS,
  completeSnapshotIntent,
} from "../src/billing/checkout-intents.js";
import type { Clock } from "../src/billing/clock.js";
import {
  BillingReconciliation,
  CHECKOUT_EXPIRY_MS,
  purgeStateFingerprint,
  RECONCILIATION_TRACKED_ROW_BATCH_SIZE,
} from "../src/billing/reconciliation.js";
import type {
  BillingProvider,
  CheckoutTransaction,
  CustomerBindingResult,
  CustomerSubscriptionState,
  CustomerTransaction,
  SubscriptionLifecycle,
  SubscriptionSnapshot,
  TransactionDetails,
} from "../src/billing/provider/billing-provider.js";

type SubscriptionRow = {
  id: string;
  organizationId: string;
  provider: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  plan: string;
  status: string;
  providerUpdatedAt: Date;
  currentPeriodEnd?: Date | null;
  verifiedPaidThrough?: Date | null;
  deletesAt?: Date | null;
  pendingOperationId?: string | null;
  pendingRecoveryTransactionId?: string | null;
  pendingSettledAt?: Date | null;
  pendingSeatLimit?: number | null;
  pendingSeatLimitAt?: Date | null;
  pendingPlan?: string | null;
  pendingInterval?: string | null;
  pendingExtraSeats?: number | null;
};

type EventRow = {
  provider: string;
  providerEventId: string;
  receivedAt: Date;
  processedAt: Date | null;
};

type IntentRow = {
  id: string;
  updatedAt: Date;
  organizationId: string;
  provider: string;
  providerTransactionId: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  plan: string;
  interval: string;
  extraSeats: number;
  expectedItems?: unknown | null;
  status: string;
  transactionDispatched: boolean;
  transactionSendRefused: boolean;
  sendDeadlineAt?: Date | null;
  createdAt?: Date;
};

class FixedClock implements Clock {
  current = new Date("2026-01-16T02:00:00Z");
  now(): Date {
    return this.current;
  }
}

class FakePrisma {
  readonly subscriptions = new Map<string, SubscriptionRow>();
  readonly events: EventRow[] = [];
  readonly intents = new Map<string, IntentRow>();
  readonly billingCustomerOwnership = {
    findMany: async (): Promise<Array<{ providerCustomerId: string | null }>> => [],
  };
  readonly billingVerifiedHistory = {
    findMany: async (): Promise<Array<{ providerCustomerId: string | null }>> => [],
  };
  readonly organizations = new Set<string>();
  transactionHook?: () => void;
  transactionSubscriptionReadHook?: (row: SubscriptionRow) => void;
  seatUsage?: { members: number; pending: number };

  readonly billingCheckoutIntent = {
    findMany: async ({
      where,
      orderBy,
      take,
    }: {
      where: {
        organizationId?: string;
        provider?: string;
        status?: string | string[] | { in: string[] };
        createdAt?: { lte?: Date; gt?: Date };
      };
      orderBy?: Record<string, "asc" | "desc"> | Array<Record<string, "asc" | "desc">>;
      take?: number;
    }): Promise<IntentRow[]> => {
      const statuses =
        where.status === undefined
          ? undefined
          : typeof where.status === "string"
            ? [where.status]
            : Array.isArray(where.status)
              ? where.status
              : where.status.in;
      const rows = [...this.intents.values()].filter(
        (intent) =>
          (where.organizationId === undefined || intent.organizationId === where.organizationId) &&
          (where.provider === undefined || intent.provider === where.provider) &&
          (statuses === undefined || statuses.includes(intent.status)) &&
          (where.createdAt?.lte === undefined ||
            (intent.createdAt instanceof Date &&
              intent.createdAt.getTime() <= where.createdAt.lte.getTime())) &&
          (where.createdAt?.gt === undefined ||
            (intent.createdAt instanceof Date &&
              intent.createdAt.getTime() > where.createdAt.gt.getTime())),
      );
      const orderEntries =
        orderBy === undefined ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
      rows.sort((left, right) => {
        for (const entry of orderEntries) {
          const field = Object.keys(entry)[0] as keyof IntentRow;
          const direction = entry[field as string];
          const normalize = (value: unknown) =>
            value instanceof Date ? value.getTime() : typeof value === "number" ? value : String(value ?? "");
          const leftValue = normalize(left[field]);
          const rightValue = normalize(right[field]);
          if (leftValue < rightValue) return direction === "asc" ? -1 : 1;
          if (leftValue > rightValue) return direction === "asc" ? 1 : -1;
        }
        return 0;
      });
      return take === undefined ? rows : rows.slice(0, take);
    },
    findUnique: async ({
      where,
    }: {
      where: {
        id?: string;
        provider_providerTransactionId?: { provider: string; providerTransactionId: string };
        provider_providerSubscriptionId?: { provider: string; providerSubscriptionId: string };
      };
    }) => {
      if (where.id !== undefined) {
        return this.intents.get(where.id) ?? null;
      }
      for (const intent of this.intents.values()) {
        if (
          where.provider_providerTransactionId !== undefined &&
          intent.provider === where.provider_providerTransactionId.provider &&
          intent.providerTransactionId === where.provider_providerTransactionId.providerTransactionId
        ) {
          return intent;
        }
        if (
          where.provider_providerSubscriptionId !== undefined &&
          intent.provider === where.provider_providerSubscriptionId.provider &&
          intent.providerSubscriptionId === where.provider_providerSubscriptionId.providerSubscriptionId
        ) {
          return intent;
        }
      }
      return null;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<IntentRow> }) => {
      const intent = this.intents.get(where.id);
      if (!intent) throw new Error("not found");
      Object.assign(intent, data);
      return intent;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id?: string;
        organizationId?: string;
        provider?: string;
        providerTransactionId?: string;
        status?: string | string[] | { in: string[] };
        transactionDispatched?: boolean;
      };
      data: Partial<IntentRow>;
    }): Promise<{ count: number }> => {
      const statuses =
        where.status === undefined
          ? undefined
          : typeof where.status === "string"
            ? [where.status]
            : Array.isArray(where.status)
              ? where.status
              : where.status.in;
      let count = 0;
      for (const intent of this.intents.values()) {
        if (
          (where.id === undefined || intent.id === where.id) &&
          (where.organizationId === undefined || intent.organizationId === where.organizationId) &&
          (where.provider === undefined || intent.provider === where.provider) &&
          (where.providerTransactionId === undefined ||
            intent.providerTransactionId === where.providerTransactionId) &&
          (statuses === undefined || statuses.includes(intent.status)) &&
          (where.transactionDispatched === undefined ||
            (intent.transactionDispatched ?? false) === where.transactionDispatched)
        ) {
          Object.assign(intent, data);
          count += 1;
        }
      }
      return { count };
    },
  };

  readonly subscription = {
    findMany: async ({
      where,
    }: {
      where: { provider: { not: string }; providerSubscriptionId: { not: null } };
    }): Promise<SubscriptionRow[]> =>
      [...this.subscriptions.values()].filter(
        (row) => row.provider !== where.provider.not && row.providerSubscriptionId !== null,
      ),
    findUnique: async ({
      where,
    }: {
      where: {
        organizationId?: string;
        provider_providerSubscriptionId?: { provider: string; providerSubscriptionId: string };
      };
    }): Promise<SubscriptionRow | null> => {
      if (where.organizationId !== undefined) {
        return this.subscriptions.get(where.organizationId) ?? null;
      }
      if (where.provider_providerSubscriptionId !== undefined) {
        for (const row of this.subscriptions.values()) {
          if (
            row.provider === where.provider_providerSubscriptionId.provider &&
            row.providerSubscriptionId === where.provider_providerSubscriptionId.providerSubscriptionId
          ) {
            return row;
          }
        }
      }
      return null;
    },
    findFirst: async ({
      where,
    }: {
      where: { provider?: string; providerSubscriptionId?: string | null };
    }): Promise<SubscriptionRow | null> => {
      for (const row of this.subscriptions.values()) {
        if (
          row.provider === where.provider &&
          row.providerSubscriptionId === where.providerSubscriptionId
        ) {
          return row;
        }
      }
      return null;
    },
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { organizationId: string };
      create: SubscriptionRow;
      update: Partial<SubscriptionRow>;
    }): Promise<SubscriptionRow> => {
      const existing = this.subscriptions.get(where.organizationId);
      if (existing !== undefined) {
        Object.assign(existing, update);
        return existing;
      }
      const created = { ...create };
      this.subscriptions.set(where.organizationId, created);
      return created;
    },
    update: async ({
      where,
      data,
    }: {
      where: { organizationId: string };
      data: Partial<SubscriptionRow>;
    }): Promise<SubscriptionRow> => {
      const existing = this.subscriptions.get(where.organizationId);
      if (existing === undefined) throw new Error("subscription not found");
      Object.assign(existing, data);
      return existing;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        organizationId: string;
        provider: string;
        providerSubscriptionId: string;
        status: string;
        providerUpdatedAt: Date;
        pendingOperationId?: string | null;
        pendingSeatLimitAt?: Date | null;
        pendingRecoveryTransactionId?: string | null;
      };
      data: Partial<SubscriptionRow>;
    }): Promise<{ count: number }> => {
      const existing = this.subscriptions.get(where.organizationId);
      if (
        existing === undefined ||
        existing.provider !== where.provider ||
        existing.providerSubscriptionId !== where.providerSubscriptionId ||
        existing.status !== where.status ||
        existing.providerUpdatedAt.getTime() !== where.providerUpdatedAt.getTime()
      ) {
        return { count: 0 };
      }
      if (
        where.pendingOperationId !== undefined &&
        (existing.pendingOperationId ?? null) !== where.pendingOperationId
      ) {
        return { count: 0 };
      }
      if (
        where.pendingRecoveryTransactionId !== undefined &&
        (existing.pendingRecoveryTransactionId ?? null) !== where.pendingRecoveryTransactionId
      ) {
        return { count: 0 };
      }
      if (where.pendingSeatLimitAt !== undefined) {
        if (where.pendingSeatLimitAt === null) {
          if (existing.pendingSeatLimitAt != null) return { count: 0 };
        } else if (
          !(existing.pendingSeatLimitAt instanceof Date) ||
          existing.pendingSeatLimitAt.getTime() !== where.pendingSeatLimitAt.getTime()
        ) {
          return { count: 0 };
        }
      }
      Object.assign(existing, data);
      return { count: 1 };
    },
  };

  readonly organization = {
    findUnique: async ({ where }: { where: { id: string } }): Promise<{ id: string } | null> =>
      this.organizations.has(where.id) ? { id: where.id } : null,
  };

  readonly billingEvent = {
    count: async ({ where }: { where: { processedAt: null; receivedAt: { lt: Date } } }): Promise<number> =>
      this.events.filter((event) => event.processedAt === null && event.receivedAt < where.receivedAt.lt).length,
  };

  // lockOrganization() calls this; the fake does not need real locking.
  async $executeRaw(): Promise<number> {
    return 0;
  }

  async $queryRaw<T>(): Promise<T> {
    if (this.seatUsage !== undefined) {
      return [{ members: this.seatUsage.members, pending: this.seatUsage.pending }] as unknown as T;
    }
    return [{ id: "x" }] as unknown as T;
  }

  async $transaction<T>(callback: (tx: FakePrisma) => Promise<T>): Promise<T> {
    this.transactionHook?.();
    const hook = this.transactionSubscriptionReadHook;
    if (hook === undefined) {
      return callback(this);
    }
    const findUnique = this.subscription.findUnique;
    this.subscription.findUnique = async (args: Parameters<typeof findUnique>[0]) => {
      const row = await findUnique(args);
      if (row === null) {
        return null;
      }
      const snapshot = { ...row };
      hook(row);
      return snapshot;
    };
    try {
      return await callback(this);
    } finally {
      this.subscription.findUnique = findUnique;
    }
  }

  asService(): PrismaService {
    return this as unknown as PrismaService;
  }
}

class FakeBilling {
  readonly calls: Array<{
    provider: string;
    snapshot: SubscriptionSnapshot;
    currentSnapshot: boolean;
    freshReadAt: Date | null;
    deadline?: number;
  }> = [];
  readonly outcomes = new Map<string, ApplyOutcome>();

  constructor(private readonly prisma: FakePrisma) {}

  async applySnapshot(
    provider: string,
    snapshot: SubscriptionSnapshot,
    currentSnapshot = true,
    freshReadAt: Date | null = null,
    deadline?: number,
  ): Promise<ApplyOutcome> {
    this.calls.push({ provider, snapshot, currentSnapshot, freshReadAt, deadline });
    const row = this.prisma.subscriptions.get(snapshot.organizationId);
    if (row !== undefined) {
      Object.assign(row, {
        provider,
        providerSubscriptionId: snapshot.providerSubscriptionId,
        plan: snapshot.plan,
        status: snapshot.status,
        providerUpdatedAt: snapshot.occurredAt,
      });
    } else {
      this.prisma.subscriptions.set(snapshot.organizationId, {
        id: snapshot.providerSubscriptionId,
        organizationId: snapshot.organizationId,
        provider,
        providerSubscriptionId: snapshot.providerSubscriptionId,
        plan: snapshot.plan,
        status: snapshot.status,
        providerUpdatedAt: snapshot.occurredAt,
      });
    }
    if (snapshot.organizationId !== null) {
      await completeSnapshotIntent(
        this.prisma as unknown as Parameters<typeof completeSnapshotIntent>[0],
        provider,
        snapshot.organizationId,
        snapshot.providerSubscriptionId,
      );
    }
    return this.outcomes.get(snapshot.organizationId) ?? "applied";
  }

  asService(): BillingService {
    return this as unknown as BillingService;
  }
}

class FakeProvider {
  readonly name = "paddle";
  readonly subscriptionReads: string[] = [];
  readonly subscriptionLifecycleReads: string[] = [];
  readonly checkoutTransactionReads: string[] = [];
  readonly transactionDetailsReads: string[] = [];
  readonly lastPaidPeriodEndCalls: Array<{
    providerSubscriptionId: string;
    options?: { deadline?: number };
  }> = [];
  listSubscriptionCallCount = 0;
  readonly replies = new Map<string, SubscriptionSnapshot | Error | null>();
  readonly subscriptionLifecycleReplies = new Map<string, SubscriptionLifecycle | Error | null>();
  readonly transactionReplies = new Map<string, CheckoutTransaction | Error | null>();
  readonly transactionDetailsReplies = new Map<string, TransactionDetails | Error | null>();
  readonly attemptTransactionReplies = new Map<string, CustomerTransaction | Error | null>();
  readonly attemptTransactionLookups: Array<{
    providerCustomerId: string;
    attemptId: string;
    options?: { deadline?: number };
  }> = [];
  readonly customerBindingRequests: Array<{
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }> = [];
  readonly customerReplies = new Map<string, CustomerSubscriptionState[] | Error>();
  readonly listReplies: SubscriptionSnapshot[] = [];
  readonly transactionIdsBySubscription = new Map<string, string[] | Error>();
  readonly listSubscriptionTransactionIdsReads: string[] = [];
  readonly lastPaidPeriodEndReplies = new Map<string, Date | Error | null>();

  async getSubscription(providerSubscriptionId: string): Promise<SubscriptionSnapshot | null> {
    this.subscriptionReads.push(providerSubscriptionId);
    const reply = this.replies.get(providerSubscriptionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  async getSubscriptionLifecycle(
    providerSubscriptionId: string,
  ): Promise<SubscriptionLifecycle | null> {
    this.subscriptionLifecycleReads.push(providerSubscriptionId);
    const reply = this.subscriptionLifecycleReplies.get(providerSubscriptionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  readonly listSubscriptionDeadlines: Array<{ deadline?: number }> = [];

  async listSubscriptions(options?: { deadline?: number }): Promise<SubscriptionSnapshot[]> {
    this.listSubscriptionCallCount += 1;
    this.listSubscriptionDeadlines.push(options ?? {});
    return this.listReplies;
  }

  async listCustomerSubscriptionStates(
    providerCustomerId: string,
  ): Promise<CustomerSubscriptionState[]> {
    const reply = this.customerReplies.get(providerCustomerId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? [];
  }

  async listSubscriptionTransactionIds(providerSubscriptionId: string): Promise<string[]> {
    this.listSubscriptionTransactionIdsReads.push(providerSubscriptionId);
    const reply = this.transactionIdsBySubscription.get(providerSubscriptionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? [];
  }

  async getLastPaidPeriodEnd(
    providerSubscriptionId: string,
    options?: { deadline?: number },
  ): Promise<Date | null> {
    this.lastPaidPeriodEndCalls.push({ providerSubscriptionId, options });
    const reply = this.lastPaidPeriodEndReplies.get(providerSubscriptionId);
    if (reply instanceof Error) {
      throw reply;
    }
    if (reply !== undefined) {
      return reply;
    }
    const snapshotReply = this.replies.get(providerSubscriptionId);
    if (snapshotReply instanceof Error || snapshotReply === null || snapshotReply === undefined) {
      return null;
    }
    return snapshotReply.currentPeriodEnd;
  }

  async getCheckoutTransaction(
    providerTransactionId: string,
  ): Promise<CheckoutTransaction | null> {
    this.checkoutTransactionReads.push(providerTransactionId);
    const reply = this.transactionReplies.get(providerTransactionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  async getTransactionDetails(
    providerTransactionId: string,
    options?: { deadline?: number },
  ): Promise<TransactionDetails | null> {
    void options;
    this.transactionDetailsReads.push(providerTransactionId);
    const reply = this.transactionDetailsReplies.get(providerTransactionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  async findCustomerTransactionByAttemptId(
    providerCustomerId: string,
    attemptId: string,
    options?: { deadline?: number },
  ): Promise<CustomerTransaction | null> {
    this.attemptTransactionLookups.push({ providerCustomerId, attemptId, options });
    const reply = this.attemptTransactionReplies.get(`${providerCustomerId}|${attemptId}`);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  async ensureCustomerBound(input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    this.customerBindingRequests.push(input);
    return input.attributableCustomerIds.includes(input.providerCustomerId)
      ? {
          status: "bound",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: input.organizationId,
        }
      : {
          status: "ambiguous",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: null,
        };
  }

  async expectedCheckoutItems(
    plan: string,
    interval: string,
    extraSeats: number,
  ): Promise<{ priceId: string; quantity: number }[] | null> {
    const items = [{ priceId: `pri_01hv${plan}_${interval}_base`, quantity: 1 }];
    if (plan === "team" && extraSeats > 0) {
      items.push({ priceId: `pri_01hv${plan}_${interval}_seat`, quantity: extraSeats });
    }
    return items;
  }
}

type SentAlert = { condition: string; subjectId: string; details: Record<string, unknown> };

function fakeAlerts(sent: SentAlert[]): BillingAlerts {
  return {
    async send(condition: string, subjectId: string, details: Record<string, unknown> = {}) {
      sent.push({ condition, subjectId, details });
      return true;
    },
  } as unknown as BillingAlerts;
}

function makeReconciliation(provider: FakeProvider | null) {
  const prisma = new FakePrisma();
  const billing = new FakeBilling(prisma);
  const sent: SentAlert[] = [];
  const clock = new FixedClock();
  const reconciliation = new BillingReconciliation(
    prisma.asService(),
    provider as unknown as BillingProvider | null,
    billing.asService(),
    fakeAlerts(sent),
    clock,
  );
  return { prisma, billing, sent, reconciliation, clock };
}

function makeReconciliationWithService(provider: FakeProvider) {
  const prisma = new FakePrisma();
  const clock = new FixedClock();
  const sent: SentAlert[] = [];
  const alerts = fakeAlerts(sent);
  const billing = new BillingService(
    prisma.asService(),
    clock,
    alerts,
    provider as unknown as BillingProvider,
  );
  const reconciliation = new BillingReconciliation(
    prisma.asService(),
    provider as unknown as BillingProvider,
    billing,
    alerts,
    clock,
  );
  return { prisma, billing, sent, reconciliation };
}

function snapshot(over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    providerSubscriptionId: "sub_1",
    providerCustomerId: "ct_1",
    organizationId: null,
    originTransactionId: null,
    plan: "team",
    interval: "month",
    status: "active",
    currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
    cancelAtPeriodEnd: false,
    extraSeats: 0,
    occurredAt: new Date("2026-01-15T00:00:00Z"),
    ...over,
  };
}

function customerState(over: Partial<CustomerSubscriptionState> = {}): CustomerSubscriptionState {
  return { providerSubscriptionId: "sub_1", status: "active", ...over };
}

function transactionDetails(over: Partial<TransactionDetails> = {}): TransactionDetails {
  return {
    status: "completed",
    providerCustomerId: "ct_1",
    providerSubscriptionId: "sub_1",
    items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    ...over,
  };
}

function seedIntent(prisma: FakePrisma, over: Partial<IntentRow> = {}): IntentRow {
  const intent: IntentRow = {
    id: "intent_1",
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    organizationId: "org_1",
    provider: "paddle",
    providerTransactionId: "txn_1",
    providerCustomerId: "ct_1",
    providerSubscriptionId: null,
    plan: "team",
    interval: "month",
    extraSeats: 0,
    expectedItems: null,
    status: "completed",
    transactionDispatched: false,
    transactionSendRefused: false,
    sendDeadlineAt: null,
    ...over,
  };
  prisma.intents.set(intent.id, intent);
  return intent;
}

function subscriptionRow(organizationId: string, providerSubscriptionId: string | null = "sub_1"): SubscriptionRow {
  return {
    id: providerSubscriptionId ?? "sub_none",
    organizationId,
    provider: "paddle",
    providerSubscriptionId,
    providerCustomerId: null,
    plan: "team",
    status: "past_due",
    providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    currentPeriodEnd: null,
    deletesAt: null,
  };
}

describe("BillingReconciliation.reconcileAll", () => {
  it("stops before provider calls when the deadline has passed", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set("sub_1", snapshot({ status: "active" }));

    const result = await reconciliation.reconcileAll({ deadline: Date.now() - 1 });

    expect(result).toEqual({ checked: 0, repaired: 0, failed: 0, truncated: true });
    expect(provider.subscriptionReads).toEqual([]);
    expect(provider.listSubscriptionCallCount).toBe(0);
    expect(billing.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("processes at most the tracked-row batch limit per run", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    const totalRows = RECONCILIATION_TRACKED_ROW_BATCH_SIZE + 5;
    for (let index = 0; index < totalRows; index += 1) {
      const organizationId = `org_${index.toString().padStart(3, "0")}`;
      const providerSubscriptionId = `sub_${index.toString().padStart(3, "0")}`;
      prisma.subscriptions.set(organizationId, subscriptionRow(organizationId, providerSubscriptionId));
      provider.replies.set(
        providerSubscriptionId,
        snapshot({
          organizationId,
          providerSubscriptionId,
          status: "active",
        }),
      );
    }

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({
      checked: RECONCILIATION_TRACKED_ROW_BATCH_SIZE,
      repaired: RECONCILIATION_TRACKED_ROW_BATCH_SIZE,
      failed: 0,
      truncated: true,
    });
    expect(provider.subscriptionReads).toHaveLength(RECONCILIATION_TRACKED_ROW_BATCH_SIZE);
    expect(billing.calls).toHaveLength(RECONCILIATION_TRACKED_ROW_BATCH_SIZE);
    expect(sent).toEqual([]);
  });

  it("advances the tracked-row window by a whole batch each day", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    const totalRows = RECONCILIATION_TRACKED_ROW_BATCH_SIZE * 2 + 5;
    for (let index = 0; index < totalRows; index += 1) {
      const organizationId = `org_${index.toString().padStart(3, "0")}`;
      const providerSubscriptionId = `sub_${index.toString().padStart(3, "0")}`;
      prisma.subscriptions.set(organizationId, subscriptionRow(organizationId, providerSubscriptionId));
      provider.replies.set(
        providerSubscriptionId,
        snapshot({
          organizationId,
          providerSubscriptionId,
          status: "active",
        }),
      );
    }
    const day = Math.floor(new FixedClock().now().getTime() / 86_400_000);
    const startOffset = (day * RECONCILIATION_TRACKED_ROW_BATCH_SIZE) % totalRows;
    const expectedReads = Array.from(
      { length: RECONCILIATION_TRACKED_ROW_BATCH_SIZE },
      (_, index) => `sub_${((startOffset + index) % totalRows).toString().padStart(3, "0")}`,
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({
      checked: RECONCILIATION_TRACKED_ROW_BATCH_SIZE,
      repaired: RECONCILIATION_TRACKED_ROW_BATCH_SIZE,
      failed: 0,
      truncated: true,
    });
    expect(provider.subscriptionReads).toEqual(expectedReads);
    expect(billing.calls).toHaveLength(RECONCILIATION_TRACKED_ROW_BATCH_SIZE);
  });

  it("passes the reconciliation deadline to subscription listing", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set("sub_1", snapshot({ status: "active" }));
    const deadline = Date.now() + 60_000;

    await reconciliation.reconcileAll({ deadline });

    expect(provider.listSubscriptionDeadlines).toEqual([{ deadline }]);
  });

  it("passes the reconciliation deadline to applySnapshot and verifies paid history once", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set(
      "sub_1",
      snapshot({
        organizationId: "org_1",
        status: "canceled",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
        currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
      }),
    );
    const applySnapshot = billing.applySnapshot.bind(billing);
    const applySnapshotDeadlines: Array<number | undefined> = [];
    billing.applySnapshot = async (
      providerName: string,
      subscriptionSnapshot: SubscriptionSnapshot,
      currentSnapshot?: boolean,
      freshReadAt?: Date | null,
      deadlineMs?: number,
    ) => {
      applySnapshotDeadlines.push(deadlineMs);
      return applySnapshot(
        providerName,
        subscriptionSnapshot,
        currentSnapshot,
        freshReadAt,
        deadlineMs,
      );
    };
    const deadline = Date.now() + 60_000;

    const result = await reconciliation.reconcileAll({ deadline });

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(applySnapshotDeadlines).toEqual([deadline]);
    expect(provider.lastPaidPeriodEndCalls).toEqual([
      { providerSubscriptionId: "sub_1", options: { deadline } },
    ]);
  });

  it("passes the reconciliation deadline when applying a listed snapshot", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_2");
    seedIntent(prisma, { organizationId: "org_2", providerSubscriptionId: "sub_list" });
    provider.replies.set(
      "sub_list",
      snapshot({ providerSubscriptionId: "sub_list", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_list", status: "active" }),
    );
    const deadline = Date.now() + 60_000;

    const result = await reconciliation.reconcileAll({ deadline });

    expect(result.repaired).toBe(1);
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].deadline).toBe(deadline);
    expect(billing.calls[0].freshReadAt).toBeNull();
  });

  it("repairs a changed row through BillingService", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set("sub_1", snapshot({ status: "active", extraSeats: 2 }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].provider).toBe("paddle");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "active",
      providerSubscriptionId: "sub_1",
      providerUpdatedAt: snapshot().occurredAt,
    });
    expect(sent).toEqual([]);
  });

  it("keeps a recovery marker when an unrelated past_due update is applied", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      pendingRecoveryTransactionId: "txn_0123456789abcdefghjkmnpqrw",
    });
    provider.replies.set("sub_1", snapshot({ status: "past_due" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "past_due",
      pendingOperationId: null,
      pendingRecoveryTransactionId: "txn_0123456789abcdefghjkmnpqrw",
    });
  });

  it("clears a recovery marker when reconciliation verifies its exact transaction settled", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      providerCustomerId: "ct_1",
      pendingRecoveryTransactionId: "txn_0123456789abcdefghjkmnpqrw",
    });
    provider.transactionDetailsReplies.set(
      "txn_0123456789abcdefghjkmnpqrw",
      transactionDetails({ status: "paid", providerCustomerId: "ct_1", providerSubscriptionId: "sub_1" }),
    );
    provider.replies.set("sub_1", snapshot({ status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "active",
      pendingOperationId: null,
      pendingRecoveryTransactionId: null,
    });
  });

  it("preserves a recovery marker registered for another transaction while applying a settled snapshot", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliationWithService(provider);
    const settledTransaction = "txn_0123456789abcdefghjkmnpqrw";
    const laterTransaction = "txn_0123456789abcdefghjkmnpqrz";
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      providerCustomerId: "ct_1",
      pendingRecoveryTransactionId: settledTransaction,
    });
    provider.transactionDetailsReplies.set(
      settledTransaction,
      transactionDetails({ status: "paid", providerCustomerId: "ct_1", providerSubscriptionId: "sub_1" }),
    );
    provider.replies.set("sub_1", snapshot({ status: "active" }));
    prisma.transactionSubscriptionReadHook = (row) => {
      row.pendingRecoveryTransactionId = laterTransaction;
    };

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "active",
      providerUpdatedAt: snapshot().occurredAt,
      pendingRecoveryTransactionId: laterTransaction,
    });
  });

  it("clears an abandoned recovery marker when a canceled subscription is replaced", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1", null),
      status: "canceled",
      pendingRecoveryTransactionId: "txn_0123456789abcdefghjkmnpqrw",
    });
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_new" });
    provider.replies.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
      pendingRecoveryTransactionId: null,
    });
  });

  it("clears a recovery marker registered for the replaced subscription during replacement", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const lateTransaction = "txn_0123456789abcdefghjkmnpqrw";
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1", null),
      status: "canceled",
    });
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_new" });
    provider.replies.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );
    prisma.transactionSubscriptionReadHook = (row) => {
      row.pendingRecoveryTransactionId = lateTransaction;
    };

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
      pendingRecoveryTransactionId: null,
    });
  });

  it("clears a pending seat limit when reconciliation reads the requested provider terms within the limit", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      plan: "team",
      extraSeats: 5,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    provider.replies.set(
      "sub_1",
      snapshot({ organizationId: "org_1", plan: "standard", extraSeats: 0 }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      plan: "standard",
      extraSeats: 0,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
    });
    expect(sent).toEqual([]);
  });

  it("keeps a pending seat limit when the stored revision still has higher seats", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const revision = new Date("2026-01-15T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      providerUpdatedAt: revision,
      plan: "team",
      extraSeats: 5,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T01:55:00Z"),
    });
    provider.replies.set(
      "sub_1",
      snapshot({
        organizationId: "org_1",
        plan: "standard",
        extraSeats: 0,
        occurredAt: revision,
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T01:55:00Z"),
    });
    expect(sent).toEqual([]);
  });

  it("keeps a pending seat limit for a stale webhook snapshot", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const revision = new Date("2026-01-15T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      providerUpdatedAt: revision,
      plan: "team",
      extraSeats: 5,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
    });
    const providerName = prisma.subscriptions.get("org_1")!.provider;
    const outcome = await billing.applySnapshot(
      providerName,
      snapshot({
        organizationId: "org_1",
        plan: "standard",
        extraSeats: 0,
        occurredAt: revision,
      }),
      false,
      null,
    );

    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
    });
    expect(sent).toEqual([]);
  });

  it("keeps a pending seat limit when reconciliation reads provider seats above it", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const pendingSeatLimitAt = new Date("2026-01-16T01:55:00Z");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      plan: "team",
      extraSeats: 0,
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
    });
    provider.replies.set(
      "sub_1",
      snapshot({ organizationId: "org_1", plan: "team", extraSeats: 2 }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      plan: "team",
      extraSeats: 2,
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
    });
    expect(sent).toEqual([]);
  });

  it("does not settle an upgrade marker from a renewal snapshot with identical terms", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const pendingSeatLimitAt = new Date("2026-01-16T01:55:00Z");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      plan: "standard",
      extraSeats: 0,
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    provider.replies.set(
      "sub_1",
      snapshot({
        organizationId: "org_1",
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    expect(sent).toEqual([]);
  });

  it("settles and clears the pending marker when reconciliation reads the stored target", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      plan: "standard",
      extraSeats: 0,
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    provider.replies.set(
      "sub_1",
      snapshot({
        organizationId: "org_1",
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      plan: "team",
      extraSeats: 5,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(sent).toEqual([]);
  });

  it("clears a pending seat limit when reconciliation reads a canceled subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...subscriptionRow("org_1"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
    });
    provider.replies.set(
      "sub_1",
      snapshot({ organizationId: "org_1", status: "canceled" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "canceled",
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
    });
    expect(sent).toEqual([]);
  });

  it("does not clear a pending operation written after reconciliation started its provider read", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set(
      "sub_1",
      snapshot({
        organizationId: "org_1",
        providerSubscriptionId: "sub_1",
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
    );
    const readSubscription = provider.getSubscription.bind(provider);
    provider.getSubscription = async (providerSubscriptionId: string) => {
      const reply = await readSubscription(providerSubscriptionId);
      const row = prisma.subscriptions.get("org_1");
      if (row !== undefined) {
        prisma.subscriptions.set("org_1", {
          ...row,
          pendingOperationId: "op_new",
          pendingSettledAt: markerAt,
          pendingSeatLimit: 1,
          pendingSeatLimitAt: markerAt,
          pendingPlan: "standard",
          pendingInterval: "month",
          pendingExtraSeats: 0,
        });
      }
      return reply;
    };

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(provider.subscriptionReads).toEqual(["sub_1"]);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      plan: "team",
      status: "past_due",
      pendingOperationId: "op_new",
      pendingSettledAt: markerAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
  });

  it("skips and alerts when the provider organization differs", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma, { organizationId: "org_2", providerSubscriptionId: "sub_1" });
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(sent).toEqual([
      {
        condition: "reconcile.organization_mismatch",
        subjectId: "org_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("alerts and counts a missing subscription without changing the row", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set("sub_1", null);

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 1, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({ status: "past_due" });
    expect(sent).toEqual([
      {
        condition: "reconcile.subscription_missing",
        subjectId: "org_1",
        details: { organizationId: "org_1" },
      },
      { condition: "reconcile.failed", subjectId: "job", details: { count: 1 } },
    ]);
  });

  it("continues after one provider error and alerts once with the failed count", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.set("org_2", subscriptionRow("org_2", "sub_2"));
    provider.replies.set("sub_1", new Error("provider unavailable"));
    seedIntent(prisma, { organizationId: "org_2", providerSubscriptionId: "sub_2" });
    provider.replies.set("sub_2", snapshot({ providerSubscriptionId: "sub_2", status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 2, repaired: 1, failed: 1, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].provider).toBe("paddle");
    expect(prisma.subscriptions.get("org_2")?.status).toBe("active");
    expect(sent).toEqual([
      { condition: "reconcile.failed", subjectId: "job", details: { count: 1 } },
    ]);
  });

  it("is a no-op when no provider is configured", async () => {
    const { prisma, billing, sent, reconciliation } = makeReconciliation(null);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("ignores grant subscriptions and rows without a provider subscription id", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_grant", subscriptionRow("org_grant", "sub_grant"));
    prisma.subscriptions.get("org_grant")!.provider = "grant";
    prisma.subscriptions.set("org_none", subscriptionRow("org_none", null));
    provider.replies.set("sub_grant", snapshot({ organizationId: "org_grant", providerSubscriptionId: "sub_grant" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
  });

  it("restores a provider subscription whose local row is absent", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_2");
    seedIntent(prisma, { organizationId: "org_2", providerSubscriptionId: "sub_2" });
    provider.replies.set(
      "sub_2",
      snapshot({ providerSubscriptionId: "sub_2", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_2", status: "active" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].provider).toBe("paddle");
    expect(billing.calls[0].snapshot.providerSubscriptionId).toBe("sub_2");
    expect(prisma.subscriptions.get("org_2")).toMatchObject({
      status: "active",
      providerSubscriptionId: "sub_2",
    });
    expect(sent).toEqual([]);
  });

  it("does not touch an existing row through the provider list pass", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_row"));
    provider.replies.set(
      "sub_row",
      snapshot({ providerSubscriptionId: "sub_row", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_list", status: "canceled" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls.map((call) => call.snapshot.providerSubscriptionId)).toEqual(["sub_row"]);
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_row");
  });
  it("restores the active snapshot when the canceled snapshot is listed first", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_2");
    seedIntent(prisma, { id: "intent_old", organizationId: "org_2", providerSubscriptionId: "sub_old" });
    seedIntent(prisma, { id: "intent_new", organizationId: "org_2", providerSubscriptionId: "sub_new" });
    provider.replies.set(
      "sub_new",
      snapshot({
        providerSubscriptionId: "sub_new",
        status: "active",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      }),
    );
    provider.listReplies.push(
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        occurredAt: new Date("2026-01-10T00:00:00Z"),
      }),
      snapshot({
        providerSubscriptionId: "sub_new",
        status: "active",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].snapshot.providerSubscriptionId).toBe("sub_new");
    expect(prisma.subscriptions.get("org_2")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
    });
    expect(sent).toEqual([]);
  });

  it("replaces a grant row with a live paid subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      id: "sub_1",
      organizationId: "org_1",
      provider: "grant",
      providerSubscriptionId: null,
      plan: "team",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_paid" });
    provider.replies.set(
      "sub_paid",
      snapshot({ providerSubscriptionId: "sub_paid", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_paid", status: "active" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].snapshot.providerSubscriptionId).toBe("sub_paid");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      provider: "paddle",
      providerSubscriptionId: "sub_paid",
      status: "active",
    });
    expect(sent).toEqual([]);
  });

  it("replaces a canceled row with a live paid subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      id: "sub_1",
      organizationId: "org_1",
      provider: "paddle",
      providerSubscriptionId: null,
      plan: "team",
      status: "canceled",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_new" });
    provider.replies.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].snapshot.providerSubscriptionId).toBe("sub_new");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      provider: "paddle",
      providerSubscriptionId: "sub_new",
      status: "active",
    });
    expect(sent).toEqual([]);
  });

  it("does not replace a canceled row with a cached live replacement that the provider now reports canceled", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    const canceledRowUpdatedAt = new Date("2026-01-20T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      id: "sub_old",
      organizationId: "org_1",
      provider: "paddle",
      providerSubscriptionId: "sub_old",
      providerCustomerId: null,
      plan: "team",
      status: "canceled",
      providerUpdatedAt: canceledRowUpdatedAt,
    });
    seedIntent(prisma, { id: "intent_old", providerSubscriptionId: "sub_old" });
    seedIntent(prisma, { id: "intent_new", providerSubscriptionId: "sub_new" });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        occurredAt: new Date("2026-01-10T00:00:00Z"),
      }),
    );
    provider.listReplies.push(
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        occurredAt: new Date("2026-01-10T00:00:00Z"),
      }),
      snapshot({
        providerSubscriptionId: "sub_new",
        status: "active",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      }),
    );
    provider.replies.set(
      "sub_new",
      snapshot({
        providerSubscriptionId: "sub_new",
        status: "canceled",
        occurredAt: new Date("2026-01-21T00:00:00Z"),
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_old",
      status: "canceled",
      providerUpdatedAt: canceledRowUpdatedAt,
    });
    expect(sent).toEqual([]);
  });

  it("does not replace a grant row with a cached live subscription that the provider reports canceled", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      id: "sub_grant",
      organizationId: "org_1",
      provider: "grant",
      providerSubscriptionId: null,
      providerCustomerId: null,
      plan: "team",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    seedIntent(prisma, { providerSubscriptionId: "sub_paid" });
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_paid", status: "active" }),
    );
    provider.replies.set(
      "sub_paid",
      snapshot({
        providerSubscriptionId: "sub_paid",
        status: "canceled",
        occurredAt: new Date("2026-01-21T00:00:00Z"),
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 0, failed: 0, truncated: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      provider: "grant",
      providerSubscriptionId: null,
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    expect(sent).toEqual([]);
  });

  it("alerts and makes no change when two live snapshots exist", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_2");
    seedIntent(prisma, { id: "intent_a", organizationId: "org_2", providerSubscriptionId: "sub_a" });
    seedIntent(prisma, { id: "intent_b", organizationId: "org_2", providerSubscriptionId: "sub_b" });
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_a", status: "active" }),
      snapshot({ providerSubscriptionId: "sub_b", status: "trialing" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 0, failed: 1, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.has("org_2")).toBe(false);
    expect(sent).toEqual([
      {
        condition: "reconcile.ambiguous_subscriptions",
        subjectId: "org_2",
        details: { organizationId: "org_2" },
      },
      { condition: "reconcile.failed", subjectId: "job", details: { count: 1 } },
    ]);
  });
});


describe("BillingReconciliation intent attribution", () => {
  it("attributes a listed subscription through a transaction intent and binds it", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_2");
    seedIntent(prisma, { organizationId: "org_2", status: "open" });
    provider.transactionIdsBySubscription.set("sub_2", ["txn_1"]);
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ providerSubscriptionId: "sub_2" }),
    );
    provider.replies.set(
      "sub_2",
      snapshot({ providerSubscriptionId: "sub_2", status: "active" }),
    );
    provider.listReplies.push(snapshot({ providerSubscriptionId: "sub_2", status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls[0].snapshot.organizationId).toBe("org_2");
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: "sub_2",
      status: "completed",
    });
    expect(sent).toEqual([]);
  });

  it("confirms a replacement candidate after provider reads outside the lock transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_old"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    seedIntent(prisma, { providerSubscriptionId: null });
    provider.transactionIdsBySubscription.set("sub_new", ["txn_1"]);
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ providerSubscriptionId: "sub_new" }),
    );
    provider.listReplies.push(
      snapshot({ providerSubscriptionId: "sub_new", organizationId: "org_1" }),
    );
    provider.replies.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", organizationId: null }),
    );
    const order: string[] = [];
    prisma.transactionHook = () => order.push("transaction");
    const getSubscription = provider.getSubscription.bind(provider);
    provider.getSubscription = async (providerSubscriptionId: string) => {
      order.push("getSubscription");
      return getSubscription(providerSubscriptionId);
    };
    const listTransactionIds = provider.listSubscriptionTransactionIds.bind(provider);
    provider.listSubscriptionTransactionIds = async (providerSubscriptionId: string) => {
      order.push("provider_listing");
      return listTransactionIds(providerSubscriptionId);
    };

    const result = await reconciliation.reconcileAll();

    expect(result.repaired).toBe(1);
    expect(order.filter((entry) => entry === "transaction")).toHaveLength(1);
    const transactionIndex = order.indexOf("transaction");
    expect(order.lastIndexOf("getSubscription")).toBeLessThan(transactionIndex);
    expect(order.indexOf("provider_listing")).toBeLessThan(transactionIndex);
  });

  it("attributes a row snapshot by origin transaction without listing transactions", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma);
    provider.transactionDetailsReplies.set("txn_1", transactionDetails());
    provider.replies.set(
      "sub_1",
      snapshot({ originTransactionId: "txn_1", status: "active" }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls).toHaveLength(1);
    expect(prisma.intents.get("intent_1")?.providerSubscriptionId).toBe("sub_1");
    expect(prisma.subscriptions.get("org_1")?.status).toBe("active");
    expect(sent).toEqual([]);
  });

  it("attributes a legacy stored subscription when transaction listing finds no intent", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.transactionIdsBySubscription.set("sub_1", []);
    provider.replies.set("sub_1", snapshot({ originTransactionId: null, status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: false });
    expect(provider.listSubscriptionTransactionIdsReads).toEqual(["sub_1"]);
    expect(prisma.intents.size).toBe(0);
    expect(billing.calls).toHaveLength(1);
    expect(billing.calls[0].snapshot.organizationId).toBe("org_1");
    expect(prisma.subscriptions.get("org_1")?.status).toBe("active");
    expect(sent).toEqual([]);
  });

  it("attributes a subscription after checkout terms changed when the origin transaction matches", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.organizations.add("org_2");
    seedIntent(prisma, { organizationId: "org_2", status: "open" });
    provider.transactionIdsBySubscription.set("sub_2", ["txn_1"]);
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ providerSubscriptionId: "sub_2" }),
    );
    provider.replies.set(
      "sub_2",
      snapshot({
        providerSubscriptionId: "sub_2",
        status: "active",
        plan: "standard",
        interval: "year",
        extraSeats: 2,
      }),
    );
    provider.listReplies.push(
      snapshot({
        providerSubscriptionId: "sub_2",
        status: "active",
        plan: "standard",
        interval: "year",
        extraSeats: 2,
      }),
    );

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(billing.calls[0].snapshot.organizationId).toBe("org_2");
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: "sub_2",
      status: "completed",
    });
    expect(billing.calls[0].snapshot).toMatchObject({
      organizationId: "org_2",
      plan: "standard",
      interval: "year",
      extraSeats: 2,
    });
    expect(prisma.subscriptions.get("org_2")?.plan).toBe("standard");
    expect(sent).toEqual([]);
  });

  it("alerts and ignores a transaction intent whose price ids differ", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma, { status: "open" });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({
        items: [{ priceId: "pri_01hvteam_month_base_old", quantity: 1 }],
      }),
    );
    provider.replies.set("sub_1", snapshot({ status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: null,
      status: "open",
    });
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("alerts and ignores a transaction intent whose quantities differ", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma, { extraSeats: 3, status: "open" });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({
        items: [
          { priceId: "pri_01hvteam_month_base", quantity: 1 },
          { priceId: "pri_01hvteam_month_seat", quantity: 2 },
        ],
      }),
    );
    provider.replies.set("sub_1", snapshot({ status: "active", extraSeats: 3 }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: null,
      status: "open",
    });
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("alerts and ignores a transaction whose subscription id differs from the snapshot", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma, { status: "open" });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ providerSubscriptionId: "sub_other" }),
    );
    provider.replies.set("sub_1", snapshot({ status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: null,
      status: "open",
    });
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("does not attribute an intent already bound to a different subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma, { providerSubscriptionId: "sub_other", status: "completed" });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.replies.set("sub_1", snapshot({ status: "active" }));

    const result = await reconciliation.reconcileAll();

    expect(result).toEqual({ checked: 1, repaired: 0, failed: 0, truncated: false });
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
    expect(sent).toEqual([]);
  });
});

describe("BillingReconciliation.confirmForPurge", () => {
  it("returns true with no row or a grant subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_grant", subscriptionRow("org_grant", "sub_grant"));
    prisma.subscriptions.get("org_grant")!.provider = "grant";

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(true);
    expect(await reconciliation.confirmForPurge("org_grant")).toBe(true);
    expect(billing.calls).toEqual([]);
  });

  it("returns false when the provider throws", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set("sub_1", new Error("provider unavailable"));

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("returns false when the subscription is missing at the provider", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    provider.replies.set("sub_1", null);

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("returns false when the provider snapshot belongs to another organization", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    seedIntent(prisma, { organizationId: "org_2", providerSubscriptionId: "sub_1" });
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1" }));

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("returns false when no provider is configured for a provider subscription", async () => {
    const { prisma, billing, reconciliation } = makeReconciliation(null);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("alerts and returns false when the transaction intent does not match", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    seedIntent(prisma, { extraSeats: 3 });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.replies.set(
      "sub_1",
      snapshot({ providerSubscriptionId: "sub_1", status: "active" }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ status: "canceled", providerSubscriptionId: null }),
    );

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("reads attribution provider data before the lock transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    seedIntent(prisma, { providerSubscriptionId: null });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ providerSubscriptionId: "sub_1" }),
    );
    provider.replies.set(
      "sub_1",
      snapshot({ providerSubscriptionId: "sub_1", status: "past_due" }),
    );
    const order: string[] = [];
    prisma.transactionHook = () => order.push("transaction");
    const getSubscription = provider.getSubscription.bind(provider);
    provider.getSubscription = async (providerSubscriptionId: string) => {
      order.push("getSubscription");
      return getSubscription(providerSubscriptionId);
    };
    const listTransactionIds = provider.listSubscriptionTransactionIds.bind(provider);
    provider.listSubscriptionTransactionIds = async (providerSubscriptionId: string) => {
      order.push("provider_listing");
      return listTransactionIds(providerSubscriptionId);
    };

    await reconciliation.confirmForPurge("org_1");

    expect(order).toEqual(["getSubscription", "provider_listing", "transaction"]);
  });

  it.each([
    ["the stored row", "2026-01-01T00:00:00Z", "2025-10-15T00:00:00Z"],
    ["the provider snapshot", "2025-10-15T00:00:00Z", "2026-01-01T00:00:00Z"],
  ])("counts the grace period from a late cancellation known from %s", async (_source, stored, fetched) => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    prisma.subscriptions.get("org_1")!.verifiedPaidThrough = new Date("2025-11-01T00:00:00Z");
    prisma.subscriptions.get("org_1")!.providerUpdatedAt = new Date(stored);
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1", status: "canceled", currentPeriodEnd: new Date("2025-11-01T00:00:00Z"), occurredAt: new Date(fetched) }));

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
  });

  it("confirms a canceled row without refreshing subscription state", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    // The stored revision is the cancellation itself, long enough ago for the grace period to be over.
    prisma.subscriptions.get("org_1")!.providerUpdatedAt = new Date("2025-10-15T00:00:00Z");
    prisma.subscriptions.get("org_1")!.verifiedPaidThrough = new Date("2025-11-01T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1", status: "canceled", extraSeats: 2, currentPeriodEnd: new Date("2025-11-01T00:00:00Z"), occurredAt: new Date("2025-10-15T00:00:00Z") }));

    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(billing.calls).toEqual([]);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({ status: "canceled", providerSubscriptionId: "sub_1" });
  });

  it("alerts and rejects a canceled row with a conflicting checkout intent", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, sent, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    prisma.subscriptions.get("org_1")!.verifiedPaidThrough = new Date("2025-11-01T00:00:00Z");
    seedIntent(prisma, { extraSeats: 3 });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.transactionDetailsReplies.set(
      "txn_1",
      transactionDetails({ status: "completed", providerSubscriptionId: "sub_1" }),
    );

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
    expect(provider.listSubscriptionTransactionIdsReads).toEqual(["sub_1"]);
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("defers a missing row with a paid checkout replacement", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, { organizationId: "org_missing", providerSubscriptionId: null });
    provider.transactionReplies.set("txn_1", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_new",
    });
    provider.replies.set("sub_new", snapshot({ providerSubscriptionId: "sub_new", status: "active" }));

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers a missing row with an open checkout", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, { organizationId: "org_missing", providerSubscriptionId: null });
    provider.transactionReplies.set("txn_1", {
      status: "ready",
      url: "https://pay.example.com/checkout?_ptxn=txn_1",
      providerSubscriptionId: null,
    });

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers purge while a checkout attempt is creating and never reads its placeholder", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "creating_placeholder",
      providerSubscriptionId: null,
      providerCustomerId: null,
      status: "creating",
      transactionDispatched: true,
    });

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(billing.calls).toEqual([]);
  });

  it("ignores a closed stale attempt without reading its placeholder transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "creating_stale",
      providerSubscriptionId: null,
      providerCustomerId: null,
      status: "closed",
    });

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(true);
    expect(provider.checkoutTransactionReads).toEqual([]);
  });

  it("ignores a legacy subscription witness intent when confirming purge", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "legacy-subscription:sub_history",
      providerSubscriptionId: "sub_history",
      providerCustomerId: "ct_1",
      status: "completed",
    });
    provider.replies.set("sub_history", snapshot({
      providerSubscriptionId: "sub_history",
      status: "active",
    }));

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(true);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(billing.calls).toEqual([]);
  });

  it("allows purge for a closed intent whose transaction is not found", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "txn_missing",
      providerSubscriptionId: null,
      status: "closed",
    });
    provider.transactionReplies.set("txn_missing", null);

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(true);
    expect(provider.checkoutTransactionReads).toEqual(["txn_missing"]);
  });

  it("still defers purge when a closed intent's transaction is paid", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "txn_paid",
      providerSubscriptionId: null,
      status: "closed",
    });
    provider.transactionReplies.set("txn_paid", {
      status: "paid",
      url: null,
      providerSubscriptionId: null,
    });

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(provider.checkoutTransactionReads).toEqual(["txn_paid"]);
  });

  it("allows a missing row with no checkout intents", async () => {
    const provider = new FakeProvider();
    const { billing, reconciliation } = makeReconciliation(provider);

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(true);
    expect(billing.calls).toEqual([]);
  });

  it("defers a grant row with a live bound replacement subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_grant", subscriptionRow("org_grant", "sub_grant"));
    prisma.subscriptions.get("org_grant")!.provider = "grant";
    seedIntent(prisma, {
      organizationId: "org_grant",
      providerSubscriptionId: "sub_replacement",
    });
    provider.replies.set(
      "sub_replacement",
      snapshot({ providerSubscriptionId: "sub_replacement", status: "active" }),
    );

    expect(await reconciliation.confirmForPurge("org_grant")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers a canceled row with a pending checkout", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: null });
    provider.transactionReplies.set("txn_1", {
      status: "draft",
      url: "https://pay.example.com/checkout?_ptxn=txn_1",
      providerSubscriptionId: null,
    });

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers a missing row when a provider call fails", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, { organizationId: "org_missing", providerSubscriptionId: "sub_fail" });
    provider.replies.set("sub_fail", new Error("provider unavailable"));

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers when an unmatched live customer subscription matches an intent transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.customerReplies.set("ct_1", [
      customerState({ providerSubscriptionId: "sub_new", status: "active" }),
    ]);
    provider.transactionIdsBySubscription.set("sub_new", ["txn_1"]);

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("ignores an unmatched live customer subscription bound to another organization", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    });
    seedIntent(prisma, {
      id: "intent_other",
      organizationId: "org_other",
      providerTransactionId: "txn_other",
      providerSubscriptionId: null,
      providerCustomerId: "ct_1",
      status: "open",
    });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.customerReplies.set("ct_1", [
      customerState({ providerSubscriptionId: "sub_new", status: "active" }),
    ]);
    provider.transactionIdsBySubscription.set("sub_new", ["txn_other"]);

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(true);
    expect(billing.calls).toEqual([]);
  });

  it("defers an unattributable live customer subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.customerReplies.set("ct_1", [
      customerState({ providerSubscriptionId: "sub_mystery", status: "active" }),
    ]);
    provider.transactionIdsBySubscription.set("sub_mystery", ["txn_mystery"]);

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers an undecodable live customer subscription attributed to the org", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "txn_1",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });
    provider.customerReplies.set("ct_1", [
      customerState({ providerSubscriptionId: "sub_undecodable", status: "future_status" }),
    ]);
    provider.transactionIdsBySubscription.set("sub_undecodable", ["txn_1"]);

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("scans the stored subscription row's provider customer id", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_row"));
    prisma.subscriptions.get("org_1")!.providerCustomerId = "ct_legacy";
    seedIntent(prisma, {
      organizationId: "org_1",
      providerSubscriptionId: "sub_row",
      providerCustomerId: null,
    });
    provider.replies.set("sub_row", snapshot({ providerSubscriptionId: "sub_row", status: "canceled" }));
    provider.customerReplies.set("ct_legacy", [
      customerState({ providerSubscriptionId: "sub_new", status: "active" }),
    ]);
    provider.transactionIdsBySubscription.set("sub_new", ["txn_1"]);

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers when no provider is configured but checkout intents exist", async () => {
    const { prisma, billing, reconciliation } = makeReconciliation(null);
    seedIntent(prisma, { organizationId: "org_missing" });

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("ignores a legacy subscription witness intent when no provider is configured", async () => {
    const { prisma, billing, reconciliation } = makeReconciliation(null);
    const baseline = await purgeStateFingerprint(prisma.asService(), "org_missing");
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "legacy-subscription:sub_history",
      providerSubscriptionId: "sub_history",
      providerCustomerId: "ct_1",
      status: "completed",
    });

    expect(await reconciliation.confirmForPurgeWithFingerprint("org_missing"))
      .toEqual({ ok: true, fingerprint: baseline });
    expect(billing.calls).toEqual([]);
  });

  it("fails closed before checking checkout transactions when the deadline has passed", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: null });

    expect(
      await reconciliation.confirmForPurgeWithFingerprint("org_1", Date.now() - 1),
    ).toEqual({ ok: false });
    expect(provider.checkoutTransactionReads).toEqual([]);
  });

});

describe("BillingReconciliation.confirmForPurgeWithFingerprint", () => {
  it("returns the baseline fingerprint when subscription and intent state are unchanged", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    // The stored revision is the cancellation itself, long enough ago for the grace period to be over.
    prisma.subscriptions.get("org_1")!.providerUpdatedAt = new Date("2025-10-15T00:00:00Z");
    prisma.subscriptions.get("org_1")!.verifiedPaidThrough = new Date("2025-11-01T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1", status: "canceled", extraSeats: 2, currentPeriodEnd: new Date("2025-11-01T00:00:00Z"), occurredAt: new Date("2025-10-15T00:00:00Z") }));
    const baseline = await purgeStateFingerprint(prisma.asService(), "org_1");

    const confirmation = await reconciliation.confirmForPurgeWithFingerprint("org_1");
    expect(confirmation).toEqual({ ok: true, fingerprint: baseline });
    expect(await purgeStateFingerprint(prisma.asService(), "org_1")).toBe(confirmation.fingerprint);
  });

  it("does not persist verified paid history when the stored subscription changes during lookup", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    const row = prisma.subscriptions.get("org_1")!;
    row.status = "canceled";
    row.providerUpdatedAt = new Date("2025-10-15T00:00:00Z");
    row.verifiedPaidThrough = null;
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        organizationId: "org_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2025-11-01T00:00:00Z"));
    const getSubscription = provider.getSubscription.bind(provider);
    provider.getSubscription = async (providerSubscriptionId: string) => {
      prisma.subscriptions.set("org_1", {
        ...prisma.subscriptions.get("org_1")!,
        providerSubscriptionId: "sub_changed",
        providerUpdatedAt: new Date("2026-01-02T00:00:00Z"),
      });
      return getSubscription(providerSubscriptionId);
    };

    expect(
      await reconciliation.confirmForPurgeWithFingerprint("org_1"),
    ).toEqual({ ok: false });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_changed",
      providerUpdatedAt: new Date("2026-01-02T00:00:00Z"),
      verifiedPaidThrough: null,
    });
  });

  it("defers a canceled snapshot with a null period end and a stale stored end", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    const row = prisma.subscriptions.get("org_1")!;
    row.status = "canceled";
    row.currentPeriodEnd = new Date("2025-12-01T00:00:00Z");
    row.providerUpdatedAt = new Date("2026-01-01T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: null,
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      }),
    );

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
  });

  it("defers a canceled snapshot before its grace period ends", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2026-01-10T00:00:00Z"),
        occurredAt: new Date("2026-01-05T00:00:00Z"),
      }),
    );

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
  });

  it("confirms a canceled snapshot after its grace period ends", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    // The stored revision is the cancellation itself, long enough ago for the grace period to be over.
    prisma.subscriptions.get("org_1")!.providerUpdatedAt = new Date("2025-10-15T00:00:00Z");
    prisma.subscriptions.get("org_1")!.verifiedPaidThrough = new Date("2025-11-01T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(true);
  });

  it("confirms a canceled snapshot with a null period end when the provider verifies the paid period", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    const row = prisma.subscriptions.get("org_1")!;
    row.status = "canceled";
    row.currentPeriodEnd = new Date("2025-11-01T00:00:00Z");
    row.providerUpdatedAt = new Date("2025-10-15T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: null,
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2025-11-01T00:00:00Z"));

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
    expect(row.verifiedPaidThrough).toEqual(new Date("2025-11-01T00:00:00Z"));
    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(true);
  });

  it("defers a canceled snapshot with a later stored deletion date", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    const row = prisma.subscriptions.get("org_1")!;
    row.status = "canceled";
    row.deletesAt = new Date("2026-02-01T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
  });

  it("defers a canceled subscription when the verified paid period ends after the cached end", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-01-20T00:00:00Z"));

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
  });

  it("keeps a later stored paid-through date when the purge lookup returns an earlier date", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    const row = prisma.subscriptions.get("org_1")!;
    row.status = "canceled";
    row.providerUpdatedAt = new Date("2026-01-01T00:00:00Z");
    row.verifiedPaidThrough = new Date("2026-02-01T00:00:00Z");
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2025-11-01T00:00:00Z"));

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toEqual(
      new Date("2026-02-01T00:00:00Z"),
    );
  });

  it("defers a canceled subscription when paid period history cannot be verified", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        status: "canceled",
        currentPeriodEnd: new Date("2025-11-01T00:00:00Z"),
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", null);

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
  });

  it("confirms a superseded canceled subscription with an expired verified paid period", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_new"));
    prisma.subscriptions.get("org_1")!.status = "canceled";
    // The stored revision is the cancellation itself, long enough ago for the grace period to be over.
    prisma.subscriptions.get("org_1")!.providerUpdatedAt = new Date("2025-10-15T00:00:00Z");
    prisma.subscriptions.get("org_1")!.verifiedPaidThrough = new Date("2025-11-01T00:00:00Z");
    seedIntent(prisma, {
      organizationId: "org_1",
      providerSubscriptionId: "sub_old",
    });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        currentPeriodEnd: null,
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.replies.set(
      "sub_new",
      snapshot({
        providerSubscriptionId: "sub_new",
        organizationId: "org_1",
        status: "canceled",
        currentPeriodEnd: null,
        occurredAt: new Date("2025-10-15T00:00:00Z"),
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_old", new Date("2025-11-01T00:00:00Z"));
    provider.lastPaidPeriodEndReplies.set("sub_new", new Date("2025-11-01T00:00:00Z"));
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(true);
  });

  it("defers a canceled intent-bound subscription before its grace period ends", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    });
    provider.replies.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        currentPeriodEnd: new Date("2026-01-10T00:00:00Z"),
        occurredAt: new Date("2026-01-05T00:00:00Z"),
      }),
    );
    provider.transactionReplies.set("txn_1", {
      status: "canceled",
      url: null,
      providerSubscriptionId: null,
    });

    expect(await reconciliation.confirmForPurge("org_missing")).toBe(false);
  });

  it("defers a paused legacy row when the provider subscription is active", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "paused";
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1", organizationId: "org_1", status: "active" }));

    expect(await reconciliation.confirmForPurgeWithFingerprint("org_1")).toEqual({ ok: false });
    expect(billing.calls).toEqual([]);
  });

  it("defers a paused subscription past its deletion date", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "paused";
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        organizationId: "org_1",
        status: "paused",
        pausedAt: new Date("2025-12-01T00:00:00Z"),
      }),
    );

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
    expect(provider.subscriptionReads).toEqual(["sub_1"]);
  });

  it("blocks purge confirmation when intent listing reports a paused tracked subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "paused";
    seedIntent(prisma, {
      organizationId: "org_1",
      providerSubscriptionId: "sub_1",
      providerCustomerId: "ct_1",
    });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        organizationId: "org_1",
        status: "paused",
        pausedAt: new Date("2025-12-01T00:00:00Z"),
      }),
    );
    provider.customerReplies.set("ct_1", [
      customerState({ providerSubscriptionId: "sub_1", status: "paused" }),
    ]);

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
    expect(provider.subscriptionReads).toEqual([]);
    expect(billing.calls).toEqual([]);
  });

  it("defers a paused tracked subscription past grace when the customer list has another live subscription", async () => {
    const provider = new FakeProvider();
    const { prisma, billing, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    prisma.subscriptions.get("org_1")!.status = "paused";
    seedIntent(prisma, {
      organizationId: "org_1",
      providerSubscriptionId: "sub_1",
      providerCustomerId: "ct_1",
    });
    provider.replies.set(
      "sub_1",
      snapshot({
        providerSubscriptionId: "sub_1",
        organizationId: "org_1",
        status: "paused",
        pausedAt: new Date("2025-12-01T00:00:00Z"),
      }),
    );
    provider.customerReplies.set("ct_1", [
      customerState({ providerSubscriptionId: "sub_1", status: "paused" }),
      customerState({ providerSubscriptionId: "sub_new", status: "active" }),
    ]);

    expect((await reconciliation.confirmForPurgeWithFingerprint("org_1")).ok).toBe(false);
    expect(billing.calls).toEqual([]);
  });

  it("defers when an intent is created during provider checks", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.subscriptions.set("org_1", subscriptionRow("org_1", "sub_1"));
    seedIntent(prisma, { organizationId: "org_1", providerSubscriptionId: "sub_1" });
    provider.replies.set("sub_1", snapshot({ providerSubscriptionId: "sub_1", status: "active", extraSeats: 2 }));
    const getSubscription = provider.getSubscription.bind(provider);
    provider.getSubscription = async (providerSubscriptionId: string) => {
      seedIntent(prisma, { id: "intent_during", organizationId: "org_1", providerSubscriptionId: "sub_1" });
      return getSubscription(providerSubscriptionId);
    };

    expect(await reconciliation.confirmForPurgeWithFingerprint("org_1")).toEqual({ ok: false });
  });

  it("includes creating attempts in the purge fingerprint", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    const before = await purgeStateFingerprint(prisma.asService(), "org_missing");
    seedIntent(prisma, {
      organizationId: "org_missing",
      providerTransactionId: "creating_attempt",
      status: "creating",
    });

    const after = await purgeStateFingerprint(prisma.asService(), "org_missing");
    expect(after).not.toBe(before);
    expect(await reconciliation.confirmForPurgeWithFingerprint("org_missing")).toEqual({ ok: false });
  });

  it("fails the recheck when an intent is created after confirmation", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);

    const confirmation = await reconciliation.confirmForPurgeWithFingerprint("org_missing");
    expect(confirmation.ok).toBe(true);
    expect(confirmation.fingerprint).toBeDefined();
    seedIntent(prisma, { id: "intent_after", organizationId: "org_missing" });

    expect(await purgeStateFingerprint(prisma.asService(), "org_missing")).not.toBe(confirmation.fingerprint);
  });
});

describe("BillingReconciliation.checkUnprocessed", () => {
  it("alerts with the count of unprocessed events older than one hour", async () => {
    const { prisma, sent, reconciliation } = makeReconciliation(null);
    const old = new Date("2026-01-15T23:00:00Z");
    const boundary = new Date("2026-01-16T01:00:00Z");
    const recent = new Date("2026-01-16T01:30:00Z");
    prisma.events.push(
      { provider: "paddle", providerEventId: "evt_old", receivedAt: old, processedAt: null },
      { provider: "paddle", providerEventId: "evt_done", receivedAt: old, processedAt: new Date("2026-01-16T00:00:00Z") },
      { provider: "paddle", providerEventId: "evt_boundary", receivedAt: boundary, processedAt: null },
      { provider: "paddle", providerEventId: "evt_recent", receivedAt: recent, processedAt: null },
    );

    const count = await reconciliation.checkUnprocessed();

    expect(count).toBe(1);
    expect(sent).toEqual([
      { condition: "billing.unprocessed_events", subjectId: "job", details: { count: 1 } },
    ]);
  });

  it("returns zero and sends no alert when there are no stale unprocessed events", async () => {
    const { prisma, sent, reconciliation } = makeReconciliation(null);
    prisma.events.push({
      provider: "paddle",
      providerEventId: "evt_recent",
      receivedAt: new Date("2026-01-16T01:30:00Z"),
      processedAt: null,
    });

    expect(await reconciliation.checkUnprocessed()).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe("BillingReconciliation abandoned checkouts", () => {
  const now = new FixedClock().current.getTime();
  const hoursAgo = (hours: number) => new Date(now - hours * 60 * 60 * 1000);

  function abandoned(status: string, createdAt = hoursAgo(25), afterCancel = "canceled") {
    const provider = new FakeProvider();
    const canceled: string[] = [];
    provider.transactionReplies.set("txn_1", { status, url: null, providerSubscriptionId: null });
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, { status: afterCancel, url: null, providerSubscriptionId: null });
      },
    });
    const harness = makeReconciliation(provider);
    const intent = seedIntent(harness.prisma, { status: "open", createdAt });
    return { ...harness, provider, canceled, intent };
  }

  it.each(["draft", "ready"])("cancels and closes a %s checkout older than a day", async (status) => {
    const { reconciliation, canceled, prisma, provider } = abandoned(status);
    await reconciliation.reconcileAll();
    expect(canceled).toEqual(["txn_1"]);
    expect(provider.checkoutTransactionReads).toEqual(["txn_1", "txn_1"]);
    expect(prisma.intents.get("intent_1")?.status).toBe("closed");
  });

  it("leaves a checkout younger than a day", async () => {
    const { reconciliation, canceled, prisma } = abandoned("ready", hoursAgo(23));
    await reconciliation.reconcileAll();
    expect(canceled).toEqual([]);
    expect(prisma.intents.get("intent_1")?.status).toBe("open");
  });

  it.each(["paid", "billed", "completed", "past_due"])("never cancels or closes a %s checkout", async (status) => {
    const { reconciliation, canceled, prisma } = abandoned(status);
    await reconciliation.reconcileAll();
    expect(canceled).toEqual([]);
    expect(prisma.intents.get("intent_1")?.status).toBe("open");
  });

  it.each(["ready", "paid"])("keeps the intent open when the transaction reads %s after the cancel", async (after) => {
    const { reconciliation, canceled, prisma } = abandoned("ready", hoursAgo(25), after);
    const result = await reconciliation.reconcileAll();
    expect(canceled).toEqual(["txn_1"]);
    expect(prisma.intents.get("intent_1")?.status).toBe("open");
    expect(result.failed).toBe(after === "ready" ? 1 : 0);
  });

  it("stops at the run deadline after the cancel without closing", async () => {
    const { reconciliation, prisma, provider } = abandoned("ready");
    const deadline = Date.now() + 60_000;
    Object.assign(provider, {
      async cancelCheckoutTransaction(_id: string, options?: { deadline?: number }) {
        expect(options).toEqual({ deadline });
        vi.spyOn(Date, "now").mockReturnValue(deadline + 1);
      },
    });
    const result = await reconciliation.reconcileAll({ deadline });
    expect(result.truncated).toBe(true);
    expect(provider.checkoutTransactionReads).toEqual(["txn_1"]);
    expect(prisma.intents.get("intent_1")?.status).toBe("open");
    vi.restoreAllMocks();
  });

  it("expires an old unpaid intent before subscription reconciliation exhausts the deadline", async () => {
    const { reconciliation, prisma, provider, canceled } = abandoned("ready");
    prisma.subscriptions.set("org_1", subscriptionRow("org_1"));
    const deadline = Date.now() + 60_000;
    const getSubscription = provider.getSubscription.bind(provider);
    provider.getSubscription = async (providerSubscriptionId: string) => {
      vi.spyOn(Date, "now").mockReturnValue(deadline + 1);
      return getSubscription(providerSubscriptionId);
    };

    const result = await reconciliation.reconcileAll({ deadline });

    expect(canceled).toEqual(["txn_1"]);
    expect(prisma.intents.get("intent_1")?.status).toBe("closed");
    expect(provider.subscriptionReads).toEqual(["sub_1"]);
    expect(result).toEqual({ checked: 1, repaired: 1, failed: 0, truncated: true });
    vi.restoreAllMocks();
  });

  it("adopts a provider transaction when a creating attempt lost its create response", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_lost",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_lost",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_lost|creating_lost", {
      providerTransactionId: "txn_lost",
      status: "completed",
      providerCustomerId: "ctm_lost",
      providerSubscriptionId: "sub_lost",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });

    const result = await reconciliation.reconcileAll();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe("completed");
    expect(intent?.providerTransactionId).toBe("txn_lost");
    expect(intent?.providerCustomerId).toBe("ctm_lost");
    expect(intent?.providerSubscriptionId).toBe("sub_lost");
    expect(provider.attemptTransactionLookups).toEqual([
      { providerCustomerId: "ctm_lost", attemptId: "creating_lost", options: undefined },
    ]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(result.repaired).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("closes a stale attempt the adapter definitively refused to send without calling Paddle", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_refused",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_refused",
      transactionDispatched: true,
      transactionSendRefused: true,
      createdAt: hoursAgo(25),
    });

    const result = await reconciliation.reconcileAll();

    expect(prisma.intents.get("intent_1")?.status).toBe("closed");
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
    expect(provider.attemptTransactionLookups).toEqual([]);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(result.repaired).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("cancels and closes a recovered owned draft that fails the seat check", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    prisma.seatUsage = { members: 2, pending: 0 };
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_standard",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_standard",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_standard|creating_standard", {
      providerTransactionId: "txn_standard",
      status: "ready",
      providerCustomerId: "ctm_standard",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_standard", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, { status: "canceled", url: null, providerSubscriptionId: null });
      },
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual(["txn_standard"]);
    expect(provider.checkoutTransactionReads).toEqual(["txn_standard", "txn_standard"]);
    expect(intent?.status).toBe("closed");
    expect(intent?.providerTransactionId).toBe("txn_standard");
    expect(intent?.providerCustomerId).toBe("ctm_standard");
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
  });

  it("keeps a rejected draft recoverable when cancellation is unconfirmed, then closes it later", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.seatUsage = { members: 2, pending: 0 };
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_standard",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_standard",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_standard|creating_standard", {
      providerTransactionId: "txn_standard",
      status: "ready",
      providerCustomerId: "ctm_standard",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    provider.transactionDetailsReplies.set("txn_standard", {
      status: "ready",
      providerCustomerId: "ctm_standard",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_standard", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    const canceled: string[] = [];
    let failCancel = true;
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        if (failCancel) {
          throw new Error("cancel unavailable");
        }
        provider.transactionReplies.set(id, { status: "canceled", url: null, providerSubscriptionId: null });
      },
    });

    const first = await reconciliation.expireCheckouts();
    const intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual(["txn_standard"]);
    expect(intent?.status).toBe("creating");
    expect(intent?.providerTransactionId).toBe("txn_standard");
    expect(intent?.updatedAt.getTime()).toBe(now);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(first).toEqual({ checked: 0, repaired: 0, failed: 1, truncated: false });

    failCancel = false;
    const second = await reconciliation.expireCheckouts();
    expect(canceled).toEqual(["txn_standard", "txn_standard"]);
    expect(intent?.status).toBe("closed");
    expect(intent?.providerTransactionId).toBe("txn_standard");
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(second).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
  });

  it("never cancels a recovered paid draft and adopts it as completed", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_paid",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_paid",
      transactionDispatched: true,
      plan: "team",
      interval: "month",
      extraSeats: 0,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_paid|creating_paid", {
      providerTransactionId: "txn_paid",
      status: "paid",
      providerCustomerId: "ctm_paid",
      providerSubscriptionId: "sub_paid",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, { status: "canceled", url: null, providerSubscriptionId: null });
      },
    });

    const result = await reconciliation.reconcileAll();

    const intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual([]);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(intent?.status).toBe("completed");
    expect(intent?.providerTransactionId).toBe("txn_paid");
    expect(result.repaired).toBe(1);
  });

  it("does not cancel a rejected draft that became paid before cancellation", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.seatUsage = { members: 2, pending: 0 };
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_race",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_race",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_race|creating_race", {
      providerTransactionId: "txn_race",
      status: "ready",
      providerCustomerId: "ctm_race",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_race", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_race",
      providerCustomerId: "ctm_race",
    });
    provider.transactionDetailsReplies.set("txn_race", {
      status: "paid",
      providerCustomerId: "ctm_race",
      providerSubscriptionId: "sub_race",
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, { status: "canceled", url: null, providerSubscriptionId: null });
      },
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual([]);
    expect(provider.checkoutTransactionReads).toEqual(["txn_race"]);
    expect(provider.transactionDetailsReads).toEqual(["txn_race"]);
    expect(intent?.status).toBe("completed");
    expect(intent?.providerTransactionId).toBe("txn_race");
    expect(intent?.providerSubscriptionId).toBe("sub_race");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
  });

  it("completes a rejected draft whose cancellation race ends in a matching paid transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation, sent } = makeReconciliation(provider);
    prisma.seatUsage = { members: 2, pending: 0 };
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_race",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_race",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_race|creating_race", {
      providerTransactionId: "txn_race",
      status: "ready",
      providerCustomerId: "ctm_race",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_race", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
      providerCustomerId: "ctm_race",
    });
    provider.transactionDetailsReplies.set("txn_race", {
      status: "paid",
      providerCustomerId: "ctm_race",
      providerSubscriptionId: "sub_race",
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, {
          status: "paid",
          url: null,
          providerSubscriptionId: "sub_race",
          providerCustomerId: "ctm_race",
        });
      },
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual(["txn_race"]);
    expect(provider.checkoutTransactionReads).toEqual(["txn_race", "txn_race"]);
    expect(provider.transactionDetailsReads).toEqual(["txn_race"]);
    expect(intent?.status).toBe("completed");
    expect(intent?.providerTransactionId).toBe("txn_race");
    expect(intent?.providerSubscriptionId).toBe("sub_race");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("parks a rejected draft whose cancellation race ends in a mismatched paid transaction for operator review", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation, sent } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_mismatch",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_mismatch",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_mismatch|creating_mismatch", {
      providerTransactionId: "txn_mismatch",
      status: "ready",
      providerCustomerId: "ctm_mismatch",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_mismatch", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
      providerCustomerId: "ctm_mismatch",
    });
    provider.transactionDetailsReplies.set("txn_mismatch", {
      status: "paid",
      providerCustomerId: "ctm_mismatch",
      providerSubscriptionId: "sub_mismatch",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, {
          status: "paid",
          url: null,
          providerSubscriptionId: "sub_mismatch",
          providerCustomerId: "ctm_mismatch",
        });
      },
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual(["txn_mismatch"]);
    expect(provider.checkoutTransactionReads).toEqual(["txn_mismatch", "txn_mismatch"]);
    expect(provider.transactionDetailsReads).toEqual(["txn_mismatch"]);
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.status).not.toBe("completed");
    expect(intent?.providerTransactionId).toBe("txn_mismatch");
    expect(intent?.providerCustomerId).toBe("ctm_mismatch");
    expect(intent?.providerSubscriptionId).toBe("sub_mismatch");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(sent).toEqual([
      {
        condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("parks a recovered paid transaction whose items do not match when first seen during attempt lookup", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_paid_items",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_paid_items",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_paid_items|creating_paid_items", {
      providerTransactionId: "txn_paid_items",
      status: "paid",
      providerCustomerId: "ctm_paid_items",
      providerSubscriptionId: "sub_paid_items",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_paid_items", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_paid_items",
      providerCustomerId: "ctm_paid_items",
    });
    provider.subscriptionLifecycleReplies.set("sub_paid_items", {
      providerSubscriptionId: "sub_paid_items",
      status: "active",
      occurredAt: new Date("2026-01-15T00:00:00Z"),
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.providerTransactionId).toBe("txn_paid_items");
    expect(intent?.providerCustomerId).toBe("ctm_paid_items");
    expect(intent?.providerSubscriptionId).toBe("sub_paid_items");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(sent).toEqual([
      {
        condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(provider.transactionDetailsReads).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(provider.subscriptionLifecycleReads).toEqual(["sub_paid_items"]);
  });

  it("parks a recovered paid transaction when attempt lookup rejects another customer", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_foreign",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_bound",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set(
      "ctm_bound|creating_foreign",
      Object.assign(new Error("transaction_customer_mismatch"), {
        code: "transaction_customer_mismatch",
        attemptTransaction: {
          providerTransactionId: "txn_foreign",
          providerCustomerId: "ctm_foreign",
          status: "paid",
          providerSubscriptionId: "sub_foreign",
        },
      }),
    );
    provider.transactionReplies.set("txn_foreign", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_foreign",
      providerCustomerId: "ctm_foreign",
    });
    provider.subscriptionLifecycleReplies.set("sub_foreign", {
      providerSubscriptionId: "sub_foreign",
      status: "active",
      occurredAt: new Date("2026-01-15T00:00:00Z"),
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.providerTransactionId).toBe("txn_foreign");
    expect(intent?.providerCustomerId).toBe("ctm_bound");
    expect(intent?.providerSubscriptionId).toBe("sub_foreign");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(sent).toContainEqual({
      condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
      subjectId: "intent_1",
      details: { organizationId: "org_1" },
    });
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(provider.subscriptionLifecycleReads).toEqual(["sub_foreign"]);
  });

  it("parks a recovered paid transaction when the customer binding does not match", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_binding",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_binding",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_binding|creating_binding", {
      providerTransactionId: "txn_binding",
      status: "paid",
      providerCustomerId: "ctm_binding",
      providerSubscriptionId: "sub_binding",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_binding", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_binding",
      providerCustomerId: "ctm_binding",
    });
    provider.subscriptionLifecycleReplies.set("sub_binding", {
      providerSubscriptionId: "sub_binding",
      status: "active",
      occurredAt: new Date("2026-01-15T00:00:00Z"),
    });
    Object.assign(provider, {
      async ensureCustomerBound(input: {
        providerCustomerId: string;
        organizationId: string;
      }) {
        return {
          status: "ambiguous",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: null,
        };
      },
    });

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.providerTransactionId).toBe("txn_binding");
    expect(intent?.providerCustomerId).toBe("ctm_binding");
    expect(intent?.providerSubscriptionId).toBe("sub_binding");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(sent).toContainEqual({
      condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
      subjectId: "intent_1",
      details: { organizationId: "org_1" },
    });
    expect(provider.transactionDetailsReads).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
  });

  it("parks a recovered draft whose post-cancellation reread timed out and the next run sees a mismatched payment", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.seatUsage = { members: 2, pending: 0 };
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_timeout",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_timeout",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_timeout|creating_timeout", {
      providerTransactionId: "txn_timeout",
      status: "ready",
      providerCustomerId: "ctm_timeout",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_timeout", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
      providerCustomerId: "ctm_timeout",
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, new Error("post-cancel read timed out"));
      },
    });

    const first = await reconciliation.expireCheckouts();
    let intent = prisma.intents.get("intent_1");
    expect(canceled).toEqual(["txn_timeout"]);
    expect(intent?.status).toBe("creating");
    expect(intent?.providerTransactionId).toBe("txn_timeout");
    expect(intent?.providerCustomerId).toBe("ctm_timeout");
    expect(first).toEqual({ checked: 0, repaired: 0, failed: 1, truncated: false });
    expect(provider.checkoutTransactionReads).toEqual(["txn_timeout", "txn_timeout"]);

    provider.transactionReplies.set("txn_timeout", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_timeout",
      providerCustomerId: "ctm_timeout",
    });
    provider.transactionDetailsReplies.set("txn_timeout", {
      status: "paid",
      providerCustomerId: "ctm_timeout",
      providerSubscriptionId: "sub_timeout",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.subscriptionLifecycleReplies.set("sub_timeout", {
      providerSubscriptionId: "sub_timeout",
      status: "active",
      occurredAt: new Date("2026-01-15T00:00:00Z"),
    });

    const second = await reconciliation.expireCheckouts();
    intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.providerTransactionId).toBe("txn_timeout");
    expect(intent?.providerCustomerId).toBe("ctm_timeout");
    expect(intent?.providerSubscriptionId).toBe("sub_timeout");
    expect(second).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
    expect(provider.transactionDetailsReads).toEqual(["txn_timeout"]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
  });

  function seedPaidAttempt(provider: FakeProvider, prisma: FakePrisma, providerSubscriptionId: string | null) {
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_wait",
      providerCustomerId: "ct_1",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ct_1|creating_wait", {
      providerTransactionId: "txn_wait",
      status: "paid",
      providerCustomerId: "ct_1",
      providerSubscriptionId,
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
  }

  it("leaves a paid attempt retryable while the customer binding cannot be checked, then settles it", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedPaidAttempt(provider, prisma, "sub_wait");
    let available = false;
    Object.assign(provider, {
      async ensureCustomerBound() {
        if (!available) throw new Error("provider unavailable");
        return { status: "bound", providerCustomerId: "ct_1", taggedOrganizationId: "org_1" };
      },
    });

    await reconciliation.expireCheckouts();
    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(sent.map((alert) => alert.condition)).not.toContain(CHECKOUT_INTENT_MISMATCH_CONDITION);

    available = true;
    await reconciliation.expireCheckouts();
    expect(prisma.intents.get("intent_1")?.status).toBe("completed");
  });

  it("retries parking with the subscription link after a database error", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedPaidAttempt(provider, prisma, "sub_wait");
    const update = prisma.billingCheckoutIntent.updateMany;
    let failures = 1;
    Object.assign(prisma.billingCheckoutIntent, {
      async updateMany(input: Parameters<typeof update>[0]) {
        if (input.data.status === CHECKOUT_INTENT_OPERATOR_STATE && failures-- > 0) {
          throw new Error("database unavailable");
        }
        return update(input);
      },
    });
    Object.assign(provider, {
      async ensureCustomerBound() {
        return { status: "ambiguous", providerCustomerId: "ct_1", taggedOrganizationId: null };
      },
    });

    await reconciliation.expireCheckouts();
    expect(prisma.intents.get("intent_1")?.status).toBe("creating");

    await reconciliation.expireCheckouts();
    expect(prisma.intents.get("intent_1")).toMatchObject({
      status: CHECKOUT_INTENT_OPERATOR_STATE,
      providerSubscriptionId: "sub_wait",
    });
  });

  it("keeps a paid attempt without a subscription id retryable and settles it once linked", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliationWithService(provider);
    prisma.organizations.add("org_1");
    seedPaidAttempt(provider, prisma, null);

    await reconciliation.expireCheckouts();
    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(sent.map((alert) => alert.condition)).not.toContain(CHECKOUT_INTENT_MISMATCH_CONDITION);

    seedPaidAttempt(provider, prisma, "sub_wait");
    await reconciliation.expireCheckouts();
    expect(prisma.intents.get("intent_1")?.status).toBe("completed");

    provider.transactionIdsBySubscription.set("sub_wait", ["txn_wait"]);
    provider.transactionDetailsReplies.set("txn_wait", transactionDetails({ providerSubscriptionId: "sub_wait" }));
    provider.listReplies.push(snapshot({ providerSubscriptionId: "sub_wait" }));
    provider.replies.set("sub_wait", snapshot({ providerSubscriptionId: "sub_wait" }));
    await reconciliation.reconcileAll();
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_wait");
  });

  it("does not park a canceled draft race whose payment has no subscription id yet", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    prisma.seatUsage = { members: 99, pending: 0 };
    seedPaidAttempt(provider, prisma, null);
    provider.attemptTransactionReplies.set("ct_1|creating_wait", {
      providerTransactionId: "txn_wait",
      status: "ready",
      providerCustomerId: "ct_1",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_wait", {
      status: "paid",
      url: null,
      providerSubscriptionId: null,
      providerCustomerId: "ct_1",
    });
    provider.transactionDetailsReplies.set(
      "txn_wait",
      transactionDetails({ status: "paid", providerSubscriptionId: null }),
    );
    Object.assign(provider, { async cancelCheckoutTransaction() {} });

    await reconciliation.expireCheckouts();

    expect(provider.transactionDetailsReads).toEqual(["txn_wait"]);
    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
  });

  it.each([CHECKOUT_INTENT_OPERATOR_STATE, "refused", "completed"])(
    "defers purge for a %s intent whose transaction is missing and has no subscription link",
    async (status) => {
      const provider = new FakeProvider();
      const { prisma, reconciliation } = makeReconciliation(provider);
      seedIntent(prisma, { status });
      provider.customerReplies.set("ct_1", []);

      expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    },
  );

  it.each([CHECKOUT_INTENT_OPERATOR_STATE, "refused"])(
    "releases a %s missing transaction only once its linked cancellation passes the purge gates",
    async (heldStatus) => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, { status: heldStatus, providerSubscriptionId: "sub_q" });
    provider.customerReplies.set("ct_1", []);
    const lifecycle = (status: string, occurredAt: string) =>
      provider.subscriptionLifecycleReplies.set("sub_q", {
        providerSubscriptionId: "sub_q",
        status,
        occurredAt: new Date(occurredAt),
      });

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    lifecycle("active", "2025-10-15T00:00:00Z");
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    lifecycle("canceled", "2026-01-10T00:00:00Z");
    provider.lastPaidPeriodEndReplies.set("sub_q", new Date("2026-01-10T00:00:00Z"));
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    lifecycle("canceled", "2025-10-15T00:00:00Z");
    provider.lastPaidPeriodEndReplies.set("sub_q", new Date("2025-11-01T00:00:00Z"));
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
  },
  );

  it("does not defer purge for an ordinary unpaid intent whose transaction is missing", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, { status: "open" });
    provider.customerReplies.set("ct_1", []);

    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
  });

  it("releases purge for a parked paid mismatch after its subscription is canceled even when items cannot map to a plan", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: CHECKOUT_INTENT_OPERATOR_STATE,
      providerTransactionId: "txn_unmappable",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_unmappable",
    });
    provider.transactionReplies.set("txn_unmappable", {
      status: "paid",
      url: null,
      providerSubscriptionId: "sub_unmappable",
      providerCustomerId: "ctm_unmappable",
    });
    provider.subscriptionLifecycleReplies.set("sub_unmappable", {
      providerSubscriptionId: "sub_unmappable",
      status: "active",
      occurredAt: new Date("2025-10-15T00:00:00Z"),
    });

    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(provider.subscriptionLifecycleReads).toEqual(["sub_unmappable"]);
    expect(provider.subscriptionReads).toEqual([]);

    provider.subscriptionLifecycleReplies.set("sub_unmappable", {
      providerSubscriptionId: "sub_unmappable",
      status: "canceled",
      occurredAt: new Date("2025-10-15T00:00:00Z"),
    });
    provider.lastPaidPeriodEndReplies.set("sub_unmappable", new Date("2025-11-01T00:00:00Z"));

    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(provider.subscriptionLifecycleReads).toEqual([
      "sub_unmappable",
      "sub_unmappable",
    ]);
    expect(provider.subscriptionReads).toEqual([]);
  });

  it("leaves an attempt unresolved after a lookup failure, backs it off, and blocks purge", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_stale",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_stale",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set(
      "ctm_stale|creating_stale",
      new Error("provider unavailable"),
    );

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(prisma.intents.get("intent_1")?.updatedAt.getTime()).toBe(now);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
      {
        condition: "reconcile.failed",
        subjectId: "job",
        details: { count: 1 },
      },
    ]);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(result.repaired).toBe(0);
    expect(result.failed).toBe(1);
  });

  it("closes a stale undispatched attempt as absent without calling Paddle and allows purge", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_undispatched",
      providerSubscriptionId: null,
      providerCustomerId: null,
      transactionDispatched: false,
      createdAt: hoursAgo(25),
    });

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("intent_1")?.status).toBe("closed");
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
    expect(provider.attemptTransactionLookups).toEqual([]);
    expect(provider.checkoutTransactionReads).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(result.repaired).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("does not close an undispatched attempt after dispatch commits during expiry", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_undispatched_race",
      providerSubscriptionId: null,
      providerCustomerId: null,
      transactionDispatched: false,
      createdAt: hoursAgo(25),
    });
    prisma.transactionHook = () => {
      const intent = prisma.intents.get("intent_1");
      if (intent !== undefined) {
        intent.transactionDispatched = true;
      }
    };

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe("creating");
    expect(intent?.transactionDispatched).toBe(true);
    expect(provider.attemptTransactionLookups).toEqual([]);
    expect(result.repaired).toBe(0);
    expect(result.failed).toBe(0);
  });

  it("closes a stale undispatched attempt with a resolved customer as absent", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_undispatched_customer",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_undispatched",
      transactionDispatched: false,
      createdAt: hoursAgo(25),
    });

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("intent_1")?.status).toBe("closed");
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
    ]);
    expect(provider.attemptTransactionLookups).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(result.repaired).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("keeps a dispatched attempt with an unknown customer unresolved and blocks purge", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_dispatched_unknown",
      providerSubscriptionId: null,
      providerCustomerId: null,
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(prisma.intents.get("intent_1")?.transactionDispatched).toBe(true);
    expect(prisma.intents.get("intent_1")?.updatedAt.getTime()).toBe(now);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
      {
        condition: "reconcile.failed",
        subjectId: "job",
        details: { count: 1 },
      },
    ]);
    expect(provider.attemptTransactionLookups).toEqual([]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(result.repaired).toBe(0);
    expect(result.failed).toBe(1);
  });

  it("does not overwrite a late finalization while retiring an undispatched attempt", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_undispatched_late",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_late",
      transactionDispatched: false,
      createdAt: hoursAgo(25),
    });
    provider.transactionReplies.set("txn_finalized", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    prisma.transactionHook = () => {
      const intent = prisma.intents.get("intent_1");
      if (intent !== undefined) {
        intent.status = "open";
        intent.providerTransactionId = "txn_finalized";
        intent.providerCustomerId = "ctm_late";
      }
    };

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe("open");
    expect(intent?.providerTransactionId).toBe("txn_finalized");
    expect(provider.attemptTransactionLookups).toEqual([]);
    expect(result.failed).toBe(0);
    expect(result.repaired).toBe(0);
  });

  it("does not overwrite a late finalization while reconciling an expired attempt", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_lost",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_lost",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_lost|creating_lost", {
      providerTransactionId: "txn_adopted",
      status: "ready",
      providerCustomerId: "ctm_lost",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_finalized", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    const lookup = provider.findCustomerTransactionByAttemptId.bind(provider);
    provider.findCustomerTransactionByAttemptId = async (
      providerCustomerId: string,
      attemptId: string,
    ) => {
      const intent = prisma.intents.get("intent_1");
      if (intent !== undefined) {
        intent.status = "open";
        intent.providerTransactionId = "txn_finalized";
        intent.providerCustomerId = "ctm_lost";
      }
      return lookup(providerCustomerId, attemptId);
    };

    const result = await reconciliation.expireCheckouts();

    const intent = prisma.intents.get("intent_1");
    expect(intent?.status).toBe("open");
    expect(intent?.providerTransactionId).toBe("txn_finalized");
    expect(result.failed).toBe(0);
    expect(result.repaired).toBe(0);
  });

  it("keeps an aged dispatched attempt reserved before and after its send deadline when the transaction lookup is empty", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation, clock, sent } = makeReconciliation(provider);
    const sendDeadlineAt = new Date(clock.current.getTime() + CHECKOUT_SEND_DEADLINE_MS);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_aged_worker",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_aged",
      transactionDispatched: true,
      sendDeadlineAt,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_aged|creating_aged_worker", null);

    const beforeDeadline = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(prisma.intents.get("intent_1")?.transactionDispatched).toBe(true);
    expect(prisma.intents.get("intent_1")?.transactionSendRefused).toBe(false);
    expect(prisma.intents.get("intent_1")?.sendDeadlineAt).toEqual(sendDeadlineAt);
    expect(provider.attemptTransactionLookups).toEqual([
      { providerCustomerId: "ctm_aged", attemptId: "creating_aged_worker", options: undefined },
    ]);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(beforeDeadline.failed).toBe(1);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_1",
        details: { organizationId: "org_1" },
      },
      {
        condition: "reconcile.failed",
        subjectId: "job",
        details: { count: 1 },
      },
    ]);

    clock.current = new Date(sendDeadlineAt.getTime() + 60_000);
    const afterDeadline = await reconciliation.expireCheckouts();

    expect(provider.attemptTransactionLookups).toEqual([
      { providerCustomerId: "ctm_aged", attemptId: "creating_aged_worker", options: undefined },
      { providerCustomerId: "ctm_aged", attemptId: "creating_aged_worker", options: undefined },
    ]);
    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(prisma.intents.get("intent_1")?.transactionDispatched).toBe(true);
    expect(prisma.intents.get("intent_1")?.transactionSendRefused).toBe(false);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(afterDeadline.repaired).toBe(0);
    expect(afterDeadline.failed).toBe(1);
  });

  it("keeps a late possibly sent attempt reserved after an empty list, then recovers it when a later list finds the transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation, clock } = makeReconciliation(provider);
    const sendDeadlineAt = new Date(clock.current.getTime() - 1_000);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_late_race",
      providerSubscriptionId: null,
      providerCustomerId: "ctm_late_race",
      transactionDispatched: true,
      sendDeadlineAt,
      createdAt: hoursAgo(25),
    });
    provider.attemptTransactionReplies.set("ctm_late_race|creating_late_race", null);

    const empty = await reconciliation.expireCheckouts();

    expect(provider.attemptTransactionLookups).toEqual([
      {
        providerCustomerId: "ctm_late_race",
        attemptId: "creating_late_race",
        options: undefined,
      },
    ]);
    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(prisma.intents.get("intent_1")?.transactionDispatched).toBe(true);
    expect(prisma.intents.get("intent_1")?.transactionSendRefused).toBe(false);
    expect(await reconciliation.confirmForPurge("org_1")).toBe(false);
    expect(empty.repaired).toBe(0);
    expect(empty.failed).toBe(1);

    provider.attemptTransactionReplies.set("ctm_late_race|creating_late_race", {
      providerTransactionId: "txn_late_race",
      status: "ready",
      providerCustomerId: "ctm_late_race",
      providerSubscriptionId: null,
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    provider.transactionReplies.set("txn_late_race", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        provider.transactionReplies.set(id, {
          status: "canceled",
          url: null,
          providerSubscriptionId: null,
        });
      },
    });

    const recovered = await reconciliation.expireCheckouts();

    expect(provider.attemptTransactionLookups).toHaveLength(2);
    expect(prisma.intents.get("intent_1")?.status).toBe("closed");
    expect(prisma.intents.get("intent_1")?.providerTransactionId).toBe("txn_late_race");
    expect(prisma.intents.get("intent_1")?.providerCustomerId).toBe("ctm_late_race");
    expect(await reconciliation.confirmForPurge("org_1")).toBe(true);
    expect(recovered.repaired).toBe(2);
    expect(recovered.failed).toBe(0);
  });

  it("keeps a recent creating attempt unresolved", async () => {
    const provider = new FakeProvider();
    const { prisma, sent, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      status: "creating",
      providerTransactionId: "creating_recent",
      providerSubscriptionId: null,
      providerCustomerId: null,
      createdAt: hoursAgo(23),
    });

    await reconciliation.reconcileAll();

    expect(prisma.intents.get("intent_1")?.status).toBe("creating");
    expect(sent).toEqual([]);
    expect(provider.checkoutTransactionReads).toEqual([]);
  });

  it("queries stale creating intents least recently examined first in a bounded batch", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    const findMany = vi.spyOn(prisma.billingCheckoutIntent, "findMany");
    const cutoff = new Date(new FixedClock().current.getTime() - CHECKOUT_EXPIRY_MS);

    await reconciliation.expireCheckouts();

    expect(findMany).toHaveBeenCalledWith({
      where: {
        provider: "paddle",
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
        createdAt: true,
      },
      orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
      take: 50,
    });
    vi.restoreAllMocks();
  });

  it("queries stale open intents least recently examined first in a bounded batch", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    const findMany = vi.spyOn(prisma.billingCheckoutIntent, "findMany");
    const cutoff = new Date(new FixedClock().current.getTime() - CHECKOUT_EXPIRY_MS);

    await reconciliation.reconcileAll();

    expect(findMany).toHaveBeenCalledWith({
      where: {
        provider: "paddle",
        status: "open",
        createdAt: { lte: cutoff },
      },
      select: { id: true, providerTransactionId: true, createdAt: true },
      orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
      take: 50,
    });
    vi.restoreAllMocks();
  });

  it("advances updatedAt for unresolved open intents and closes an absent transaction", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    const old = new Date("2026-01-01T00:00:00Z");
    seedIntent(prisma, {
      id: "missing",
      providerTransactionId: "txn_missing",
      status: "open",
      createdAt: hoursAgo(25),
      updatedAt: old,
    });
    provider.transactionReplies.set("txn_missing", null);
    seedIntent(prisma, {
      id: "paid",
      providerTransactionId: "txn_paid",
      status: "open",
      createdAt: hoursAgo(25),
      updatedAt: old,
    });
    provider.transactionReplies.set("txn_paid", { status: "paid", url: null, providerSubscriptionId: null });
    seedIntent(prisma, {
      id: "provider_error",
      providerTransactionId: "txn_error",
      status: "open",
      createdAt: hoursAgo(25),
      updatedAt: old,
    });
    provider.transactionReplies.set("txn_error", new Error("provider unavailable"));
    seedIntent(prisma, {
      id: "not_cancelable",
      providerTransactionId: "txn_not_cancelable",
      status: "open",
      createdAt: hoursAgo(25),
      updatedAt: old,
    });
    provider.transactionReplies.set("txn_not_cancelable", { status: "ready", url: null, providerSubscriptionId: null });

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("missing")?.status).toBe("closed");
    for (const id of ["paid", "provider_error", "not_cancelable"]) {
      expect(prisma.intents.get(id)?.status).toBe("open");
      expect(prisma.intents.get(id)?.updatedAt.getTime()).toBe(now);
    }
    expect(result.repaired).toBe(1);
    expect(result.failed).toBe(1);
  });

  it("reserves expiry budget so a slow creating scan still runs open-intent expiry", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      id: "creating_slow",
      providerTransactionId: "creating_slow",
      providerCustomerId: "ctm_slow",
      providerSubscriptionId: null,
      status: "creating",
      transactionDispatched: true,
      createdAt: hoursAgo(25),
    });
    seedIntent(prisma, {
      id: "open_expired",
      providerTransactionId: "txn_open",
      providerSubscriptionId: null,
      status: "open",
      createdAt: hoursAgo(25),
    });
    provider.transactionReplies.set("txn_open", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    const canceled: string[] = [];
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        provider.transactionReplies.set(id, { status: "canceled", url: null, providerSubscriptionId: null });
      },
    });
    const start = 1_000_000;
    const deadline = start + 10_000;
    let currentTime = start;
    vi.spyOn(Date, "now").mockImplementation(() => currentTime);
    const lookup = provider.findCustomerTransactionByAttemptId.bind(provider);
    provider.findCustomerTransactionByAttemptId = async (
      providerCustomerId: string,
      attemptId: string,
      options?: { deadline?: number },
    ) => {
      currentTime = start + Math.floor((deadline - start) / 2) + 1;
      return lookup(providerCustomerId, attemptId, options);
    };

    const result = await reconciliation.expireCheckouts({ deadline });

    expect(canceled).toEqual(["txn_open"]);
    expect(provider.attemptTransactionLookups).toEqual([
      {
        providerCustomerId: "ctm_slow",
        attemptId: "creating_slow",
        options: { deadline: start + Math.floor((deadline - start) / 2) },
      },
    ]);
    expect(provider.checkoutTransactionReads).toEqual(["txn_open", "txn_open"]);
    expect(prisma.intents.get("creating_slow")?.status).toBe("creating");
    expect(prisma.intents.get("open_expired")?.status).toBe("closed");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 1, truncated: true });
    vi.restoreAllMocks();
  });

  it("closes an open intent when the provider reports its transaction as not found", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      id: "missing_open",
      providerTransactionId: "txn_missing",
      providerSubscriptionId: null,
      status: "open",
      createdAt: hoursAgo(25),
    });
    provider.transactionReplies.set("txn_missing", null);

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("missing_open")?.status).toBe("closed");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
  });

  it("closes an open intent whose transaction is absent after cancel", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    seedIntent(prisma, {
      id: "cancel_absent",
      providerTransactionId: "txn_absent",
      providerSubscriptionId: null,
      status: "open",
      createdAt: hoursAgo(25),
    });
    provider.transactionReplies.set("txn_absent", {
      status: "ready",
      url: null,
      providerSubscriptionId: null,
    });
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        provider.transactionReplies.set(id, null);
      },
    });

    const result = await reconciliation.expireCheckouts();

    expect(prisma.intents.get("cancel_absent")?.status).toBe("closed");
    expect(result).toEqual({ checked: 0, repaired: 1, failed: 0, truncated: false });
  });

  it("rotates unresolved intents so newer abandoned checkouts expire on a later run", async () => {
    const provider = new FakeProvider();
    const { prisma, reconciliation } = makeReconciliation(provider);
    const old = new Date("2026-01-01T00:00:00Z");
    for (let index = 0; index < 51; index += 1) {
      const id = "missing_" + index;
      const transactionId = "txn_" + id;
      seedIntent(prisma, {
        id,
        providerTransactionId: transactionId,
        status: "open",
        createdAt: hoursAgo(30 + index),
        updatedAt: old,
      });
      provider.transactionReplies.set(transactionId, new Error("provider unavailable"));
    }
    seedIntent(prisma, {
      id: "newer_abandoned",
      providerTransactionId: "txn_newer",
      status: "open",
      createdAt: hoursAgo(25),
      updatedAt: old,
    });
    provider.transactionReplies.set("txn_newer", { status: "ready", url: null, providerSubscriptionId: null });
    Object.assign(provider, {
      async cancelCheckoutTransaction(id: string) {
        provider.transactionReplies.set(id, { status: "canceled", url: null, providerSubscriptionId: null });
      },
    });

    const first = await reconciliation.expireCheckouts();
    expect(first.repaired).toBe(0);
    expect(prisma.intents.get("missing_50")?.updatedAt.getTime()).toBe(now);
    expect(prisma.intents.get("missing_0")?.updatedAt.getTime()).toBe(old.getTime());
    expect(prisma.intents.get("newer_abandoned")?.updatedAt.getTime()).toBe(old.getTime());
    expect(prisma.intents.get("newer_abandoned")?.status).toBe("open");

    const second = await reconciliation.expireCheckouts();
    expect(second.repaired).toBe(1);
    expect(prisma.intents.get("newer_abandoned")?.status).toBe("closed");
  });
});
