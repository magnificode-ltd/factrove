// Unit tests for BillingService with an in-memory fake PrismaService. The fake
// implements only the calls the service makes; $transaction runs the callback
// against the same fake, and a unique violation throws an error with code P2002.

import "reflect-metadata";
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { ActorService, ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import { BillingController } from "../src/billing/billing.controller.js";
import {
  CHECKOUT_INTENT_MISMATCH_CONDITION,
  CHECKOUT_INTENT_OPERATOR_STATE,
  CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
  CHECKOUT_INTENT_REFUSED_STATE,
  CHECKOUT_SEND_DEADLINE_MS,
  bindSnapshotIntent,
  completeSnapshotIntent,
} from "../src/billing/checkout-intents.js";
import { BillingWebhookController } from "../src/billing/webhook.js";
import type { BillingAlerts } from "../src/billing/alerts.js";
import type { Clock } from "../src/billing/clock.js";
import { BillingService } from "../src/billing/billing.service.js";
import type {
  CheckoutTransaction,
  CustomerTransaction,
  PaidHistoryScanCursor,
  PaidHistoryScanStepResult,
  SubscriptionLifecycle,
  SubscriptionSnapshot,
  TransactionDetails,
  WebhookResult,
} from "../src/billing/provider/billing-provider.js";
import type { BillingProvider, CustomerBindingResult } from "../src/billing/provider/billing-provider.js";
import { addDays, resolveState } from "../src/billing/plan-entitlements.js";

type SubscriptionRow = {
  organizationId: string;
  plan: string;
  interval: string;
  status: SubscriptionSnapshot["status"];
  extraSeats: number;
  pendingOperationId?: string | null;
  pendingDispatchDeadlineAt?: Date | null;
  pendingDispatchMayHaveSent?: boolean;
  pendingSettledAt?: Date | null;
  pendingSeatLimit?: number | null;
  pendingSeatLimitAt?: Date | null;
  pendingPlan?: string | null;
  pendingInterval?: string | null;
  pendingExtraSeats?: number | null;
  currentPeriodEnd: Date | null;
  verifiedPaidThrough?: Date | null;
  cancelAtPeriodEnd: boolean;
  provider: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  providerUpdatedAt: Date;
  pausedAt: Date | null;
  deletesAt: Date | null;
};

type VerifiedHistoryRow = {
  id: string;
  organizationId: string;
  provider: string;
  providerTransactionId: string;
  providerCustomerId: string;
  providerSubscriptionId: string | null;
  createdAt: Date;
};

type EventRow = {
  id: string;
  provider: string;
  providerEventId: string;
  type: string;
  payload: unknown;
  receivedAt: Date;
  processedAt: Date | null;
  lockedUntil: Date | null;
  attempts: number;
  verificationState: unknown;
  nextAttemptAt: Date | null;
  failedAt: Date | null;
};

type DateFilter = Date | null | { lt?: Date; lte?: Date; equals?: Date; not?: null };

type EventWhere = {
  id?: string;
  provider?: string;
  providerEventId?: string;
  provider_providerEventId?: { provider: string; providerEventId: string };
  processedAt?: DateFilter;
  failedAt?: DateFilter;
  lockedUntil?: DateFilter;
  nextAttemptAt?: DateFilter;
  attempts?: number;
  AND?: EventWhere[];
  OR?: EventWhere[];
};

type EventMutation = Omit<Partial<EventRow>, "attempts"> & {
  attempts?: number | { increment: number };
};

function dateFilterMatches(
  value: Date | null,
  filter: DateFilter,
): boolean {
  if (filter === null) return value === null;
  if (filter instanceof Date) return value !== null && value.getTime() === filter.getTime();
  if (filter.equals !== undefined) {
    return value !== null && value.getTime() === filter.equals.getTime();
  }
  if (filter.lt !== undefined && (value === null || value.getTime() >= filter.lt.getTime())) {
    return false;
  }
  if (filter.lte !== undefined && (value === null || value.getTime() > filter.lte.getTime())) {
    return false;
  }
  if (filter.not === null) return value !== null;
  return value !== null;
}

function matchesEventWhere(row: EventRow, where: EventWhere): boolean {
  if (where.AND !== undefined && !where.AND.every((part) => matchesEventWhere(row, part))) {
    return false;
  }
  if (where.OR !== undefined && !where.OR.some((part) => matchesEventWhere(row, part))) {
    return false;
  }
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.provider !== undefined && row.provider !== where.provider) return false;
  if (where.providerEventId !== undefined && row.providerEventId !== where.providerEventId) return false;
  if (where.attempts !== undefined && row.attempts !== where.attempts) return false;
  if (where.provider_providerEventId !== undefined) {
    if (
      row.provider !== where.provider_providerEventId.provider ||
      row.providerEventId !== where.provider_providerEventId.providerEventId
    ) {
      return false;
    }
  }
  if ("processedAt" in where && !dateFilterMatches(row.processedAt, where.processedAt ?? null)) {
    return false;
  }
  if ("failedAt" in where && !dateFilterMatches(row.failedAt, where.failedAt ?? null)) {
    return false;
  }
  if ("lockedUntil" in where && !dateFilterMatches(row.lockedUntil, where.lockedUntil ?? null)) {
    return false;
  }
  if ("nextAttemptAt" in where && !dateFilterMatches(row.nextAttemptAt, where.nextAttemptAt ?? null)) {
    return false;
  }
  return true;
}

function matchesSubscriptionWhere(
  row: Record<string, unknown>,
  where: Record<string, unknown>,
): boolean {
  for (const [key, value] of Object.entries(where)) {
    let actual = row[key];
    if (key === "pendingDispatchMayHaveSent" && actual === undefined) {
      actual = false;
    }
    if (value == null) {
      if (actual != null) return false;
    } else if (value instanceof Date) {
      if (!(actual instanceof Date) || actual.getTime() !== value.getTime()) return false;
    } else if (actual !== value) {
      return false;
    }
  }
  return true;
}

function applyEventMutation(row: EventRow, data: EventMutation): void {
  const { attempts: attemptsUpdate, verificationState, ...rest } = data;
  if (attemptsUpdate !== undefined) {
    if (typeof attemptsUpdate === "number") {
      row.attempts = attemptsUpdate;
    } else {
      row.attempts += attemptsUpdate.increment;
    }
  }
  Object.assign(row, rest);
  if ("verificationState" in data) {
    row.verificationState =
      verificationState === Prisma.DbNull ||
      verificationState === Prisma.JsonNull ||
      verificationState === Prisma.AnyNull
        ? null
        : verificationState;
  }
}

type CreateEventData = {
  id?: string;
  provider: string;
  providerEventId: string;
  type: string;
  payload: unknown;
  processedAt?: Date | null;
  lockedUntil?: Date | null;
  attempts?: number;
  verificationState?: unknown;
  nextAttemptAt?: Date | null;
  failedAt?: Date | null;
};

class FixedClock implements Clock {
  current = new Date("2026-01-16T00:00:00Z");
  now(): Date {
    return this.current;
  }
}

function clockNow(): Date {
  return new FixedClock().now();
}

class FakePrisma {
  readonly subscriptions = new Map<string, SubscriptionRow>();
  readonly events = new Map<string, EventRow>();
  readonly intents = new Map<string, IntentRow>();
  readonly verifiedHistory = new Map<string, VerifiedHistoryRow>();
  readonly organizations = new Set<string>();
  readonly rawSql: string[] = [];
  findManyCalls = 0;
  queryRawReply: Array<{ id: string }> = [{ id: "x" }];
  now = new Date("2026-01-16T00:00:00Z");
  findManyHook?: () => void;
  transactionHook?: () => void;

  private eventKey(provider: string, providerEventId: string): string {
    return provider + "|" + providerEventId;
  }

  readonly billingEvent = {
    create: async ({ data }: { data: CreateEventData }) => {
      const key = this.eventKey(data.provider, data.providerEventId);
      if (this.events.has(key)) {
        const error = new Error("Unique constraint failed");
        (error as { code?: unknown }).code = "P2002";
        throw error;
      }
      const row: EventRow = {
        id: data.id ?? `event_${this.events.size + 1}`,
        provider: data.provider,
        providerEventId: data.providerEventId,
        type: data.type,
        payload: data.payload,
        receivedAt: this.now,
        processedAt: data.processedAt ?? null,
        lockedUntil: data.lockedUntil ?? null,
        attempts: data.attempts ?? 0,
        verificationState: data.verificationState ?? null,
        nextAttemptAt: data.nextAttemptAt ?? null,
        failedAt: data.failedAt ?? null,
      };
      this.events.set(key, row);
      return row;
    },
    findMany: async ({
      where,
      orderBy,
      take,
    }: {
      where?: EventWhere;
      orderBy?: { receivedAt?: "asc" | "desc" };
      take?: number;
    }) => {
      this.findManyCalls += 1;
      let rows = [...this.events.values()].filter(
        (row) => where === undefined || matchesEventWhere(row, where),
      );
      if (orderBy?.receivedAt === "asc") {
        rows = rows.sort((left, right) => left.receivedAt.getTime() - right.receivedAt.getTime());
      } else if (orderBy?.receivedAt === "desc") {
        rows = rows.sort((left, right) => right.receivedAt.getTime() - left.receivedAt.getTime());
      }
      this.findManyHook?.();
      return take === undefined ? rows : rows.slice(0, take);
    },
    findUnique: async ({
      where,
      select,
    }: {
      where: { id?: string; provider_providerEventId?: { provider: string; providerEventId: string } };
      select?: { attempts?: boolean; verificationState?: boolean };
    }) => {
      let row: EventRow | undefined;
      if (where.id !== undefined) {
        row = [...this.events.values()].find((candidate) => candidate.id === where.id);
      } else if (where.provider_providerEventId !== undefined) {
        row = this.events.get(
          this.eventKey(
            where.provider_providerEventId.provider,
            where.provider_providerEventId.providerEventId,
          ),
        );
      }
      if (!row) return null;
      if (select?.attempts || select?.verificationState) {
        const selected: { attempts?: number; verificationState?: unknown } = {};
        if (select.attempts) selected.attempts = row.attempts;
        if (select.verificationState) selected.verificationState = row.verificationState;
        return selected;
      }
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { provider_providerEventId: { provider: string; providerEventId: string } };
      data: EventMutation;
    }) => {
      const key = this.eventKey(where.provider_providerEventId.provider, where.provider_providerEventId.providerEventId);
      const row = this.events.get(key);
      if (!row) throw new Error("not found");
      applyEventMutation(row, data);
      return row;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: EventWhere;
      data: EventMutation;
    }) => {
      let count = 0;
      for (const row of this.events.values()) {
        if (matchesEventWhere(row, where)) {
          applyEventMutation(row, data);
          count += 1;
        }
      }
      return { count };
    },
  };

  readonly organization = {
    findUnique: async ({ where }: { where: { id: string } }) =>
      this.organizations.has(where.id) ? { id: where.id } : null,
  };

  readonly billingCustomerOwnership = {
    findMany: async () => [],
    findUnique: async () => null,
    count: async () => 0,
  };

  readonly billingVerifiedHistory = {
    findMany: async ({
      where,
    }: {
      where?: {
        organizationId?: string | { not: string };
        provider?: string;
        providerCustomerId?: { in: string[] } | string;
        providerSubscriptionId?: string;
      };
    } = {}) =>
      [...this.verifiedHistory.values()].filter((history) => {
        if (where === undefined) return true;
        if (typeof where.organizationId === "string" && history.organizationId !== where.organizationId) {
          return false;
        }
        if (
          typeof where.organizationId === "object" &&
          history.organizationId === where.organizationId.not
        ) {
          return false;
        }
        if (where.provider !== undefined && history.provider !== where.provider) {
          return false;
        }
        if (
          typeof where.providerCustomerId === "string" &&
          history.providerCustomerId !== where.providerCustomerId
        ) {
          return false;
        }
        if (
          typeof where.providerCustomerId === "object" &&
          !where.providerCustomerId.in.includes(history.providerCustomerId)
        ) {
          return false;
        }
        if (
          where.providerSubscriptionId !== undefined &&
          history.providerSubscriptionId !== where.providerSubscriptionId
        ) {
          return false;
        }
        return true;
      }),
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
        return this.verifiedHistory.get(where.id) ?? null;
      }
      for (const history of this.verifiedHistory.values()) {
        if (
          where.provider_providerTransactionId !== undefined &&
          history.provider === where.provider_providerTransactionId.provider &&
          history.providerTransactionId === where.provider_providerTransactionId.providerTransactionId
        ) {
          return history;
        }
        if (
          where.provider_providerSubscriptionId !== undefined &&
          history.provider === where.provider_providerSubscriptionId.provider &&
          history.providerSubscriptionId === where.provider_providerSubscriptionId.providerSubscriptionId
        ) {
          return history;
        }
      }
      return null;
    },
    count: async () => 0,
    create: async ({
      data,
    }: {
      data: Omit<VerifiedHistoryRow, "id" | "createdAt"> & { id?: string; createdAt?: Date };
    }) => {
      const history: VerifiedHistoryRow = {
        id: data.id ?? `history_${this.verifiedHistory.size + 1}`,
        createdAt: data.createdAt ?? this.now,
        ...data,
      };
      this.verifiedHistory.set(history.id, history);
      return history;
    },
  };

  readonly billingCheckoutIntent = {
    create: async ({ data }: { data: Omit<IntentRow, "id"> & { id?: string } }) => {
      const id = data.id ?? `intent_${this.intents.size + 1}`;
      const row = { ...data, id } as IntentRow;
      this.intents.set(id, row);
      return row;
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
  };

  readonly subscription = {
    findUnique: async ({
      where,
    }: {
      where: {
        organizationId?: string;
        provider_providerSubscriptionId?: { provider: string; providerSubscriptionId: string };
      };
    }) => {
      if (where.organizationId !== undefined) {
        return this.subscriptions.get(where.organizationId) ?? null;
      }
      if (where.provider_providerSubscriptionId !== undefined) {
        for (const subscription of this.subscriptions.values()) {
          if (
            subscription.provider === where.provider_providerSubscriptionId.provider &&
            subscription.providerSubscriptionId === where.provider_providerSubscriptionId.providerSubscriptionId
          ) {
            return subscription;
          }
        }
      }
      return null;
    },
    findFirst: async ({
      where,
    }: {
      where: { provider?: string; providerSubscriptionId?: string | null };
    }) => {
      for (const subscription of this.subscriptions.values()) {
        if (
          subscription.provider === where.provider &&
          subscription.providerSubscriptionId === where.providerSubscriptionId
        ) {
          return subscription;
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
    }) => {
      const existing = this.subscriptions.get(where.organizationId);
      if (existing) {
        Object.assign(existing, update);
        return existing;
      }
      this.subscriptions.set(where.organizationId, { ...create });
      return create;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: Partial<SubscriptionRow> & { organizationId: string };
      data: Partial<SubscriptionRow>;
    }) => {
      let count = 0;
      for (const existing of this.subscriptions.values()) {
        if (
          matchesSubscriptionWhere(
            existing as unknown as Record<string, unknown>,
            where as unknown as Record<string, unknown>,
          )
        ) {
          Object.assign(existing, data);
          count += 1;
        }
      }
      return { count };
    },
  };

  // lockOrganization() calls this; the fake does not need real locking.
  async $executeRaw(strings: TemplateStringsArray): Promise<number> {
    this.rawSql.push(strings.join(""));
    return 0;
  }

  async $queryRaw<T>(strings: TemplateStringsArray): Promise<T> {
    this.rawSql.push(strings.join(""));
    return this.queryRawReply as unknown as T;
  }

  async $transaction<T>(callback: (tx: FakePrisma) => Promise<T>): Promise<T> {
    this.transactionHook?.();
    return callback(this);
  }

  asService(): PrismaService {
    return this as unknown as PrismaService;
  }
}

type SentAlert = { condition: string; subjectId: string; details: Record<string, unknown> };

class FakeProvider {
  readonly name = "paddle";
  readonly transactionIdsBySubscription = new Map<string, string[]>();
  readonly transactionIdListCalls: string[] = [];
  readonly subscriptionSnapshots = new Map<string, SubscriptionSnapshot>();
  readonly subscriptionFetchErrors = new Set<string>();
  readonly transactionDetails = new Map<string, TransactionDetails | Error | null>();
  readonly lastPaidPeriodEndReplies = new Map<string, Date | Error | null>();
  readonly lastPaidPeriodEndCalls: Array<{ providerSubscriptionId: string; options?: { deadline?: number } }> = [];
  expectedItemsReply: { priceId: string; quantity: number }[] | null | undefined;
  readonly storedEventResults = new Map<string, WebhookResult>();
  readonly parseStoredEventCalls: string[] = [];
  parseStoredEventHook?: (eventId: string) => Promise<void>;
  getLastPaidPeriodEndHook?: (
    providerSubscriptionId: string,
    options?: { deadline?: number },
  ) => Promise<void>;

  async verifyWebhookEnvelope(rawBody: Uint8Array): Promise<{ eventId: string; type: string }> {
    const event = JSON.parse(new TextDecoder().decode(rawBody)) as {
      event_id?: unknown;
      event_type?: unknown;
    };
    if (typeof event.event_id !== "string" || typeof event.event_type !== "string") {
      throw new Error("invalid envelope");
    }
    return { eventId: event.event_id, type: event.event_type };
  }

  async parseStoredEvent(payload: unknown): Promise<WebhookResult> {
    const event = payload as { event_id?: unknown; event_type?: unknown } | null;
    if (
      event === null ||
      typeof event !== "object" ||
      typeof event.event_id !== "string" ||
      typeof event.event_type !== "string"
    ) {
      throw new Error("invalid stored event");
    }
    const eventId = event.event_id;
    const type = event.event_type;
    this.parseStoredEventCalls.push(eventId);
    if (this.parseStoredEventHook !== undefined) {
      await this.parseStoredEventHook(eventId);
    }
    const configured = this.storedEventResults.get(eventId);
    if (configured !== undefined) {
      return configured;
    }
    const result = subscriptionResult(snapshot(), type);
    return { kind: "subscription", eventId, type, snapshot: result.snapshot };
  }

  async getSubscription(providerSubscriptionId: string): Promise<SubscriptionSnapshot | null> {
    if (this.subscriptionFetchErrors.has(providerSubscriptionId)) {
      throw new Error("provider unavailable");
    }
    return this.subscriptionSnapshots.get(providerSubscriptionId) ?? null;
  }

  async listSubscriptionTransactionIds(providerSubscriptionId: string): Promise<string[]> {
    this.transactionIdListCalls.push(providerSubscriptionId);
    const ids = this.transactionIdsBySubscription.get(providerSubscriptionId);
    if (ids === undefined) {
      throw new Error("provider unavailable");
    }
    return ids;
  }

  async getLastPaidPeriodEnd(
    providerSubscriptionId: string,
    options?: { deadline?: number },
  ): Promise<Date | null> {
    this.lastPaidPeriodEndCalls.push({ providerSubscriptionId, options });
    if (this.getLastPaidPeriodEndHook !== undefined) {
      await this.getLastPaidPeriodEndHook(providerSubscriptionId, options);
    }
    const reply = this.lastPaidPeriodEndReplies.get(providerSubscriptionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  async getCheckoutTransaction(): Promise<null> {
    return null;
  }

  async getTransactionDetails(providerTransactionId: string): Promise<TransactionDetails | null> {
    const reply = this.transactionDetails.get(providerTransactionId);
    if (reply instanceof Error) {
      throw reply;
    }
    return reply ?? null;
  }

  async expectedCheckoutItems(
    plan: string,
    interval: string,
    extraSeats: number,
  ): Promise<{ priceId: string; quantity: number }[] | null> {
    if (this.expectedItemsReply !== undefined) {
      return this.expectedItemsReply;
    }
    const items = [{ priceId: `pri_01hv${plan}_${interval}_base`, quantity: 1 }];
    if (plan === "team" && extraSeats > 0) {
      items.push({ priceId: `pri_01hv${plan}_${interval}_seat`, quantity: extraSeats });
    }
    return items;
  }
}

function makeService() {
  const prisma = new FakePrisma();
  const clock = new FixedClock();
  const sent: SentAlert[] = [];
  const provider = new FakeProvider();
  const alerts = {
    async send(condition: string, subjectId: string, details: Record<string, unknown> = {}) {
      sent.push({ condition, subjectId, details });
      return true;
    },
  } as unknown as BillingAlerts;
  const service = new BillingService(
    prisma.asService(),
    clock,
    alerts,
    provider as unknown as BillingProvider,
  );
  return { prisma, clock, sent, service, provider };
}

const EMPTY_PAID_HISTORY_SCAN_CURSOR: PaidHistoryScanCursor = {
  nextAfter: null,
  listComplete: false,
  pendingTransactionIds: [],
  latestEndIso: null,
  pagesFetched: 0,
};

function installScanLastPaidPeriodEnd(
  provider: FakeProvider,
  reply: (cursor: PaidHistoryScanCursor | null) => PaidHistoryScanStepResult,
): Array<{
  providerSubscriptionId: string;
  cursor: PaidHistoryScanCursor | null;
}> {
  const calls: Array<{
    providerSubscriptionId: string;
    cursor: PaidHistoryScanCursor | null;
  }> = [];
  (provider as unknown as Partial<BillingProvider>).scanLastPaidPeriodEnd = async (
    providerSubscriptionId,
    cursor,
  ) => {
    calls.push({ providerSubscriptionId, cursor });
    return reply(cursor);
  };
  return calls;
}

function snapshot(over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    providerSubscriptionId: "sub_1",
    providerCustomerId: "ct_1",
    organizationId: "org_1",
    plan: "team",
    interval: "month",
    status: "active",
    currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
    cancelAtPeriodEnd: false,
    extraSeats: 0,
    pausedAt: null,
    occurredAt: new Date("2026-01-15T00:00:00Z"),
    ...over,
  };
}

function subscriptionResult(s: SubscriptionSnapshot, type = "subscription.updated"): WebhookResult {
  return { kind: "subscription", eventId: "evt_1", type, snapshot: s };
}

function storedWebhookPayload(eventId: string, type = "subscription.updated"): unknown {
  return { event_id: eventId, event_type: type, occurred_at: "2026-01-15T00:00:00Z", data: {} };
}

function webhookRequest(eventId: string, type = "subscription.updated") {
  const rawBody = new TextEncoder().encode(JSON.stringify(storedWebhookPayload(eventId, type)));
  return { body: rawBody, headers: { "paddle-signature": "test" } };
}

async function waitFor(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 1));
  }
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
    organizationId: "org_1",
    provider: "paddle",
    providerTransactionId: "txn_1",
    providerCustomerId: "ct_1",
    providerSubscriptionId: null,
    plan: "team",
    interval: "month",
    extraSeats: 0,
    expectedItems: null,
    status: "open",
    ...over,
  };
  prisma.intents.set(intent.id, intent);
  return intent;
}

describe("BillingService quarantined checkout intents", () => {
  function queued(service: BillingService, provider: FakeProvider, over: Partial<SubscriptionSnapshot>) {
    provider.storedEventResults.set("evt_q", subscriptionResult(snapshot(over)));
    return service.enqueueEvent("paddle", { eventId: "evt_q", type: "subscription.updated", payload: storedWebhookPayload("evt_q") });
  }

  it("keeps the event and grants nothing when an intent is quarantined after attribution", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const intent = seedIntent(prisma);
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.transactionDetails.set("txn_1", transactionDetails());
    await queued(service, provider, { organizationId: null });
    prisma.transactionHook = () => {
      intent.status = CHECKOUT_INTENT_OPERATOR_STATE;
    };

    await expect(service.processStoredEvent("paddle", "evt_q")).rejects.toThrow();

    expect(prisma.subscriptions.get("org_1")).toBeUndefined();
    expect(intent).toMatchObject({ status: CHECKOUT_INTENT_OPERATOR_STATE, providerSubscriptionId: null });
    expect([...prisma.events.values()][0].processedAt).toBeNull();
  });

  it("keeps the event while recovery has not finished the attempt holding its transaction", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma, { status: "creating" });
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    await queued(service, provider, { organizationId: null });

    await expect(service.processStoredEvent("paddle", "evt_q")).rejects.toThrow();

    expect([...prisma.events.values()][0].processedAt).toBeNull();
    expect(prisma.subscriptions.get("org_1")).toBeUndefined();
  });

  it("never completes a quarantined intent", async () => {
    const { prisma } = makeService();
    const intent = seedIntent(prisma, { status: CHECKOUT_INTENT_OPERATOR_STATE, providerSubscriptionId: "sub_1" });

    await expect(
      completeSnapshotIntent(prisma.asService(), "paddle", "org_1", "sub_1"),
    ).resolves.toBe(false);
    expect(intent.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
  });

  it("never binds or completes a legacy ownership_verified intent", async () => {
    const { prisma } = makeService();
    prisma.organizations.add("org_1");
    const intent = seedIntent(prisma, { status: "ownership_verified", providerSubscriptionId: "sub_1" });

    await expect(
      bindSnapshotIntent(prisma.asService(), { intentId: intent.id, providerSubscriptionId: "sub_1" }),
    ).resolves.toBe(false);
    await expect(
      completeSnapshotIntent(prisma.asService(), "paddle", "org_1", "sub_1"),
    ).resolves.toBe(false);
    expect(intent.status).toBe("ownership_verified");
  });

  it.each([null, "org_1"])(
    "keeps updating a stored subscription named by a quarantined intent (organization id %s)",
    async (organizationId) => {
      const { prisma, service, provider } = makeService();
      prisma.organizations.add("org_1");
      prisma.subscriptions.set("org_1", {
        ...snapshot(),
        provider: "paddle",
        providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
        pausedAt: null,
        deletesAt: null,
      } as unknown as SubscriptionRow);
      seedIntent(prisma, { status: CHECKOUT_INTENT_OPERATOR_STATE, providerSubscriptionId: "sub_1" });
      await queued(service, provider, { organizationId, status: "past_due" });

      await expect(service.processStoredEvent("paddle", "evt_q")).resolves.toBe("applied");

      expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
    },
  );
});

describe("BillingService.recordAndApply", () => {
  it("clears the pending seat limit when an applied snapshot reaches it", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
      pendingOperationId: "op_seat_limit",
      pendingSettledAt: new Date("2026-01-16T00:00:00Z"),
      pendingSeatLimit: 12,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 2,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ extraSeats: 2, occurredAt: new Date("2026-01-17T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.extraSeats).toBe(2);
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
  });

  it("clears the pending seat limit for an applied upgrade snapshot", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_upgrade",
      pendingSettledAt: new Date("2026-01-16T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ plan: "team", extraSeats: 5, occurredAt: new Date("2026-01-17T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
  });

  it("does not settle an upgrade marker from a renewal snapshot with identical terms", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      new Date("2026-01-16T00:00:00Z"),
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(pendingSeatLimitAt);
    expect(row?.pendingPlan).toBe("team");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(5);
  });

  it("settles and clears the pending marker when the snapshot matches the stored target", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_match",
      pendingSettledAt: new Date("2026-01-16T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.plan).toBe("team");
    expect(row?.extraSeats).toBe(5);
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
    expect(row?.pendingPlan).toBeNull();
    expect(row?.pendingInterval).toBeNull();
    expect(row?.pendingExtraSeats).toBeNull();
  });

  it("does not settle a same-revision pending marker from a fresh read started before it", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const revision = new Date("2026-01-20T00:00:00Z");
    const pendingSeatLimitAt = new Date("2026-01-21T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: revision,
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: revision,
      }),
      false,
      new Date("2026-01-19T00:00:00Z"),
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.plan).toBe("team");
    expect(row?.extraSeats).toBe(5);
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(pendingSeatLimitAt);
    expect(row?.pendingPlan).toBe("standard");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(0);
  });

  it("settles a same-revision pending marker from a fresh read started after it", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const revision = new Date("2026-01-20T00:00:00Z");
    const pendingSeatLimitAt = new Date("2026-01-21T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: revision,
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: revision,
      }),
      false,
      new Date("2026-01-22T00:00:00Z"),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.plan).toBe("standard");
    expect(row?.extraSeats).toBe(0);
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
    expect(row?.pendingPlan).toBeNull();
    expect(row?.pendingInterval).toBeNull();
    expect(row?.pendingExtraSeats).toBeNull();
  });

  it("does not clear a different pending operation when marker timestamps are equal", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_new",
      pendingSettledAt: markerAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      markerAt,
      undefined,
      { pendingOperationId: "op_old", pendingSeatLimitAt: markerAt },
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBe("op_new");
    expect(row?.pendingSettledAt).toEqual(markerAt);
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(markerAt);
    expect(row?.pendingPlan).toBe("standard");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(0);
  });

  it("keeps an unsettled pending marker when a fresh read after the settle window shows other terms", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-01T00:00:00Z");
    const freshReadAt = new Date("2026-01-02T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", interval: "month", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_old",
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      freshReadAt,
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBe("op_old");
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(markerAt);
    expect(row?.pendingPlan).toBe("team");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(5);
  });

  it("keeps an unsettled marker on a matching read until its dispatch deadline has passed", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchDeadlineAt = new Date("2026-01-16T00:20:00Z");
    const freshReadAt = new Date("2026-01-16T00:16:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", interval: "month", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_dispatch",
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-16T00:17:00Z"),
      }),
      false,
      freshReadAt,
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")?.pendingOperationId).toBe("op_dispatch");

    await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-16T00:17:00Z"),
      }),
      false,
      new Date(dispatchDeadlineAt.getTime() + 10_000),
    );
    expect(prisma.subscriptions.get("org_1")?.pendingOperationId).toBe("op_dispatch");

    await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-16T00:17:00Z"),
      }),
      false,
      new Date(dispatchDeadlineAt.getTime() + 30_000),
    );
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBeNull();
    expect(row?.pendingDispatchDeadlineAt).toBeNull();
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
    expect(row?.pendingPlan).toBeNull();
    expect(row?.pendingInterval).toBeNull();
    expect(row?.pendingExtraSeats).toBeNull();
  });

  it("does not let a delayed matching webhook clear an unsettled pending marker", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchDeadlineAt = new Date("2026-01-16T00:20:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", interval: "month", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_webhook_dispatch",
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_delayed_match", type: "subscription.updated", payload: {} },
      subscriptionResult(
        snapshot({
          plan: "team",
          interval: "month",
          extraSeats: 5,
          occurredAt: new Date("2026-01-17T00:00:00Z"),
        }),
      ),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBe("op_webhook_dispatch");
    expect(row?.pendingDispatchDeadlineAt).toEqual(dispatchDeadlineAt);
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(markerAt);
  });

  it("clears an unsettled pending marker from a fresh read started after its dispatch deadline", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchDeadlineAt = new Date("2026-01-16T00:20:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", interval: "month", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_dispatch",
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-16T00:21:00Z"),
      }),
      false,
      new Date(dispatchDeadlineAt.getTime() + 60_000),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBeNull();
    expect(row?.pendingDispatchDeadlineAt).toBeNull();
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
    expect(row?.pendingPlan).toBeNull();
    expect(row?.pendingInterval).toBeNull();
    expect(row?.pendingExtraSeats).toBeNull();
  });

  it("keeps an unsettled pending marker when a confirming read after dispatch shows other terms", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchDeadlineAt = new Date("2026-01-16T00:20:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", interval: "month", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_dispatch",
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-16T00:21:00Z"),
      }),
      false,
      new Date("2026-01-16T01:00:00Z"),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBe("op_dispatch");
    expect(row?.pendingDispatchDeadlineAt).toEqual(dispatchDeadlineAt);
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(markerAt);
    expect(row?.pendingPlan).toBe("team");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(5);
  });

  it("does not let a stale operation clear a newer unsettled marker after its deadline", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchDeadlineAt = new Date("2026-01-16T00:20:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_new",
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-16T00:21:00Z"),
      }),
      false,
      new Date("2026-01-17T00:00:00Z"),
      undefined,
      { pendingOperationId: "op_old", pendingSeatLimitAt: markerAt },
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBe("op_new");
    expect(row?.pendingDispatchDeadlineAt).toEqual(dispatchDeadlineAt);
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(markerAt);
  });

  it("clears an unsettled marker when a fresh same-revision snapshot confirms the requested terms", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-17T00:00:00Z"),
      pendingOperationId: "op_applied_upgrade",
      pendingDispatchDeadlineAt: new Date("2026-01-16T00:20:00Z"),
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      new Date("2026-01-17T00:05:00Z"),
      undefined,
      { pendingOperationId: "op_applied_upgrade", pendingSeatLimitAt: markerAt },
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      plan: "team",
      extraSeats: 5,
      pendingOperationId: null,
      pendingDispatchDeadlineAt: null,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
  });

  it("does not clear a different unsettled marker when a same-revision snapshot confirms the terms", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-17T00:00:00Z"),
      pendingOperationId: "op_new",
      pendingDispatchDeadlineAt: new Date("2026-01-16T00:20:00Z"),
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      new Date("2026-01-17T00:05:00Z"),
      undefined,
      { pendingOperationId: "op_old", pendingSeatLimitAt: markerAt },
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: "op_new",
      pendingDispatchDeadlineAt: new Date("2026-01-16T00:20:00Z"),
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
  });

  it("keeps an unsettled marker when a same-revision snapshot does not confirm the requested terms", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "team", interval: "month", extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-17T00:00:00Z"),
      pendingOperationId: "op_downgrade",
      pendingDispatchDeadlineAt: new Date("2026-01-16T00:20:00Z"),
      pendingSettledAt: null,
      pendingSeatLimit: 5,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      new Date("2026-02-01T00:00:00Z"),
      undefined,
      { pendingOperationId: "op_downgrade", pendingSeatLimitAt: markerAt },
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: "op_downgrade",
      pendingSettledAt: null,
      pendingSeatLimit: 5,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
  });

  it("keeps settling a settled marker by its existing rules despite a dispatch deadline", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const markerAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", interval: "month", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_settled",
      pendingDispatchDeadlineAt: new Date("2026-01-16T00:20:00Z"),
      pendingSettledAt: markerAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingOperationId).toBeNull();
    expect(row?.pendingDispatchDeadlineAt).toBeNull();
    expect(row?.pendingSettledAt).toBeNull();
    expect(row?.pendingSeatLimit).toBeNull();
  });

  it("clears the pending marker when a newer webhook matches the pending target", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingOperationId: "op_webhook",
      pendingSettledAt: new Date("2026-01-16T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_match", type: "subscription.updated", payload: {} },
      subscriptionResult(
        snapshot({
          plan: "team",
          interval: "month",
          extraSeats: 5,
          occurredAt: new Date("2026-01-17T00:00:00Z"),
        }),
      ),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
    expect(row?.pendingPlan).toBeNull();
    expect(row?.pendingInterval).toBeNull();
    expect(row?.pendingExtraSeats).toBeNull();
  });

  it("keeps the pending marker when a newer webhook does not match the pending target", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_mismatch", type: "subscription.updated", payload: {} },
      subscriptionResult(
        snapshot({
          plan: "team",
          interval: "month",
          extraSeats: 4,
          occurredAt: new Date("2026-01-17T00:00:00Z"),
        }),
      ),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(pendingSeatLimitAt);
    expect(row?.pendingPlan).toBe("team");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(5);
  });

  it("keeps the pending marker when a stale snapshot matches the target but the stored row differs", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      new Date("2026-01-16T00:00:00Z"),
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBe(1);
    expect(row?.pendingSeatLimitAt).toEqual(pendingSeatLimitAt);
    expect(row?.pendingPlan).toBe("team");
    expect(row?.pendingInterval).toBe("month");
    expect(row?.pendingExtraSeats).toBe(5);
  });

  it("settles a stale snapshot when the stored row matches the pending target", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ plan: "standard", extraSeats: 0 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      pendingOperationId: "op_stale",
      pendingSettledAt: new Date("2026-01-16T00:00:00Z"),
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      new Date("2026-01-16T00:00:00Z"),
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
    expect(row?.pendingPlan).toBeNull();
    expect(row?.pendingInterval).toBeNull();
    expect(row?.pendingExtraSeats).toBeNull();
  });

  it("keeps a pending downgrade reservation for a stale snapshot", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      pendingSeatLimit: 12,
      pendingSeatLimitAt,
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ extraSeats: 2, occurredAt: new Date("2026-01-15T00:00:00Z") }),
      true,
      new Date("2026-01-16T00:00:00Z"),
    );
    expect(outcome).toBe("stale");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.pendingSeatLimit).toBe(12);
    expect(row?.pendingSeatLimitAt).toEqual(pendingSeatLimitAt);
  });

  it("clears the pending seat limit when an applied snapshot cancels the subscription", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ extraSeats: 5 }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
      pendingOperationId: "op_cancel",
      pendingSettledAt: new Date("2026-01-16T00:00:00Z"),
      pendingSeatLimit: 12,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
    });
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "canceled", occurredAt: new Date("2026-01-17T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.status).toBe("canceled");
    expect(row?.pendingSeatLimit).toBeNull();
    expect(row?.pendingSeatLimitAt).toBeNull();
  });

  it("verifies and stores the paid-through date when a cancellation webhook is applied", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    provider.lastPaidPeriodEndReplies.set("sub_1", verifiedEnd);
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_cancel", type: "subscription.canceled", payload: {} },
      subscriptionResult(
        snapshot({ status: "canceled", currentPeriodEnd: null }),
        "subscription.canceled",
      ),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "canceled",
      verifiedPaidThrough: verifiedEnd,
    });
  });

  it("passes a bounded deadline when verifying a cancellation webhook", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-15T00:00:00Z"));
    const startedAt = Date.now();
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_cancel_deadline", type: "subscription.canceled", payload: {} },
      subscriptionResult(
        snapshot({ status: "canceled", currentPeriodEnd: null }),
        "subscription.canceled",
      ),
    );
    expect(outcome).toBe("applied");
    expect(provider.lastPaidPeriodEndCalls).toHaveLength(1);
    const deadline = provider.lastPaidPeriodEndCalls[0]?.options?.deadline;
    expect(deadline).toBeGreaterThanOrEqual(startedAt + 3000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 3000);
  });

  it("records verified paid-through for a stale canceled snapshot", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      verifiedPaidThrough: null,
    });
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    provider.lastPaidPeriodEndReplies.set("sub_1", verifiedEnd);
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "canceled", occurredAt: new Date("2026-01-15T00:00:00Z") }),
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      verifiedPaidThrough: verifiedEnd,
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
  });

  it("does not lower a newer stored paid-through date for a stale canceled snapshot", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const storedEnd = new Date("2026-03-01T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      verifiedPaidThrough: storedEnd,
    });
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-01T00:00:00Z"));
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "canceled", occurredAt: new Date("2026-01-15T00:00:00Z") }),
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toEqual(storedEnd);
  });

  it("keeps the later paid-through date when cancellation verification is earlier than stored", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const storedEnd = new Date("2026-03-01T00:00:00Z");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
      verifiedPaidThrough: storedEnd,
    });
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-01T00:00:00Z"));
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "canceled", occurredAt: new Date("2026-01-17T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toEqual(storedEnd);
  });

  it("fails closed when cancellation verification fails and nothing was stored", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.lastPaidPeriodEndReplies.set("sub_1", new Error("provider unavailable"));
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "canceled", occurredAt: new Date("2026-01-17T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toBeNull();
  });

  it("applies a snapshot: creates the subscription row and marks the event processed", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    const s = snapshot();
    const outcome = await service.recordAndApply("paddle", { eventId: "evt_1", type: "subscription.updated", payload: { a: 1 } }, subscriptionResult(s));
    expect(outcome).toBe("applied");
    expect(sent).toHaveLength(0);
    const row = prisma.subscriptions.get("org_1");
    expect(row).toMatchObject({
      organizationId: "org_1",
      plan: "team",
      interval: "month",
      status: "active",
      provider: "paddle",
      providerCustomerId: "ct_1",
      providerSubscriptionId: "sub_1",
      providerUpdatedAt: s.occurredAt,
      deletesAt: null,
    });
    const event = prisma.events.get("paddle|evt_1");
    expect(event?.processedAt).toEqual(new Date("2026-01-16T00:00:00Z"));
  });

  it("changes nothing for a duplicate event id", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await prisma.billingEvent.create({
      data: { provider: "paddle", providerEventId: "evt_1", type: "subscription.updated", payload: {} },
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: { changed: true } },
      subscriptionResult(snapshot()),
    );
    expect(outcome).toBe("duplicate");
    expect(prisma.subscriptions.size).toBe(0);
    const event = prisma.events.get("paddle|evt_1");
    expect(event?.processedAt).toBeNull();
    expect(event?.payload).toEqual({});
  });

  it("does not verify paid history for a duplicate canceled snapshot", async () => {
    const { prisma, service, provider } = makeService();
    await prisma.billingEvent.create({
      data: { provider: "paddle", providerEventId: "evt_cancel_dup", type: "subscription.canceled", payload: {} },
    });
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-15T00:00:00Z"));
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_cancel_dup", type: "subscription.canceled", payload: { changed: true } },
      subscriptionResult(snapshot({ status: "canceled" }), "subscription.canceled"),
    );
    expect(outcome).toBe("duplicate");
    expect(provider.lastPaidPeriodEndCalls).toHaveLength(0);
    expect(prisma.subscriptions.size).toBe(0);
    const event = prisma.events.get("paddle|evt_cancel_dup");
    expect(event?.processedAt).toBeNull();
    expect(event?.payload).toEqual({});
  });

  it("drops a stale event and marks it processed", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot(),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({ occurredAt: new Date("2026-01-15T00:00:00Z") })),
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")?.providerUpdatedAt).toEqual(new Date("2026-01-20T00:00:00Z"));
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
  });

  it("drops an out-of-order older event after a newer one", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await service.applySnapshot("paddle", snapshot({ occurredAt: new Date("2026-01-20T00:00:00Z"), status: "past_due" }));
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_old", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({ occurredAt: new Date("2026-01-10T00:00:00Z"), status: "active" })),
    );
    expect(outcome).toBe("stale");
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
  });

  it("replaces a grant row with the provider row", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: null, providerCustomerId: null }),
      provider: "grant",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot(), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row?.provider).toBe("paddle");
    expect(row?.providerSubscriptionId).toBe("sub_1");
  });

  it("records an ignored non-subscription event as processed without alerting", async () => {
    const { prisma, sent, service } = makeService();
    const result: WebhookResult = { kind: "ignored", eventId: "evt_1", type: "payment_failed" };
    const outcome = await service.recordAndApply("paddle", { eventId: "evt_1", type: "payment_failed", payload: {} }, result);
    expect(outcome).toBe("ignored_invalid");
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("stores an event without an organization unapplied and alerts webhook.unmapped", async () => {
    const { prisma, sent, service } = makeService();
    const result: WebhookResult = { kind: "ignored", eventId: "evt_1", type: "subscription.created", reason: "no_organization" };
    const outcome = await service.recordAndApply("paddle", { eventId: "evt_1", type: "subscription.created", payload: {} }, result);
    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
    expect(sent).toEqual([{ condition: "webhook.unmapped", subjectId: "evt_1", details: {} }]);
  });

  it("stores an event for an unknown organization unapplied and alerts", async () => {
    const { prisma, sent, service } = makeService();
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({ organizationId: "org_missing" })),
    );
    expect(outcome).toBe("unknown_organization");
    const event = prisma.events.get("paddle|evt_1");
    expect(event).toBeDefined();
    expect(event?.processedAt).toBeNull();
    expect(prisma.subscriptions.size).toBe(0);
    expect(sent).toEqual([
      { condition: "webhook.unknown_organization", subjectId: "org_missing", details: { organizationId: "org_missing" } },
    ]);
  });

  it("stores a second active subscription unapplied and alerts", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old" }),
      provider: "paddle",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new" }), "subscription.created"),
    );
    expect(outcome).toBe("second_subscription");
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_old");
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(sent).toEqual([
      { condition: "subscription.second_active", subjectId: "org_1", details: { organizationId: "org_1" } },
    ]);
  });

  it("ignores a canceled snapshot for a different subscription without changing the active row", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old" }),
      provider: "paddle",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.canceled", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "canceled" }), "subscription.canceled"),
    );
    expect(outcome).toBe("second_subscription");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_old",
      status: "active",
    });
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(sent).toEqual([
      { condition: "subscription.second_active", subjectId: "org_1", details: { organizationId: "org_1" } },
    ]);
  });

  it("ignores another subscription when the existing row is not active", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old" }),
      provider: "paddle",
      status: "paused",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.canceled", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "canceled" }), "subscription.canceled"),
    );
    expect(outcome).toBe("ignored_other_subscription");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_old",
      status: "paused",
    });
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("replaces a canceled row with a new active subscription", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    provider.subscriptionSnapshots.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "active" }), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
    });
    expect([...prisma.intents.values()]).toEqual([]);
    expect([...prisma.verifiedHistory.values()]).toContainEqual(expect.objectContaining({
      organizationId: "org_1",
      providerTransactionId: "legacy-subscription:sub_old",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    }));
    expect(sent).toHaveLength(0);
  });

  it("records verified history for a replacement even when a legacy witness intent remains", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma, {
      providerTransactionId: "legacy-subscription:sub_old",
      providerSubscriptionId: "sub_old",
      status: "completed",
    });
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    provider.subscriptionSnapshots.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
    );
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "active" }), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    expect([...prisma.verifiedHistory.values()]).toContainEqual(expect.objectContaining({
      organizationId: "org_1",
      providerTransactionId: "legacy-subscription:sub_old",
      providerSubscriptionId: "sub_old",
      providerCustomerId: "ct_1",
    }));
    expect([...prisma.intents.values()]).toContainEqual(expect.objectContaining({
      providerTransactionId: "legacy-subscription:sub_old",
    }));
  });

  it("replaces a canceled row with a live subscription whose timestamp is older", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
    const liveSnapshot = snapshot({
      providerSubscriptionId: "sub_new",
      status: "active",
      occurredAt: new Date("2026-01-15T00:00:00Z"),
    });
    provider.subscriptionSnapshots.set("sub_new", liveSnapshot);
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(liveSnapshot, "subscription.created"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
    });
    expect(sent).toHaveLength(0);
  });

  it("replaces a canceled row with a new paused subscription", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    provider.subscriptionSnapshots.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", status: "paused" }),
    );
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_new", status: "paused" }), "subscription.created"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "paused",
    });
    expect(sent).toHaveLength(0);
  });

  it("does not revive a superseded subscription when the provider reports it canceled", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.transactionIdsBySubscription.set("sub_old", []);
    seedIntent(prisma, {
      providerTransactionId: "legacy-subscription:sub_old",
      providerSubscriptionId: "sub_old",
      status: "completed",
    });
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_new", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
    provider.subscriptionSnapshots.set(
      "sub_old",
      snapshot({
        providerSubscriptionId: "sub_old",
        status: "canceled",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      }),
    );
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.updated", payload: {} },
      subscriptionResult(
        snapshot({
          providerSubscriptionId: "sub_old",
          organizationId: null,
          status: "active",
          occurredAt: new Date("2026-01-10T00:00:00Z"),
        }),
      ),
    );
    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "canceled",
    });
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toEqual(new Date("2026-01-16T00:00:00Z"));
    expect(sent).toEqual([
      {
        condition: "webhook.unmapped",
        subjectId: "evt_1",
        details: {},
      },
    ]);
  });

  it("accepts a replacement when the provider reports the new subscription live", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.transactionIdsBySubscription.set("sub_new", []);
    seedIntent(prisma, { providerSubscriptionId: "sub_new", status: "open" });
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
    });
    provider.subscriptionSnapshots.set(
      "sub_new",
      snapshot({
        providerSubscriptionId: "sub_new",
        organizationId: null,
        status: "trialing",
        extraSeats: 4,
        cancelAtPeriodEnd: true,
        currentPeriodEnd: new Date("2026-03-01T00:00:00Z"),
        occurredAt: new Date("2026-01-21T00:00:00Z"),
      }),
    );
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(
        snapshot({
          providerSubscriptionId: "sub_new",
          status: "active",
          extraSeats: 2,
          occurredAt: new Date("2026-01-10T00:00:00Z"),
        }),
        "subscription.created",
      ),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "trialing",
      extraSeats: 4,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: new Date("2026-03-01T00:00:00Z"),
      providerUpdatedAt: new Date("2026-01-21T00:00:00Z"),
    });
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toEqual(new Date("2026-01-16T00:00:00Z"));
    expect(sent).toHaveLength(0);

    provider.transactionIdsBySubscription.set("sub_old", []);
    const late = await service.recordAndApply(
      "paddle",
      { eventId: "evt_late", type: "subscription.updated", payload: {} },
      subscriptionResult(snapshot({
        providerSubscriptionId: "sub_old",
        organizationId: null,
        status: "active",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      })),
    );
    expect(late).toBe("ignored_no_organization");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "trialing",
    });
    expect(prisma.events.get("paddle|evt_late")?.processedAt).toEqual(new Date("2026-01-16T00:00:00Z"));
  });

  it("keeps the stored period end when canceling the same subscription with a null period", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_1" }),
      provider: "paddle",
      status: "active",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.canceled", payload: {} },
      subscriptionResult(snapshot({ providerSubscriptionId: "sub_1", status: "canceled", currentPeriodEnd: null }), "subscription.canceled"),
    );
    expect(outcome).toBe("applied");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_1",
      status: "canceled",
      currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
    });
    expect(sent).toHaveLength(0);
  });

  it("keeps the stored pausedAt when a paused update has no paused_at", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    const pausedAt = new Date("2026-01-15T00:00:00Z");
    await service.applySnapshot(
      "paddle",
      snapshot({ status: "paused", pausedAt, occurredAt: pausedAt }),
    );
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({
        status: "paused",
        pausedAt: null,
        occurredAt: new Date("2026-01-20T00:00:00Z"),
      }),
    );
    expect(outcome).toBe("applied");
    const row = prisma.subscriptions.get("org_1");
    expect(row).toMatchObject({
      status: "paused",
      providerUpdatedAt: new Date("2026-01-20T00:00:00Z"),
      pausedAt,
    });
    if (!row) throw new Error("missing subscription row");
    expect(resolveState({ createdAt: new Date("2026-01-01T00:00:00Z") }, row, new Date("2026-02-01T00:00:00Z"))).toEqual({
      kind: "expired",
      endsAt: pausedAt,
      deletesAt: addDays(pausedAt, 30),
    });
  });

  it("stores the later provider paused_at when resume was missed", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await service.applySnapshot(
      "paddle",
      snapshot({ status: "paused", pausedAt: new Date("2026-01-15T00:00:00Z") }),
    );
    const pausedAt = new Date("2026-01-20T00:00:00Z");
    await service.applySnapshot(
      "paddle",
      snapshot({
        status: "paused",
        pausedAt,
        occurredAt: new Date("2026-01-20T00:00:00Z"),
      }),
    );
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "paused",
      pausedAt,
    });
    await service.applySnapshot(
      "paddle",
      snapshot({
        status: "paused",
        pausedAt,
        occurredAt: new Date("2026-01-21T00:00:00Z"),
      }),
    );
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "paused",
      providerUpdatedAt: new Date("2026-01-21T00:00:00Z"),
      pausedAt,
    });
  });

  it("starts a new pause date after resuming and pausing again", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await service.applySnapshot(
      "paddle",
      snapshot({ status: "paused", pausedAt: new Date("2026-01-15T00:00:00Z") }),
    );
    await service.applySnapshot(
      "paddle",
      snapshot({ status: "active", occurredAt: new Date("2026-01-18T00:00:00Z") }),
    );
    expect(prisma.subscriptions.get("org_1")?.pausedAt).toBeNull();
    await service.applySnapshot(
      "paddle",
      snapshot({
        status: "paused",
        pausedAt: new Date("2026-01-25T00:00:00Z"),
        occurredAt: new Date("2026-01-26T00:00:00Z"),
      }),
    );
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "paused",
      providerUpdatedAt: new Date("2026-01-26T00:00:00Z"),
      pausedAt: new Date("2026-01-25T00:00:00Z"),
    });
  });

  it("fills pausedAt for an older paused row from occurredAt when pausedAt is unavailable", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "paused", pausedAt: null }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-15T00:00:00Z"),
    });
    await service.applySnapshot(
      "paddle",
      snapshot({ status: "paused", pausedAt: null, occurredAt: new Date("2026-01-20T00:00:00Z") }),
    );
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      pausedAt: new Date("2026-01-20T00:00:00Z"),
    });
  });
});

describe("BillingService.applySnapshot", () => {
  it("updates an existing row without recording an event", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    await service.applySnapshot("paddle", snapshot());
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "past_due", extraSeats: 2, occurredAt: new Date("2026-01-18T00:00:00Z") }),
    );
    expect(outcome).toBe("applied");
    expect(prisma.events.size).toBe(0);
    expect(sent).toHaveLength(0);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "past_due",
      extraSeats: 2,
      providerUpdatedAt: new Date("2026-01-18T00:00:00Z"),
    });
  });

  it("passes its deadline through to paid-history verification", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-15T00:00:00Z"));
    const deadlineMs = Date.now() + 2500;
    const outcome = await service.applySnapshot(
      "paddle",
      snapshot({ status: "canceled", occurredAt: new Date("2026-01-17T00:00:00Z") }),
      true,
      false,
      deadlineMs,
    );
    expect(outcome).toBe("applied");
    expect(provider.lastPaidPeriodEndCalls).toEqual([
      { providerSubscriptionId: "sub_1", options: { deadline: deadlineMs } },
    ]);
  });

  it("alerts for an unknown organization", async () => {
    const { sent, service } = makeService();
    const outcome = await service.applySnapshot("paddle", snapshot({ organizationId: "org_missing" }));
    expect(outcome).toBe("unknown_organization");
    expect(sent).toEqual([
      { condition: "webhook.unknown_organization", subjectId: "org_missing", details: { organizationId: "org_missing" } },
    ]);
  });
});

describe("BillingService checkout intent attribution", () => {
  const unattributed = (over: Partial<SubscriptionSnapshot> = {}) =>
    snapshot({ organizationId: null, originTransactionId: null, ...over });

  it("attributes and completes an intent bound by subscription id", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.transactionIdsBySubscription.set("sub_1", []);
    seedIntent(prisma, { providerSubscriptionId: "sub_1", status: "open" });
    const outcome = await service.applySnapshot("paddle", unattributed());

    expect(outcome).toBe("applied");
    expect(sent).toEqual([]);
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_1");
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: "sub_1",
      status: "completed",
    });
  });

  it("ignores legacy ownership_verified intents during attribution", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma, { providerSubscriptionId: "sub_1", status: "ownership_verified" });
    provider.transactionIdsBySubscription.set("sub_1", []);

    expect(await service.applySnapshot("paddle", unattributed())).toBe("ignored_no_organization");
    expect(prisma.intents.get("intent_1")?.status).toBe("ownership_verified");
    expect(prisma.subscriptions.get("org_1")).toBeUndefined();

    seedIntent(prisma, {
      id: "intent_2",
      providerTransactionId: "txn_2",
      status: "ownership_verified",
    });
    provider.transactionDetails.set("txn_2", transactionDetails());
    expect(await service.applySnapshot("paddle", unattributed({ originTransactionId: "txn_2" })))
      .toBe("ignored_no_organization");
    expect(prisma.intents.get("intent_2")?.status).toBe("ownership_verified");
    expect(prisma.subscriptions.get("org_1")).toBeUndefined();
  });

  it("attributes by origin transaction when subscription terms changed after checkout", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails());
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({
        originTransactionId: "txn_1",
        plan: "standard",
        interval: "year",
        extraSeats: 2,
      }),
    );

    expect(outcome).toBe("applied");
    expect(sent).toEqual([]);
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: "sub_1",
      status: "completed",
    });
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      plan: "standard",
      interval: "year",
      extraSeats: 2,
    });
  });

  it("attributes using stored expected items when the catalog price ids differ", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma, {
      expectedItems: [{ priceId: "pri_01hvteam_month_base_old", quantity: 1 }],
    });
    provider.expectedItemsReply = [{ priceId: "pri_01hvteam_month_base_new", quantity: 1 }];
    provider.transactionDetails.set(
      "txn_1",
      transactionDetails({ items: [{ priceId: "pri_01hvteam_month_base_old", quantity: 1 }] }),
    );
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("applied");
    expect(sent).toEqual([]);
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: "sub_1",
      status: "completed",
    });
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_1");
  });

  it("looks up subscription transactions when the snapshot has no origin transaction", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionIdsBySubscription.set("sub_1", ["txn_other", "txn_1"]);
    provider.transactionDetails.set("txn_1", transactionDetails());
    const outcome = await service.applySnapshot("paddle", unattributed());

    expect(outcome).toBe("applied");
    expect(sent).toEqual([]);
    expect(prisma.intents.get("intent_1")?.providerSubscriptionId).toBe("sub_1");
  });

  it("alerts and ignores a transaction intent whose price ids differ", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails({
      items: [{ priceId: "pri_01hvteam_month_base_old", quantity: 1 }],
    }));
    const result = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(unattributed({ originTransactionId: "txn_1" }), "subscription.created"),
    );

    expect(result).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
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

  it("alerts and ignores a transaction intent whose item quantities differ", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma, { extraSeats: 3 });
    provider.transactionDetails.set("txn_1", transactionDetails({
      items: [
        { priceId: "pri_01hvteam_month_base", quantity: 1 },
        { priceId: "pri_01hvteam_month_seat", quantity: 2 },
      ],
    }));
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1", extraSeats: 3 }),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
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
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails({ providerSubscriptionId: "sub_other" }));
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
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

  it("alerts and ignores when the transaction customer differs from the intent customer", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails({ providerCustomerId: "ct_other" }));
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("does not attribute when the origin transaction cannot be fetched", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: null,
      status: "open",
    });
    expect(sent).toEqual([]);
  });

  it("does not attribute when expected checkout items cannot be resolved", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails());
    provider.expectedItemsReply = null;
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(sent).toEqual([]);
  });

  it("attributes a paid transaction with a subscription id", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails({ status: "paid" }));
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("applied");
    expect(sent).toEqual([]);
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: "sub_1",
      status: "completed",
    });
  });

  it("treats a paid transaction without a subscription id as unattributable during reconciliation", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails({
      status: "paid",
      providerSubscriptionId: null,
    }));
    const outcome = await service.applySnapshot(
      "paddle",
      unattributed({ originTransactionId: "txn_1" }),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: null,
      status: "open",
    });
    expect(sent).toEqual([]);
  });

  it("retries a webhook when a paid transaction has no subscription id yet", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails({
      status: "paid",
      providerSubscriptionId: null,
    }));
    await expect(
      service.recordAndApply(
        "paddle",
        { eventId: "evt_1", type: "subscription.created", payload: {} },
        subscriptionResult(unattributed({ originTransactionId: "txn_1" }), "subscription.created"),
      ),
    ).rejects.toThrow("Checkout transaction is paid but its subscription is not linked yet.");
    expect(prisma.subscriptions.size).toBe(0);
    expect(prisma.events.get("paddle|evt_1")?.processedAt).toBeNull();
    expect(prisma.intents.get("intent_1")).toMatchObject({
      providerSubscriptionId: null,
      status: "open",
    });
    expect(sent).toEqual([]);
  });

  it("does not attribute an intent already bound to a different subscription", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma, { providerSubscriptionId: "sub_other", status: "completed" });
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(unattributed({ originTransactionId: "txn_1" }), "subscription.created"),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(prisma.intents.get("intent_1")?.providerSubscriptionId).toBe("sub_other");
    expect(sent).toEqual([
      { condition: "webhook.unmapped", subjectId: "evt_1", details: {} },
    ]);
  });

  it("ignores an unattributed snapshot with no intent and alerts the webhook unmapped condition", async () => {
    const { prisma, sent, service } = makeService();
    prisma.organizations.add("org_1");
    const outcome = await service.recordAndApply(
      "paddle",
      { eventId: "evt_1", type: "subscription.created", payload: {} },
      subscriptionResult(unattributed({ originTransactionId: "txn_missing" }), "subscription.created"),
    );

    expect(outcome).toBe("ignored_no_organization");
    expect(prisma.subscriptions.size).toBe(0);
    expect(prisma.intents.size).toBe(0);
    expect(prisma.events.get("paddle|evt_1")?.processedAt).not.toBeNull();
    expect(sent).toEqual([
      { condition: "webhook.unmapped", subjectId: "evt_1", details: {} },
    ]);
  });

  it("falls back to the stored subscription row for legacy rows without an intent", async () => {
    const { prisma, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    provider.transactionIdsBySubscription.set("sub_1", []);
    prisma.subscriptions.set("org_1", {
      ...snapshot({ organizationId: "org_1" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const outcome = await service.applySnapshot("paddle", unattributed({ status: "past_due" }));

    expect(outcome).toBe("applied");
    expect(sent).toEqual([]);
    expect(prisma.subscriptions.get("org_1")?.status).toBe("past_due");
  });
});

describe("BillingController.createCheckoutSession", () => {
  type CheckoutSetupOptions = {
    emailVerified?: boolean;
    failAttempt?: boolean;
    failIntent?: boolean;
    failCommit?: boolean;
    // Runs while the provider cancels, as a payment webhook would.
    duringCancel?: (setRow: (next: { provider: string; status: string }) => void) => void;
    failCheckout?: boolean;
    checkoutError?: unknown;
    lostCustomerCreationResponse?: boolean;
    customerServerCreated?: boolean;
    failOwnershipRecord?: boolean;
    ownerships?: Array<{
      organizationId: string;
      provider: string;
      providerCustomerId: string;
      source?: string;
    }>;
    failTransactionLookup?: boolean;
    failSubscriptionLookup?: boolean;
    failAttemptLookup?: boolean;
    cancelTransaction?: (providerTransactionId: string) => Promise<void> | void;
    preCustomerError?: unknown;
    preCustomerErrorOnce?: unknown;
    failDispatchMark?: boolean;
    staleDispatchMark?: boolean;
    refuseTransactionSend?: boolean;
    closeBeforeDispatch?: boolean;
    purgeClaimed?: boolean;
    seatsUsed?: number;
    pendingSeats?: number;
    attemptTransactions?: Record<string, CustomerTransaction | Error | null>;
    transactionDetails?: Record<string, TransactionDetails | null>;
    intents?: IntentRow[];
    transactions?: Record<string, CheckoutTransaction | null>;
    subscriptionSnapshots?: Record<string, SubscriptionSnapshot | null>;
    subscriptionLifecycles?: Record<string, SubscriptionLifecycle | null>;
    customerBindings?: Record<string, CustomerBindingResult>;
    otherSubscriptions?: Array<{
      organizationId: string;
      provider: string;
      providerCustomerId: string | null;
    }>;
    // Runs while the provider is creating a transaction, as a concurrent writer would.
    duringCreate?: (state: {
      addIntent: (intent: IntentRow) => void;
      setRow: (next: { provider: string; status: string }) => void;
      fillSeats: (members: number) => void;
      claimArtifacts: () => void;
      intents: Map<string, IntentRow & { createdAt: Date }>;
    }) => void;
  };

  function setup(
    row: {
      provider: string;
      status: string;
      providerSubscriptionId?: string | null;
      providerCustomerId?: string | null;
    } | null,
    options: CheckoutSetupOptions = {},
  ) {
    const clock = new FixedClock();
    const checkoutRequests: unknown[] = [];
    const attemptRequests: unknown[] = [];
    const intentRequests: unknown[] = [];
    const cancelRequests: string[] = [];
    const providerCalls: string[] = [];
    const sent: SentAlert[] = [];
    let openTransactions = 0;
    const transactionPostState: {
      count: number;
      intent: IntentRow & { createdAt: Date } | undefined;
    } = { count: 0, intent: undefined };
    let preCustomerErrorUsed = false;
    const callsInsideTransaction: string[] = [];
    const note = (call: string) => {
      if (openTransactions > 0) callsInsideTransaction.push(call);
    };
    let storedRow: typeof row = row === null ? null : { ...row, providerCustomerId: row.providerCustomerId ?? null };
    let seatsUsed = options.seatsUsed ?? 0;
    const pendingSeats = options.pendingSeats ?? 0;
    let purgeClaimed = options.purgeClaimed ?? false;
    const transactions = options.transactions ?? {};
    const intentQueries: Array<{ organizationId: string; provider: string; status: string[] }> = [];
    const intents = new Map<string, IntentRow & { createdAt: Date }>();
    for (const intent of options.intents ?? []) {
      const seeded = { ...intent, createdAt: intent.createdAt ?? clock.now() };
      intents.set(seeded.id, seeded);
    }
    const ownerships = new Map<string, {
      organizationId: string;
      provider: string;
      providerCustomerId: string;
      source: string;
    }>();
    for (const ownership of options.ownerships ?? []) {
      ownerships.set(`${ownership.provider}|${ownership.providerCustomerId}`, {
        source: "server_checkout",
        ...ownership,
      });
    }
    const actor = {
      via: "session",
      sessionId: "session_1",
      organizationStatus: "ready",
      apiKey: null,
      membershipId: "member_1",
      organization: { id: "org_1" },
    } as unknown as ActorWithOrganization;
    const actors = {
      hasCredentialHeader: () => false,
      requireOrganizationActor: async () => actor,
    } as unknown as ActorService;
    const rawPrisma = {
      subscription: {
        findUnique: async () => storedRow,
        findMany: async ({
          where,
        }: {
          where: {
            organizationId?: string | { not: string };
            provider?: string;
            providerCustomerId?: { in: string[] };
          };
        }) => {
          const subscriptions = [
            ...(storedRow === null
              ? []
              : [{
                  organizationId: "org_1",
                  provider: storedRow.provider,
                  providerCustomerId: storedRow.providerCustomerId ?? null,
                }]),
            ...(options.otherSubscriptions ?? []),
          ];
          return subscriptions.filter((subscription) => {
            if (typeof where.organizationId === "string" && subscription.organizationId !== where.organizationId) {
              return false;
            }
            if (
              typeof where.organizationId === "object" &&
              subscription.organizationId === where.organizationId.not
            ) {
              return false;
            }
            if (where.provider !== undefined && subscription.provider !== where.provider) {
              return false;
            }
            if (
              where.providerCustomerId !== undefined &&
              !where.providerCustomerId.in.includes(subscription.providerCustomerId ?? "")
            ) {
              return false;
            }
            return true;
          });
        },
      },
      billingCustomerOwnership: {
        findMany: async ({
          where = {},
        }: {
          where?: {
            organizationId?: string | { not: string };
            provider?: string;
            providerCustomerId?: string | { in: string[] };
          };
        } = {}) =>
          [...ownerships.values()].filter((ownership) => {
            if (typeof where.organizationId === "string" && ownership.organizationId !== where.organizationId) return false;
            if (typeof where.organizationId === "object" && ownership.organizationId === where.organizationId.not) return false;
            if (where.provider !== undefined && ownership.provider !== where.provider) return false;
            if (typeof where.providerCustomerId === "string" && ownership.providerCustomerId !== where.providerCustomerId) return false;
            if (typeof where.providerCustomerId === "object" && !where.providerCustomerId.in.includes(ownership.providerCustomerId)) return false;
            return true;
          }),
        findUnique: async ({
          where,
        }: {
          where: {
            provider_providerCustomerId?: { provider: string; providerCustomerId: string };
            provider?: string;
            providerCustomerId?: string;
          };
        }) => {
          if (where.provider_providerCustomerId !== undefined) {
            return ownerships.get(
              `${where.provider_providerCustomerId.provider}|${where.provider_providerCustomerId.providerCustomerId}`,
            ) ?? null;
          }
          if (where.provider !== undefined && where.providerCustomerId !== undefined) {
            return ownerships.get(`${where.provider}|${where.providerCustomerId}`) ?? null;
          }
          return null;
        },
        count: async ({
          where = {},
        }: {
          where?: {
            organizationId?: string | { not: string };
            provider?: string;
            providerCustomerId?: string | { in: string[] };
          };
        } = {}) =>
          [...ownerships.values()].filter((ownership) => {
            if (typeof where.organizationId === "string" && ownership.organizationId !== where.organizationId) return false;
            if (typeof where.organizationId === "object" && ownership.organizationId === where.organizationId.not) return false;
            if (where.provider !== undefined && ownership.provider !== where.provider) return false;
            if (typeof where.providerCustomerId === "string" && ownership.providerCustomerId !== where.providerCustomerId) return false;
            if (typeof where.providerCustomerId === "object" && !where.providerCustomerId.in.includes(ownership.providerCustomerId)) return false;
            return true;
          }).length,
        create: async ({
          data,
        }: {
          data: { organizationId: string; provider: string; providerCustomerId: string; source: string };
        }) => {
          if (options.failOwnershipRecord === true) {
            throw new Error("ownership store failed");
          }
          const key = `${data.provider}|${data.providerCustomerId}`;
          if (ownerships.has(key)) {
            throw Object.assign(new Error("ownership duplicate"), { code: "P2002" });
          }
          const row = {
            organizationId: data.organizationId,
            provider: data.provider,
            providerCustomerId: data.providerCustomerId,
            source: data.source,
          };
          ownerships.set(key, row);
          return row;
        },
      },
      billingVerifiedHistory: {
        findMany: async () => [],
        findUnique: async () => null,
        count: async () => 0,
      },
      billingCheckoutIntent: {
        findMany: async ({
          where,
        }: {
          where: {
            organizationId: string | { not: string };
            provider?: string;
            status?: string | string[] | { in: string[] };
            providerCustomerId?: { in: string[] };
            createdAt?: { gt?: Date; lte?: Date };
          };
        }) => {
          const statuses =
            where.status === undefined
              ? undefined
              : typeof where.status === "string"
                ? [where.status]
                : Array.isArray(where.status)
                  ? where.status
                  : where.status.in;
          if (statuses !== undefined) {
            intentQueries.push({
              organizationId:
                typeof where.organizationId === "string"
                  ? where.organizationId
                  : where.organizationId.not,
              provider: where.provider ?? "",
              status: statuses,
            });
          }
          return [...intents.values()]
            .filter(
              (intent) => {
                if (typeof where.organizationId === "string") {
                  if (intent.organizationId !== where.organizationId) return false;
                } else if (intent.organizationId === where.organizationId.not) {
                  return false;
                }
                return (
                  (where.provider === undefined || intent.provider === where.provider) &&
                  (statuses === undefined || statuses.includes(intent.status)) &&
                  (where.providerCustomerId === undefined ||
                    where.providerCustomerId.in.includes(intent.providerCustomerId ?? "")) &&
                  (where.createdAt?.gt === undefined ||
                    intent.createdAt.getTime() > where.createdAt.gt.getTime()) &&
                  (where.createdAt?.lte === undefined ||
                    intent.createdAt.getTime() <= where.createdAt.lte.getTime())
                );
              },
            )
            .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
        },
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const intent = {
            id: `intent_${intents.size + 1}`,
            ...data,
            createdAt: clock.now(),
          } as IntentRow & { createdAt: Date };
          if (data.status === "creating") {
            attemptRequests.push({ ...intent });
            if (options.failAttempt === true) {
              throw new Error("attempt store failed");
            }
          } else {
            intentRequests.push(data);
            if (options.failIntent === true) {
              throw new Error("intent store failed");
            }
          }
          intents.set(intent.id, intent);
          return intent;
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<IntentRow> }) => {
          const intent = intents.get(where.id);
          if (intent === undefined) {
            throw new Error("intent not found");
          }
          const next = { ...intent, ...data };
          if (data.status === "open") {
            intentRequests.push({
              organizationId: next.organizationId,
              provider: next.provider,
              providerTransactionId: next.providerTransactionId,
              providerCustomerId: next.providerCustomerId,
              plan: next.plan,
              interval: next.interval,
              extraSeats: next.extraSeats,
              expectedItems: next.expectedItems,
              status: next.status,
            });
            if (options.failIntent === true) {
              throw new Error("intent store failed");
            }
          }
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
          data: Partial<IntentRow & { updatedAt?: Date }>;
        }): Promise<{ count: number }> => {
          if (data.transactionDispatched === true) {
            if (options.failDispatchMark === true) {
              throw new Error("dispatch mark failed");
            }
            if (options.staleDispatchMark === true) {
              const intent = intents.get(where.id ?? "");
              if (intent !== undefined) {
                intent.status = "open";
                intent.providerTransactionId = "txn_finalized";
                intent.providerCustomerId = "ctm_finalized";
              }
              return { count: 0 };
            }
          }
          const statuses =
            where.status === undefined
              ? undefined
              : typeof where.status === "string"
                ? [where.status]
                : Array.isArray(where.status)
                  ? where.status
                  : where.status.in;
          let count = 0;
          for (const intent of intents.values()) {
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
        findUnique: async ({
          where,
        }: {
          where: {
            id?: string;
            provider_providerTransactionId?: { provider: string; providerTransactionId: string };
          };
        }) => {
          if (where.id !== undefined) {
            return intents.get(where.id) ?? null;
          }
          for (const intent of intents.values()) {
            if (
              where.provider_providerTransactionId !== undefined &&
              intent.provider === where.provider_providerTransactionId.provider &&
              intent.providerTransactionId === where.provider_providerTransactionId.providerTransactionId
            ) {
              return intent;
            }
          }
          return null;
        },
        deleteMany: async ({
          where,
        }: {
          where: {
            id?: string;
            organizationId?: string;
            provider?: string;
            providerTransactionId?: string;
            status?: string;
            transactionDispatched?: boolean;
          };
        }) => {
          let count = 0;
          for (const [id, intent] of [...intents]) {
            if (
              (where.id === undefined || intent.id === where.id) &&
              (where.organizationId === undefined || intent.organizationId === where.organizationId) &&
              (where.provider === undefined || intent.provider === where.provider) &&
              (where.providerTransactionId === undefined ||
                intent.providerTransactionId === where.providerTransactionId) &&
              (where.status === undefined || intent.status === where.status) &&
              (where.transactionDispatched === undefined ||
                (intent.transactionDispatched ?? false) === where.transactionDispatched)
            ) {
              intents.delete(id);
              count += 1;
            }
          }
          return { count };
        },
      },
      artifact: {
        findFirst: async ({
          where,
        }: {
          where: { organizationId?: string; deletionClaim?: { not?: null } };
        }) =>
          purgeClaimed &&
          where.organizationId === "org_1" &&
          where.deletionClaim?.not === null
            ? { id: "artifact_1" }
            : null,
      },
      member: {
        findUnique: async () => ({
          role: "owner",
          user: { email: "owner@example.com", emailVerified: options.emailVerified ?? true },
        }),
      },
      $queryRaw: async () => [{ members: seatsUsed, pending: pendingSeats }],
      $executeRaw: async () => 0,
      $transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
        if (options.failCommit === true) {
          throw new Error("database unavailable");
        }
        openTransactions += 1;
        try {
          return await callback(rawPrisma);
        } finally {
          openTransactions -= 1;
        }
      },
    };
    const prisma = rawPrisma as unknown as PrismaService;
    const alerts = {
      async send(condition: string, subjectId: string, details: Record<string, unknown> = {}) {
        sent.push({ condition, subjectId, details });
        return true;
      },
    } as unknown as BillingAlerts;
    const provider = {
      name: "paddle",
      async cancelCheckoutTransaction(providerTransactionId: string): Promise<void> {
        note("cancel");
        cancelRequests.push(providerTransactionId);
        providerCalls.push(`cancel:${providerTransactionId}`);
        options.duringCancel?.((next) => {
          storedRow = next;
        });
        if (options.cancelTransaction !== undefined) {
          await options.cancelTransaction(providerTransactionId);
        } else {
          const transaction = transactions[providerTransactionId];
          if (transaction !== null && transaction !== undefined) {
            transactions[providerTransactionId] = { ...transaction, status: "canceled" };
          }
        }
      },
      async getCheckoutTransaction(providerTransactionId: string): Promise<CheckoutTransaction | null> {
        note("get");
        providerCalls.push(`get:${providerTransactionId}`);
        if (options.failTransactionLookup === true) {
          throw new Error("provider lookup failed");
        }
        return transactions[providerTransactionId] ?? null;
      },
      async findCustomerTransactionByAttemptId(
        providerCustomerId: string,
        attemptId: string,
      ): Promise<CustomerTransaction | null> {
        note("findAttempt");
        providerCalls.push(`findAttempt:${attemptId}`);
        if (options.failAttemptLookup === true) {
          throw new Error("provider attempt lookup failed");
        }
        const reply = options.attemptTransactions?.[attemptId];
        if (reply instanceof Error) {
          throw reply;
        }
        return reply === undefined ? null : reply;
      },
      async getTransactionDetails(providerTransactionId: string): Promise<TransactionDetails | null> {
        note("getDetails");
        providerCalls.push(`getDetails:${providerTransactionId}`);
        if (options.failTransactionLookup === true) {
          throw new Error("provider lookup failed");
        }
        return options.transactionDetails?.[providerTransactionId] ?? null;
      },
      async getSubscription(providerSubscriptionId: string): Promise<SubscriptionSnapshot | null> {
        note("getSubscription");
        if (options.failSubscriptionLookup === true) {
          throw new Error("provider lookup failed");
        }
        return options.subscriptionSnapshots?.[providerSubscriptionId] ?? null;
      },
      ...(options.subscriptionLifecycles === undefined
        ? {}
        : {
            async getSubscriptionLifecycle(
              providerSubscriptionId: string,
            ): Promise<SubscriptionLifecycle | null> {
              note("getSubscriptionLifecycle");
              providerCalls.push(`lifecycle:${providerSubscriptionId}`);
              return options.subscriptionLifecycles?.[providerSubscriptionId] ?? null;
            },
          }),
      async ensureCustomerBound(input: {
        organizationId: string;
        providerCustomerId: string;
        attributableCustomerIds: readonly string[];
      }): Promise<CustomerBindingResult> {
        note("bind");
        providerCalls.push(`bind:${input.providerCustomerId}`);
        const configured = options.customerBindings?.[input.providerCustomerId];
        if (configured !== undefined) {
          return configured;
        }
        if (input.attributableCustomerIds.includes(input.providerCustomerId)) {
          return {
            status: "bound",
            providerCustomerId: input.providerCustomerId,
            taggedOrganizationId: input.organizationId,
          };
        }
        return {
          status: "ambiguous",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: null,
        };
      },
      async expectedCheckoutItems(
        plan: string,
        interval: string,
        extraSeats: number,
      ): Promise<{ priceId: string; quantity: number }[]> {
        const items = [{ priceId: `pri_01hv${plan}_${interval}_base`, quantity: 1 }];
        if (plan === "team" && extraSeats > 0) {
          items.push({ priceId: `pri_01hv${plan}_${interval}_seat`, quantity: extraSeats });
        }
        return items;
      },
      async createCheckoutSession(input: {
        organizationId: string;
        email: string;
        plan: string;
        interval: string;
        extraSeats: number;
        attemptId: string;
        attributableCustomerIds?: readonly string[];
        onCustomerResolved?: (providerCustomerId: string, serverCreated?: boolean) => Promise<void>;
        onBeforeTransactionCreate?: () => Promise<void>;
      }) {
        note("create");
        providerCalls.push("create");
        checkoutRequests.push(input);
        if (options.preCustomerError !== undefined) {
          throw options.preCustomerError;
        }
        if (options.preCustomerErrorOnce !== undefined && !preCustomerErrorUsed) {
          preCustomerErrorUsed = true;
          throw options.preCustomerErrorOnce;
        }
        if (options.lostCustomerCreationResponse === true) {
          throw Object.assign(new Error("customer creation response lost"), {
            customerProvisioningUnresolved: true,
          });
        }
        await input.onCustomerResolved?.("ctm_checkout", options.customerServerCreated ?? true);
        if (options.closeBeforeDispatch === true) {
          for (const intent of intents.values()) {
            if (intent.status === "creating") {
              intent.status = "closed";
            }
          }
        }
        await input.onBeforeTransactionCreate?.();
        if (options.refuseTransactionSend === true) {
          throw Object.assign(new Error("Paddle request deadline exceeded"), {
            requestNotSent: true,
          });
        }
        transactionPostState.count += 1;
        transactionPostState.intent = {
          ...([...intents.values()].find((intent) => intent.status === "creating") as IntentRow & { createdAt: Date }),
        };
        options.duringCreate?.({
          addIntent: (intent) => intents.set(intent.id, { ...intent, createdAt: clock.now() }),
          setRow: (next) => {
            storedRow = next;
          },
          fillSeats: (members) => {
            seatsUsed = members;
          },
          claimArtifacts: () => {
            purgeClaimed = true;
          },
          intents: new Map([...intents].map(([id, intent]) => [id, { ...intent }])),
        });
        if (options.checkoutError !== undefined) {
          throw options.checkoutError;
        }
        if (options.failCheckout === true) {
          throw new Error("provider checkout failed");
        }
        const items = [{ priceId: `pri_01hv${input.plan}_${input.interval}_base`, quantity: 1 }];
        if (input.plan === "team" && input.extraSeats > 0) {
          items.push({
            priceId: `pri_01hv${input.plan}_${input.interval}_seat`,
            quantity: input.extraSeats,
          });
        }
        return {
          url: "https://example.com/checkout",
          providerTransactionId: "txn_checkout",
          providerCustomerId: "ctm_checkout",
          items,
        };
      },
    } as unknown as BillingProvider;
    return {
      // Checkout routes never reach the billing service.
      controller: new BillingController(
        actors,
        prisma,
        provider,
        clock,
        undefined as unknown as BillingService,
        alerts,
      ),
      checkoutRequests,
      attemptRequests,
      intentRequests,
      cancelRequests,
      providerCalls,
      intentQueries,
      intents,
      ownerships,
      callsInsideTransaction,
      sent,
      transactionPostState,
    };
  }

  function openIntent(over: Partial<IntentRow> = {}): IntentRow {
    return {
      id: "intent_1",
      organizationId: "org_1",
      provider: "paddle",
      providerTransactionId: "txn_open",
      providerCustomerId: "ctm_open",
      providerSubscriptionId: null,
      plan: "team",
      interval: "month",
      extraSeats: 0,
      status: "open",
      transactionSendRefused: false,
      ...over,
    };
  }

  function completedIntent(over: Partial<IntentRow> = {}): IntentRow {
    return openIntent({
      providerTransactionId: "txn_completed",
      providerSubscriptionId: "sub_bound",
      status: "completed",
      ...over,
    });
  }

  const request = {
    headers: { "content-type": "application/json", "content-length": "47" },
    body: { plan: "team", interval: "month", extraSeats: 0 },
  };

  it("rejects an owner whose email is not verified before calling the provider", async () => {
    const { controller, checkoutRequests, intentRequests, intentQueries, providerCalls } = setup(null, {
      emailVerified: false,
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 403,
      code: "EMAIL_VERIFICATION_REQUIRED",
      message: "Verify your email address before starting checkout.",
    });
    expect(providerCalls).toEqual([]);
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
    expect(intentQueries).toEqual([]);
  });

  it("makes no provider call while a database transaction is open", async () => {
    const replaced = setup(null, {
      intents: [completedIntent(), openIntent({ plan: "standard" })],
      subscriptionSnapshots: {
        sub_bound: snapshot({ providerSubscriptionId: "sub_bound", status: "canceled" }),
      },
      transactions: {
        txn_open: { status: "draft", url: "https://example.com/checkout", providerSubscriptionId: null },
      },
    });
    await replaced.controller.createCheckoutSession(request);
    expect(replaced.providerCalls).toEqual(["get:txn_open", "cancel:txn_open", "get:txn_open", "create"]);
    expect(replaced.callsInsideTransaction).toEqual([]);

    const canceled = setup(null, {
      intents: [openIntent()],
      transactions: {
        txn_open: { status: "ready", url: "https://example.com/checkout", providerSubscriptionId: null },
      },
    });
    await canceled.controller.cancelCheckoutSession({ headers: {} });
    expect(canceled.providerCalls).toEqual(["get:txn_open", "cancel:txn_open", "get:txn_open"]);
    expect(canceled.callsInsideTransaction).toEqual([]);
  });

  it("stores a creating attempt before calling the provider and sends its attempt id", async () => {
    let attemptSeenByProvider = false;
    let creatingAttempt: IntentRow | undefined;
    const { controller, attemptRequests, checkoutRequests, intents } = setup(null, {
      duringCreate: ({ intents: snapshot }) => {
        creatingAttempt = [...snapshot.values()].find((intent) => intent.status === "creating");
        attemptSeenByProvider = creatingAttempt !== undefined;
      },
    });

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(attemptSeenByProvider).toBe(true);
    expect(creatingAttempt?.status).toBe("creating");
    expect(creatingAttempt?.providerCustomerId).toBe("ctm_checkout");
    expect(checkoutRequests).toHaveLength(1);
    const checkoutInput = checkoutRequests[0] as {
      attemptId?: string;
      onCustomerResolved?: unknown;
    };
    expect(checkoutInput.attemptId).toBe(attemptRequests[0]?.providerTransactionId);
    expect(typeof checkoutInput.onCustomerResolved).toBe("function");
    expect(attemptRequests).toEqual([
      expect.objectContaining({
        organizationId: "org_1",
        provider: "paddle",
        providerTransactionId: expect.stringMatching(/^creating_/),
        plan: "team",
        interval: "month",
        extraSeats: 0,
        status: "creating",
      }),
    ]);
    const attemptId = (attemptRequests[0] as { id: string }).id;
    const attempt = intents.get(attemptId);
    expect(attempt?.status).toBe("open");
    expect(attempt?.providerTransactionId).toBe("txn_checkout");
    expect(attempt?.providerCustomerId).toBe("ctm_checkout");
  });

  it("persists the dispatch mark and send deadline before sending the transaction POST", async () => {
    const { controller, checkoutRequests, transactionPostState } = setup(null);

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    const sendDeadlineAt = new Date(clockNow().getTime() + CHECKOUT_SEND_DEADLINE_MS);
    expect(transactionPostState.count).toBe(1);
    expect(transactionPostState.intent).toEqual(expect.objectContaining({
      status: "creating",
      providerCustomerId: "ctm_checkout",
      transactionDispatched: true,
      transactionSendRefused: false,
      sendDeadlineAt,
    }));
    expect((checkoutRequests[0] as { deadline?: number }).deadline).toBe(sendDeadlineAt.getTime());
  });

  it("keeps an aged dispatched attempt reserved after its send deadline when the transaction lookup is empty", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_aged_worker",
      providerCustomerId: "ctm_aged",
      status: "creating",
      transactionDispatched: true,
      sendDeadlineAt: new Date(clockNow().getTime() + CHECKOUT_SEND_DEADLINE_MS),
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const { controller, checkoutRequests, attemptRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(intents.get("intent_stale")?.status).toBe("creating");
    expect(intents.get("intent_stale")?.transactionDispatched).toBe(true);
    expect(intents.get("intent_stale")?.transactionSendRefused).toBe(false);
    expect(checkoutRequests).toEqual([]);
    expect(attemptRequests).toEqual([]);
    expect(providerCalls).toEqual(["findAttempt:creating_aged_worker"]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);

    intents.get("intent_stale")!.sendDeadlineAt = new Date(clockNow().getTime() - 1_000);
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(intents.get("intent_stale")?.status).toBe("creating");
    expect(intents.get("intent_stale")?.transactionDispatched).toBe(true);
    expect(intents.get("intent_stale")?.transactionSendRefused).toBe(false);
    expect(checkoutRequests).toEqual([]);
    expect(attemptRequests).toEqual([]);
    expect(providerCalls).toEqual([
      "findAttempt:creating_aged_worker",
      "findAttempt:creating_aged_worker",
    ]);
    expect(sent).toHaveLength(2);
  });

  it("records a definitive refusal when the adapter rejects the transaction POST before sending it", async () => {
    const { controller, checkoutRequests, attemptRequests, intents, transactionPostState } = setup(null, {
      refuseTransactionSend: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    const attempt = [...intents.values()].find((intent) => intent.status === "creating");
    expect(attempt?.providerTransactionId).toMatch(/^creating_/);
    expect(attempt?.transactionDispatched).toBe(true);
    expect(attempt?.transactionSendRefused).toBe(true);
    expect(transactionPostState.count).toBe(0);
    expect(checkoutRequests).toHaveLength(1);
    expect(attemptRequests).toHaveLength(1);
  });

  it("does not send the transaction POST when persisting the dispatch mark fails", async () => {
    const { controller, attemptRequests, checkoutRequests, intents, transactionPostState } = setup(null, {
      failDispatchMark: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect(transactionPostState.count).toBe(0);
    expect(attemptRequests).toHaveLength(1);
    const attempt = [...intents.values()].find((intent) => intent.status === "creating");
    expect(attempt?.providerTransactionId).toMatch(/^creating_/);
    expect(attempt?.providerCustomerId).toBe("ctm_checkout");
    expect(attempt?.transactionDispatched).toBe(false);
    expect(attempt?.transactionSendRefused).toBe(true);
  });

  it("does not send the transaction POST when the dispatch mark no longer matches the attempt", async () => {
    const { controller, checkoutRequests, intents, transactionPostState } = setup(null, {
      staleDispatchMark: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect(transactionPostState.count).toBe(0);
    const finalized = [...intents.values()].find(
      (intent) => intent.providerTransactionId === "txn_finalized",
    );
    expect(finalized?.status).toBe("open");
    expect(finalized?.providerTransactionId).toBe("txn_finalized");
    expect(finalized?.transactionSendRefused).toBe(false);
  });

  it("does not send the transaction POST when the attempt is closed before dispatch", async () => {
    const { controller, checkoutRequests, intents, transactionPostState } = setup(null, {
      closeBeforeDispatch: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect(transactionPostState.count).toBe(0);
    const attempt = [...intents.values()].find(
      (intent) => intent.providerTransactionId.startsWith("creating_"),
    );
    expect(attempt?.status).toBe("closed");
    expect(attempt?.transactionDispatched).toBe(false);
  });

  it("persists the resolved customer on the creating attempt when the checkout response is lost", async () => {
    const { controller, checkoutRequests, callsInsideTransaction, intents } = setup(null, {
      failCheckout: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    const attempt = [...intents.values()].find((intent) => intent.status === "creating");
    expect(attempt?.providerTransactionId).toMatch(/^creating_/);
    expect(attempt?.providerCustomerId).toBe("ctm_checkout");
    expect(attempt?.transactionSendRefused).toBe(false);
    expect(callsInsideTransaction).toEqual([]);
  });

  it("persists unresolved customer provisioning after a lost response and blocks retry before payment", async () => {
    const {
      controller,
      checkoutRequests,
      attemptRequests,
      intents,
      transactionPostState,
      sent,
    } = setup(null, { lostCustomerCreationResponse: true });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING",
    });
    const unresolved = [...intents.values()].find(
      (intent) => intent.status === CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
    );
    expect(unresolved?.providerTransactionId).toMatch(/^creating_/);
    expect(unresolved?.providerCustomerId ?? null).toBeNull();
    expect(unresolved?.transactionDispatched).toBe(false);
    expect(unresolved?.transactionSendRefused).toBe(true);
    expect(transactionPostState.count).toBe(0);
    expect(checkoutRequests).toHaveLength(1);
    expect(attemptRequests).toHaveLength(1);
    expect(sent).toEqual([
      {
        condition: "checkout.customer_provisioning_unresolved",
        subjectId: unresolved!.id,
        details: { organizationId: "org_1" },
      },
    ]);

    unresolved!.createdAt = new Date(clockNow().getTime() - 25 * 60 * 60 * 1000);
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING",
    });
    expect(intents.get(unresolved!.id)?.status).toBe(CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE);
    expect(checkoutRequests).toHaveLength(1);
    expect(transactionPostState.count).toBe(0);
  });

  it("records server customer ownership before charging a newly created customer", async () => {
    const { controller, ownerships, transactionPostState } = setup(null);

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(ownerships.get("paddle|ctm_checkout")).toEqual({
      organizationId: "org_1",
      provider: "paddle",
      providerCustomerId: "ctm_checkout",
      source: "server_checkout",
    });
    expect(transactionPostState.count).toBe(1);
  });

  it("blocks payment before sending the transaction when reused customer ownership is not verified", async () => {
    const {
      controller,
      checkoutRequests,
      intents,
      transactionPostState,
      sent,
    } = setup(null, { customerServerCreated: false });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING",
    });
    const unresolved = [...intents.values()].find(
      (intent) => intent.status === CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
    );
    expect(unresolved?.providerCustomerId).toBe("ctm_checkout");
    expect(unresolved?.transactionDispatched).toBe(false);
    expect(unresolved?.transactionSendRefused).toBe(true);
    expect(checkoutRequests).toHaveLength(1);
    expect(transactionPostState.count).toBe(0);
    expect(sent).toEqual([
      {
        condition: "checkout.customer_provisioning_unresolved",
        subjectId: unresolved!.id,
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("checks out with a reused customer backed by checkout recovery ownership", async () => {
    const { controller, transactionPostState } = setup(null, {
      customerServerCreated: false,
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_checkout",
        source: "checkout_recovery",
      }],
    });

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(transactionPostState.count).toBe(1);
  });

  it("surfaces unresolved provisioning when recording ownership fails", async () => {
    const {
      controller,
      ownerships,
      intents,
      transactionPostState,
      sent,
    } = setup(null, { failOwnershipRecord: true });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_PROVISIONING_RECOVERY_PENDING",
    });
    const unresolved = [...intents.values()].find(
      (intent) => intent.status === CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
    );
    expect(unresolved?.providerCustomerId).toBe("ctm_checkout");
    expect(unresolved?.transactionDispatched).toBe(false);
    expect(unresolved?.transactionSendRefused).toBe(true);
    expect(ownerships.size).toBe(0);
    expect(transactionPostState.count).toBe(0);
    expect(sent).toEqual([
      {
        condition: "checkout.customer_provisioning_unresolved",
        subjectId: unresolved!.id,
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it.each(["server_checkout", "checkout_recovery"])(
    "closes an unresolved provisioning attempt once %s ownership is verified",
    async (source) => {
    const unresolvedAttempt = openIntent({
      id: "intent_unresolved",
      providerTransactionId: "creating_lost",
      providerCustomerId: "ctm_checkout",
      status: CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE,
      transactionDispatched: false,
      transactionSendRefused: true,
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const {
      controller,
      checkoutRequests,
      intents,
      transactionPostState,
    } = setup(null, {
      intents: [unresolvedAttempt],
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_checkout",
        source,
      }],
    });

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(intents.get(unresolvedAttempt.id)?.status).toBe("closed");
    expect(checkoutRequests).toHaveLength(1);
    expect(transactionPostState.count).toBe(1);
    },
  );

  it("closes an undispatched attempt after a customer lookup failure, then retries checkout", async () => {
    const timeout = Object.assign(new Error("customer lookup timed out"), { name: "AbortError" });
    const { controller, attemptRequests, checkoutRequests, intents, transactionPostState } = setup(null, {
      preCustomerErrorOnce: timeout,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    const failed = [...intents.values()].find((intent) => intent.status === "creating");
    expect(failed?.providerTransactionId).toMatch(/^creating_/);
    expect(failed?.providerCustomerId ?? null).toBeNull();
    expect(failed?.transactionDispatched).toBe(false);
    expect(failed?.transactionSendRefused).toBe(true);
    expect(transactionPostState.count).toBe(0);
    expect(attemptRequests).toHaveLength(1);

    failed!.createdAt = new Date(clockNow().getTime() - 25 * 60 * 60 * 1000);
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(intents.get(failed!.id)?.status).toBe("closed");
    expect(attemptRequests).toHaveLength(2);
    expect(transactionPostState.count).toBe(1);
    expect(checkoutRequests).toHaveLength(2);
  });

  it("keeps a dispatched attempt with an unknown customer unresolved and blocks retry", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_lost",
      providerCustomerId: null,
      status: "creating",
      transactionDispatched: true,
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const { controller, checkoutRequests, attemptRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
      failAttemptLookup: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(intents.get("intent_stale")?.status).toBe("creating");
    expect(intents.get("intent_stale")?.transactionDispatched).toBe(true);
    expect(checkoutRequests).toEqual([]);
    expect(attemptRequests).toEqual([]);
    expect(providerCalls).toEqual([]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("reconciles a stale lost create response and refuses a duplicate when the transaction was paid", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_lost",
      providerCustomerId: "ctm_lost",
      status: "creating",
      transactionDispatched: true,
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const { controller, checkoutRequests, intentRequests, cancelRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
      attemptTransactions: {
        creating_lost: {
          providerTransactionId: "txn_lost",
          status: "completed",
          providerCustomerId: "ctm_lost",
          providerSubscriptionId: null,
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      transactions: {
        txn_lost: { status: "paid", url: null, providerSubscriptionId: null },
      },
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    expect(intents.get("intent_stale")?.status).toBe("completed");
    expect(intents.get("intent_stale")?.providerTransactionId).toBe("txn_lost");
    expect(intents.get("intent_stale")?.providerCustomerId).toBe("ctm_lost");
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
    expect(cancelRequests).toEqual([]);
    expect(providerCalls).toEqual(["findAttempt:creating_lost", "bind:ctm_lost", "get:txn_lost"]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("parks a rejected mismatched draft after a payment race and allows replacement once the provider subscription is canceled", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_mismatch",
      providerCustomerId: "ctm_mismatch",
      status: "creating",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const transactions: Record<string, CheckoutTransaction | null> = {
      txn_mismatch: {
        status: "ready",
        url: null,
        providerSubscriptionId: null,
        providerCustomerId: "ctm_mismatch",
      },
    };
    const { controller, checkoutRequests, cancelRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
      attemptTransactions: {
        creating_mismatch: {
          providerTransactionId: "txn_mismatch",
          status: "ready",
          providerCustomerId: "ctm_mismatch",
          providerSubscriptionId: null,
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      transactions,
      transactionDetails: {
        txn_mismatch: {
          status: "paid",
          providerCustomerId: "ctm_mismatch",
          providerSubscriptionId: "sub_mismatch",
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      cancelTransaction: () => {
        transactions.txn_mismatch = {
          status: "paid",
          url: null,
          providerSubscriptionId: "sub_mismatch",
          providerCustomerId: "ctm_mismatch",
        };
      },
      subscriptionSnapshots: {
        sub_mismatch: snapshot({
          providerSubscriptionId: "sub_mismatch",
          providerCustomerId: "ctm_mismatch",
          organizationId: null,
          status: "canceled",
        }),
      },
    });

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });

    const intent = intents.get("intent_stale");
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.status).not.toBe("completed");
    expect(intent?.providerTransactionId).toBe("txn_mismatch");
    expect(intent?.providerCustomerId).toBe("ctm_mismatch");
    expect(intent?.providerSubscriptionId).toBe("sub_mismatch");
    expect(cancelRequests).toEqual(["txn_mismatch"]);
    expect(checkoutRequests).toHaveLength(1);
    expect(providerCalls).toEqual([
      "findAttempt:creating_mismatch",
      "bind:ctm_mismatch",
      "get:txn_mismatch",
      "cancel:txn_mismatch",
      "get:txn_mismatch",
      "getDetails:txn_mismatch",
      "get:txn_mismatch",
      "create",
    ]);
    expect(sent).toEqual([
      {
        condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it.each([
    ["no stored subscription link", null, undefined, { status: 502 }],
    ["an unknown subscription", "sub_q", null, { status: 502 }],
    ["a live subscription", "sub_q", "active", { code: "SUBSCRIPTION_EXISTS" }],
  ] as const)(
    "holds replacement checkout for a quarantined payment whose transaction is missing with %s",
    async (_label, providerSubscriptionId, status, rejection) => {
      const { controller, checkoutRequests } = setup(null, {
        intents: [openIntent({ status: CHECKOUT_INTENT_OPERATOR_STATE, providerSubscriptionId })],
        transactions: { txn_open: null },
        subscriptionLifecycles:
          status === undefined || status === null
            ? {}
            : { sub_q: { providerSubscriptionId: "sub_q", status, occurredAt: clockNow() } },
      });

      await expect(controller.createCheckoutSession(request)).rejects.toMatchObject(rejection);
      expect(checkoutRequests).toEqual([]);
    },
  );

  it.each([
    ["a confirmed canceled linked subscription", { status: CHECKOUT_INTENT_OPERATOR_STATE, providerSubscriptionId: "sub_q" }],
    ["an ordinary unpaid intent", {}],
  ])("allows checkout past a missing transaction for %s", async (_label, over) => {
    const { controller, checkoutRequests } = setup(null, {
      intents: [openIntent(over)],
      transactions: { txn_open: null },
      subscriptionLifecycles: { sub_q: { providerSubscriptionId: "sub_q", status: "canceled", occurredAt: clockNow() } },
    });

    await controller.createCheckoutSession(request);

    expect(checkoutRequests).toHaveLength(1);
  });

  it.each([
    ["active", false],
    ["canceled", true],
  ] as const)("holds or releases checkout for a refused payment whose subscription is %s", async (status, released) => {
    const { controller, checkoutRequests } = setup(null, {
      intents: [openIntent({ status: CHECKOUT_INTENT_REFUSED_STATE, providerSubscriptionId: "sub_q" })],
      transactions: { txn_open: { status: "completed", url: null, providerSubscriptionId: "sub_q" } },
      subscriptionLifecycles: { sub_q: { providerSubscriptionId: "sub_q", status, occurredAt: clockNow() } },
    });

    const session = controller.createCheckoutSession(request);
    if (released) {
      await session;
    } else {
      await expect(session).rejects.toMatchObject({ code: "SUBSCRIPTION_EXISTS" });
    }
    expect(checkoutRequests).toHaveLength(released ? 1 : 0);
  });

  it("holds replacement checkout for a completed payment whose transaction is missing", async () => {
    const { controller, checkoutRequests } = setup(null, {
      intents: [completedIntent({ providerSubscriptionId: null })],
      transactions: { txn_completed: null },
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({ status: 502 });
    expect(checkoutRequests).toEqual([]);
  });

  it("ignores a historical subscription witness intent after the replacement is canceled", async () => {
    const { controller, checkoutRequests } = setup(
      {
        provider: "paddle",
        status: "canceled",
        providerSubscriptionId: "sub_new",
        providerCustomerId: "ctm_checkout",
      },
      {
        intents: [completedIntent({
          providerTransactionId: "legacy-subscription:sub_old",
          providerSubscriptionId: "sub_old",
          providerCustomerId: "ctm_checkout",
        })],
      },
    );

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(checkoutRequests).toHaveLength(1);
  });

  it("uses the raw subscription lifecycle for an unmappable parked mismatch and allows replacement once canceled", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_unmappable",
      providerCustomerId: "ctm_unmappable",
      status: "creating",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const transactions: Record<string, CheckoutTransaction | null> = {
      txn_unmappable: {
        status: "ready",
        url: null,
        providerSubscriptionId: null,
        providerCustomerId: "ctm_unmappable",
      },
    };
    const subscriptionLifecycles: Record<string, SubscriptionLifecycle | null> = {
      sub_unmappable: {
        providerSubscriptionId: "sub_unmappable",
        status: "active",
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      },
    };
    const { controller, checkoutRequests, cancelRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
      attemptTransactions: {
        creating_unmappable: {
          providerTransactionId: "txn_unmappable",
          status: "ready",
          providerCustomerId: "ctm_unmappable",
          providerSubscriptionId: null,
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      transactions,
      transactionDetails: {
        txn_unmappable: {
          status: "paid",
          providerCustomerId: "ctm_unmappable",
          providerSubscriptionId: "sub_unmappable",
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      cancelTransaction: () => {
        transactions.txn_unmappable = {
          status: "paid",
          url: null,
          providerSubscriptionId: "sub_unmappable",
          providerCustomerId: "ctm_unmappable",
        };
      },
      subscriptionLifecycles,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    const intent = intents.get("intent_stale");
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(intent?.providerTransactionId).toBe("txn_unmappable");
    expect(intent?.providerSubscriptionId).toBe("sub_unmappable");
    expect(cancelRequests).toEqual(["txn_unmappable"]);
    expect(checkoutRequests).toEqual([]);
    expect(providerCalls.filter((call) => call === "lifecycle:sub_unmappable")).toHaveLength(1);
    expect(sent).toContainEqual({
      condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
      subjectId: "intent_stale",
      details: { organizationId: "org_1" },
    });

    subscriptionLifecycles.sub_unmappable = {
      providerSubscriptionId: "sub_unmappable",
      status: "canceled",
      occurredAt: new Date("2026-01-15T00:00:00Z"),
    };

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(intent?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(checkoutRequests).toHaveLength(1);
    expect(providerCalls.filter((call) => call === "lifecycle:sub_unmappable")).toHaveLength(2);
  });

  it("refuses replacement while an operator-review intent still names a live provider subscription", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_live",
      providerCustomerId: "ctm_live",
      status: "creating",
      transactionDispatched: true,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      expectedItems: [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }],
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const transactions: Record<string, CheckoutTransaction | null> = {
      txn_live: {
        status: "ready",
        url: null,
        providerSubscriptionId: null,
        providerCustomerId: "ctm_live",
      },
    };
    const { controller, checkoutRequests, intents } = setup(null, {
      intents: [staleAttempt],
      attemptTransactions: {
        creating_live: {
          providerTransactionId: "txn_live",
          status: "ready",
          providerCustomerId: "ctm_live",
          providerSubscriptionId: null,
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      transactions,
      transactionDetails: {
        txn_live: {
          status: "paid",
          providerCustomerId: "ctm_live",
          providerSubscriptionId: "sub_live",
          origin: "api",
          items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        },
      },
      cancelTransaction: () => {
        transactions.txn_live = {
          status: "paid",
          url: null,
          providerSubscriptionId: "sub_live",
          providerCustomerId: "ctm_live",
        };
      },
      subscriptionSnapshots: {
        sub_live: snapshot({
          providerSubscriptionId: "sub_live",
          providerCustomerId: "ctm_live",
          organizationId: null,
          status: "active",
        }),
      },
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    expect(intents.get("intent_stale")?.status).toBe(CHECKOUT_INTENT_OPERATOR_STATE);
    expect(checkoutRequests).toEqual([]);
  });

  it("keeps a stale dispatched attempt reserved when the provider transaction lookup is empty", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_stale",
      providerCustomerId: "ctm_stale",
      status: "creating",
      transactionDispatched: true,
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const { controller, checkoutRequests, attemptRequests, cancelRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
      attemptTransactions: { creating_stale: null },
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(intents.get("intent_stale")?.status).toBe("creating");
    expect(intents.get("intent_stale")?.transactionSendRefused).toBe(false);
    expect(checkoutRequests).toEqual([]);
    expect(attemptRequests).toEqual([]);
    expect(cancelRequests).toEqual([]);
    expect(providerCalls).toEqual(["findAttempt:creating_stale"]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("closes a stale refused attempt without calling Paddle, then retries checkout", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_refused",
      providerCustomerId: "ctm_refused",
      status: "creating",
      transactionDispatched: true,
      transactionSendRefused: true,
      sendDeadlineAt: new Date(clockNow().getTime() - 1_000),
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const { controller, checkoutRequests, attemptRequests, cancelRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
    });

    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(intents.get("intent_stale")?.status).toBe("closed");
    expect(checkoutRequests).toHaveLength(1);
    expect(attemptRequests).toHaveLength(1);
    expect(attemptRequests[0]?.status).toBe("creating");
    expect(cancelRequests).toEqual([]);
    expect(providerCalls).toEqual(["create"]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("blocks retry when a stale creating attempt cannot be reconciled and alerts", async () => {
    const staleAttempt = openIntent({
      id: "intent_stale",
      providerTransactionId: "creating_lost",
      providerCustomerId: "ctm_lost",
      status: "creating",
      transactionDispatched: true,
      createdAt: new Date(clockNow().getTime() - 25 * 60 * 60 * 1000),
    });
    const { controller, checkoutRequests, attemptRequests, intents, providerCalls, sent } = setup(null, {
      intents: [staleAttempt],
      failAttemptLookup: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(intents.get("intent_stale")?.status).toBe("creating");
    expect(checkoutRequests).toEqual([]);
    expect(attemptRequests).toEqual([]);
    expect(providerCalls).toEqual(["findAttempt:creating_lost"]);
    expect(sent).toEqual([
      {
        condition: "checkout.creating_expired",
        subjectId: "intent_stale",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("does not call the provider when persisting the attempt fails", async () => {
    const { controller, attemptRequests, checkoutRequests, providerCalls } = setup(null, {
      failAttempt: true,
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(attemptRequests).toHaveLength(1);
    expect(checkoutRequests).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it("keeps an ambiguous creating attempt and returns no checkout link", async () => {
    const { controller, checkoutRequests, intents } = setup(null, { failCheckout: true });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    const attempts = [...intents.values()].filter((intent) => intent.status === "creating");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].providerTransactionId).toMatch(/^creating_/);
  });

  it("removes the creating attempt when the provider definitely rejects the create", async () => {
    const rejected = Object.assign(new Error("rejected"), { status: 400 });
    const { controller, checkoutRequests, intents } = setup(null, { checkoutError: rejected });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect([...intents.values()].filter((intent) => intent.status === "creating")).toHaveLength(0);
  });

  it("does not start a second create while a fresh creating attempt exists", async () => {
    const { controller, attemptRequests, checkoutRequests, providerCalls } = setup(null, {
      intents: [
        openIntent({
          id: "intent_creating",
          providerTransactionId: "creating_existing",
          status: "creating",
          createdAt: clockNow(),
        }),
      ],
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(attemptRequests).toEqual([]);
    expect(checkoutRequests).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it("never sends a creating placeholder through checkout reuse or cancellation", async () => {
    const creating = openIntent({
      id: "intent_creating",
      providerTransactionId: "creating_placeholder",
      status: "creating",
    });
    const reuse = setup(null, {
      intents: [creating],
      transactions: { creating_placeholder: ready },
    });
    await expect(reuse.controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(reuse.providerCalls).toEqual([]);
    expect(reuse.cancelRequests).toEqual([]);

    const cancel = setup(null, { intents: [creating] });
    await expect(cancel.controller.cancelCheckoutSession({ headers: {} })).resolves.toBeUndefined();
    expect(cancel.providerCalls).toEqual([]);
    expect(cancel.cancelRequests).toEqual([]);
  });

  it("does not call the provider when artifacts are already claimed for purge", async () => {
    const { controller, checkoutRequests, providerCalls } = setup(null, { purgeClaimed: true });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it("refuses the checkout link and discards the provider transaction when purge claims artifacts", async () => {
    const { controller, checkoutRequests, cancelRequests } = setup(null, {
      duringCreate: ({ claimArtifacts }) => claimArtifacts(),
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect(cancelRequests).toEqual(["txn_checkout"]);
  });

  it("discards a reused checkout when artifacts are claimed for purge", async () => {
    const { controller, cancelRequests, providerCalls } = setup(null, {
      intents: [openIntent()],
      transactions: {
        txn_open: { status: "ready", url: "https://example.com/reused", providerSubscriptionId: null },
      },
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_open",
        source: "server_checkout",
      }],
      purgeClaimed: true,
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(providerCalls).toEqual(["get:txn_open", "bind:ctm_open", "cancel:txn_open"]);
    expect(cancelRequests).toEqual(["txn_open"]);
  });

  const ready = {
    status: "ready",
    url: "https://example.com/reused",
    providerSubscriptionId: null,
    providerCustomerId: "ctm_open",
  };

  it("refuses to report a cancellation once a subscription exists", async () => {
    // The leftover open intent shows the refusal comes before any provider call.
    const settled = setup(
      { provider: "paddle", status: "active" },
      { intents: [completedIntent(), openIntent({ id: "intent_2" })], transactions: { txn_open: ready } },
    );
    await expect(settled.controller.cancelCheckoutSession({ headers: {} })).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    expect(settled.providerCalls).toEqual([]);
  });

  it("rechecks for a subscription when the cancellation commits", async () => {
    const { controller, intents } = setup(null, {
      intents: [openIntent()],
      transactions: { txn_open: ready },
      duringCancel: (setRow) => setRow({ provider: "paddle", status: "active" }),
    });
    await expect(controller.cancelCheckoutSession({ headers: {} })).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    expect(intents.get("intent_1")?.status).toBe("closed");
  });

  it.each([
    ["billed", 409, "SUBSCRIPTION_EXISTS"],
    ["past_due", 502, "PROVIDER_ERROR"],
  ])("never sends a cancel for a %s transaction", async (status, httpStatus, code) => {
    const { controller, cancelRequests } = setup(null, {
      intents: [openIntent()],
      transactions: { txn_open: { ...ready, status } },
    });
    await expect(controller.cancelCheckoutSession({ headers: {} })).rejects.toMatchObject({
      status: httpStatus,
      code,
    });
    expect(cancelRequests).toEqual([]);
  });

  it("replaces a checkout that is about to expire instead of reusing it", async () => {
    const hoursOld = (hours: number) => new Date(new FixedClock().current.getTime() - hours * 60 * 60 * 1000);
    const old = setup(null, {
      intents: [openIntent({ createdAt: hoursOld(23) })],
      transactions: { txn_open: ready },
    });
    await expect(old.controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(old.cancelRequests).toEqual(["txn_open"]);
    expect(old.intents.get("intent_1")?.status).toBe("closed");

    const recent = setup(null, {
      intents: [openIntent({ createdAt: hoursOld(22) })],
      transactions: { txn_open: ready },
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_open",
        source: "server_checkout",
      }],
    });
    await expect(recent.controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/reused",
    });
    expect(recent.cancelRequests).toEqual([]);
  });

  it.each([
    ["closing after a failed checkout", { transactions: { txn_open: null }, failCheckout: true }],
    ["reusing a checkout", { transactions: { txn_open: ready } }],
  ])("reports a provider error when the database fails while %s", async (_name, options) => {
    const { controller } = setup(null, {
      ...options,
      intents: [openIntent()],
      failCommit: true,
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_open",
        source: "server_checkout",
      }],
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
  });

  it("reports a provider error when the database fails while canceling", async () => {
    const { controller } = setup(null, {
      intents: [openIntent()],
      transactions: { txn_open: ready },
      failCommit: true,
    });
    await expect(controller.cancelCheckoutSession({ headers: {} })).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
  });

  it("discards its transaction when a subscription appears during the provider call", async () => {
    const { controller, intentRequests, cancelRequests } = setup(null, {
      duringCreate: ({ setRow }) => setRow({ provider: "paddle", status: "active" }),
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    expect(intentRequests).toEqual([]);
    expect(cancelRequests).toEqual(["txn_checkout"]);
  });

  it("returns the other checkout and discards its own when a second intent appears", async () => {
    const { controller, intentRequests, cancelRequests, checkoutRequests } = setup(null, {
      duringCreate: ({ addIntent }) => addIntent(openIntent({ id: "intent_other", providerTransactionId: "txn_other" })),
      transactions: {
        txn_other: { status: "ready", url: "https://example.com/other", providerSubscriptionId: null },
      },
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_open",
        source: "server_checkout",
      }],
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({ url: "https://example.com/other" });
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toEqual([]);
    expect(cancelRequests).toEqual(["txn_checkout"]);
  });

  it("rechecks seats at commit and discards the transaction", async () => {
    const { controller, intentRequests, cancelRequests } = setup(null, {
      duringCreate: ({ fillSeats }) => fillSeats(11),
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "LIMIT_REACHED",
    });
    expect(intentRequests).toEqual([]);
    expect(cancelRequests).toEqual(["txn_checkout"]);
  });

  it("discards the transaction when its intent cannot be stored", async () => {
    const { controller, cancelRequests } = setup(null, { failIntent: true });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(cancelRequests).toEqual(["txn_checkout"]);
  });

  it("refuses checkout when the existing provider subscription is paused", async () => {
    const { controller, checkoutRequests, intentRequests } = setup({ provider: "paddle", status: "paused" });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
      message: "The organization already has an active subscription.",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
  });

  it("allows checkout to replace a canceled subscription and stores the intent first", async () => {
    const { controller, checkoutRequests, intentRequests } = setup({ provider: "paddle", status: "canceled" });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({ url: "https://example.com/checkout" });
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toEqual([
      {
        organizationId: "org_1",
        provider: "paddle",
        providerTransactionId: "txn_checkout",
        providerCustomerId: "ctm_checkout",
        plan: "team",
        interval: "month",
        extraSeats: 0,
        expectedItems: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        status: "open",
      },
    ]);
  });

  it("allows checkout when the existing subscription is a grant", async () => {
    const { controller, checkoutRequests, intentRequests } = setup({ provider: "grant", status: "active" });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({ url: "https://example.com/checkout" });
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toHaveLength(1);
  });

  it("reads open, completed and operator-review intents together in one query", async () => {
    const { controller, intentQueries } = setup(null, {
      intents: [completedIntent(), openIntent()],
      subscriptionSnapshots: {
        sub_bound: snapshot({ providerSubscriptionId: "sub_bound", status: "canceled" }),
      },
      transactions: {
        txn_open: { status: "ready", url: "https://example.com/reused", providerSubscriptionId: null },
      },
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_open",
        source: "server_checkout",
      }],
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/reused",
    });
    // Once before provider calls, once for stale attempts, and once again under the lock.
    const query = {
      organizationId: "org_1",
      provider: "paddle",
      status: ["open", "completed", CHECKOUT_INTENT_OPERATOR_STATE, CHECKOUT_INTENT_REFUSED_STATE],
    };
    expect(intentQueries).toEqual([
      query,
      { organizationId: "org_1", provider: "paddle", status: ["creating"] },
      query,
    ]);
  });

  it("returns a provider error without a url when storing the intent fails", async () => {
    const { controller, checkoutRequests, intentRequests } = setup(null, { failIntent: true });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toHaveLength(1);
  });

  it.each(["server_checkout", "checkout_recovery"])(
    "reuses the url from an open payable checkout intent with %s ownership",
    async (source) => {
    const { controller, checkoutRequests, intentRequests, intents } = setup(null, {
      intents: [openIntent()],
      transactions: {
        txn_open: { status: "ready", url: "https://example.com/reused", providerSubscriptionId: null },
      },
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_open",
        source,
      }],
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/reused",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
    expect(intents.get("intent_1")?.status).toBe("open");
    },
  );

  it("passes only uniquely attributable subscription and intent customers into checkout", async () => {
    const { controller, checkoutRequests, sent } = setup(
      {
        provider: "paddle",
        status: "canceled",
        providerSubscriptionId: "sub_old",
        providerCustomerId: "ctm_subscription",
      },
      {
        intents: [
          openIntent({
            id: "intent_intent",
            providerTransactionId: "txn_intent",
            providerCustomerId: "ctm_intent",
            status: "closed",
          }),
          openIntent({
            id: "intent_shared",
            providerTransactionId: "txn_shared",
            providerCustomerId: "ctm_shared",
            status: "closed",
          }),
          openIntent({
            id: "intent_other",
            organizationId: "org_other",
            providerTransactionId: "txn_other",
            providerCustomerId: "ctm_shared",
            status: "closed",
          }),
        ],
        otherSubscriptions: [
          {
            organizationId: "org_other",
            provider: "paddle",
            providerCustomerId: "ctm_shared",
          },
        ],
      },
    );
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(checkoutRequests).toHaveLength(1);
    const input = checkoutRequests[0] as { attributableCustomerIds?: readonly string[] };
    expect(input.attributableCustomerIds).toEqual(
      expect.arrayContaining(["ctm_subscription", "ctm_intent"]),
    );
    expect(input.attributableCustomerIds).not.toContain("ctm_shared");
    expect(sent).toEqual([]);
  });

  it("refuses a legacy customer shared with another organization and alerts", async () => {
    const conflict = Object.assign(new Error("conflict"), {
      status: 409,
      code: "customer_email_conflict",
    });
    const { controller, checkoutRequests, sent } = setup(
      {
        provider: "paddle",
        status: "canceled",
        providerCustomerId: "ctm_shared",
      },
      {
        otherSubscriptions: [
          {
            organizationId: "org_other",
            provider: "paddle",
            providerCustomerId: "ctm_shared",
          },
        ],
        checkoutError: conflict,
      },
    );
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect((checkoutRequests[0] as { attributableCustomerIds?: readonly string[] }).attributableCustomerIds)
      .toEqual([]);
    expect(sent).toEqual([
      {
        condition: "billing.customer_binding_conflict",
        subjectId: "org_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("does not reopen an open intent whose customer is bound to another organization", async () => {
    const { controller, checkoutRequests, cancelRequests, intents, sent } = setup(null, {
      intents: [openIntent({ providerCustomerId: "ctm_foreign" })],
      transactions: {
        txn_open: {
          ...ready,
          url: "https://example.com/reused",
          providerCustomerId: "ctm_foreign",
        },
      },
      customerBindings: {
        ctm_foreign: {
          status: "foreign",
          providerCustomerId: "ctm_foreign",
          taggedOrganizationId: "org_other",
        },
      },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(cancelRequests).toEqual(["txn_open"]);
    expect(intents.get("intent_1")?.status).toBe("closed");
    expect(checkoutRequests).toHaveLength(1);
    expect(sent).toEqual([
      {
        condition: "billing.customer_binding_conflict",
        subjectId: "org_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("does not reopen an open intent when the customer binding is ambiguous", async () => {
    const { controller, cancelRequests, intents, sent } = setup(null, {
      intents: [openIntent({ providerCustomerId: "ctm_ambiguous" })],
      transactions: {
        txn_open: {
          ...ready,
          url: "https://example.com/reused",
          providerCustomerId: "ctm_ambiguous",
        },
      },
      customerBindings: {
        ctm_ambiguous: {
          status: "ambiguous",
          providerCustomerId: "ctm_ambiguous",
          taggedOrganizationId: null,
        },
      },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(cancelRequests).toEqual(["txn_open"]);
    expect(intents.get("intent_1")?.status).toBe("closed");
    expect(sent).toEqual([
      {
        condition: "billing.customer_binding_conflict",
        subjectId: "org_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("does not reopen an open intent when the transaction customer differs from the intent customer", async () => {
    const { controller, cancelRequests, sent } = setup(null, {
      intents: [openIntent({ providerCustomerId: "ctm_intent" })],
      transactions: {
        txn_open: {
          ...ready,
          url: "https://example.com/reused",
          providerCustomerId: "ctm_transaction",
        },
      },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(cancelRequests).toEqual(["txn_open"]);
    expect(sent).toEqual([
      {
        condition: "billing.customer_binding_conflict",
        subjectId: "org_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("reopens a legacy intent whose customer is uniquely attributable", async () => {
    const { controller, cancelRequests, checkoutRequests, sent } = setup(
      {
        provider: "paddle",
        status: "canceled",
        providerCustomerId: "ctm_legacy",
      },
      {
        intents: [openIntent({ providerCustomerId: null })],
        transactions: {
          txn_open: {
            ...ready,
            url: "https://example.com/reused",
            providerCustomerId: "ctm_legacy",
          },
        },
        ownerships: [{
          organizationId: "org_1",
          provider: "paddle",
          providerCustomerId: "ctm_legacy",
          source: "operator_review",
        }],
      },
    );
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/reused",
    });
    expect(cancelRequests).toEqual([]);
    expect(checkoutRequests).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("reopens an open intent unchanged when its customer is tagged for this organization", async () => {
    const { controller, cancelRequests, checkoutRequests, intents, sent } = setup(null, {
      intents: [openIntent({ providerCustomerId: "ctm_bound" })],
      transactions: {
        txn_open: {
          ...ready,
          url: "https://example.com/reused",
          providerCustomerId: "ctm_bound",
        },
      },
      ownerships: [{
        organizationId: "org_1",
        provider: "paddle",
        providerCustomerId: "ctm_bound",
        source: "server_checkout",
      }],
      customerBindings: {
        ctm_bound: {
          status: "bound",
          providerCustomerId: "ctm_bound",
          taggedOrganizationId: "org_1",
        },
      },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/reused",
    });
    expect(cancelRequests).toEqual([]);
    expect(checkoutRequests).toEqual([]);
    expect(intents.get("intent_1")?.status).toBe("open");
    expect(sent).toEqual([]);
  });

  it("refuses to reopen an unowned draft before payment", async () => {
    const { controller, cancelRequests, checkoutRequests, intents } = setup(null, {
      intents: [openIntent({ providerCustomerId: "ctm_unowned" })],
      transactions: {
        txn_open: {
          ...ready,
          url: "https://example.com/reused",
          providerCustomerId: "ctm_unowned",
        },
      },
      customerBindings: {
        ctm_unowned: {
          status: "bound",
          providerCustomerId: "ctm_unowned",
          taggedOrganizationId: "org_1",
        },
      },
    });

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "BILLING_CUSTOMER_HISTORY_UNVERIFIED",
    });
    expect(cancelRequests).toEqual([]);
    expect(checkoutRequests).toEqual([]);
    expect(intents.get("intent_1")?.status).toBe("open");
  });

  it.each(["paid", "completed", "billed"])(
    "returns 409 when the open checkout transaction is %s",
    async (status) => {
      const { controller, checkoutRequests, intentRequests, intents } = setup(null, {
        intents: [openIntent()],
        transactions: {
          txn_open: { status, url: "https://example.com/checkout", providerSubscriptionId: "sub_1" },
        },
      });
      await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
        status: 409,
        code: "SUBSCRIPTION_EXISTS",
        message: "The organization already has an active subscription.",
      });
      expect(checkoutRequests).toEqual([]);
      expect(intentRequests).toEqual([]);
      expect(intents.get("intent_1")?.status).toBe("open");
    },
  );

  it("closes a canceled transaction intent and creates a new checkout", async () => {
    const { controller, checkoutRequests, intentRequests, intents } = setup(null, {
      intents: [openIntent()],
      transactions: {
        txn_open: { status: "canceled", url: null, providerSubscriptionId: null },
      },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(intents.get("intent_1")?.status).toBe("closed");
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toEqual([
      {
        organizationId: "org_1",
        provider: "paddle",
        providerTransactionId: "txn_checkout",
        providerCustomerId: "ctm_checkout",
        plan: "team",
        interval: "month",
        extraSeats: 0,
        expectedItems: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
        status: "open",
      },
    ]);
  });

  it("closes a missing transaction intent and creates a new checkout", async () => {
    const { controller, checkoutRequests, intents } = setup(null, {
      intents: [openIntent()],
      transactions: { txn_open: null },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(intents.get("intent_1")?.status).toBe("closed");
    expect(checkoutRequests).toHaveLength(1);
  });

  it("cancels and closes a different payable checkout before creating a replacement", async () => {
    const { controller, checkoutRequests, intentRequests, intents, cancelRequests, providerCalls } =
      setup(null, {
        intents: [openIntent({ plan: "standard" })],
        transactions: {
          txn_open: { status: "draft", url: "https://example.com/checkout", providerSubscriptionId: null },
        },
      });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(cancelRequests).toEqual(["txn_open"]);
    expect(providerCalls).toEqual(["get:txn_open", "cancel:txn_open", "get:txn_open", "create"]);
    expect(intents.get("intent_1")?.status).toBe("closed");
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toHaveLength(1);
  });

  it("closes an open checkout intent only after confirmed cancellation", async () => {
    const { controller, intents, cancelRequests, providerCalls } = setup(null, {
      intents: [openIntent()],
      transactions: {
        txn_open: { status: "ready", url: "https://example.com/checkout", providerSubscriptionId: null },
      },
    });
    await expect(controller.cancelCheckoutSession({ headers: {} })).resolves.toBeUndefined();
    expect(cancelRequests).toEqual(["txn_open"]);
    expect(providerCalls).toEqual(["get:txn_open", "cancel:txn_open", "get:txn_open"]);
    expect(intents.get("intent_1")?.status).toBe("closed");
  });

  it("keeps an open checkout intent open when cancellation is not confirmed", async () => {
    const { controller, intents, cancelRequests, providerCalls } = setup(null, {
      intents: [openIntent()],
      transactions: {
        txn_open: { status: "ready", url: "https://example.com/checkout", providerSubscriptionId: null },
      },
      cancelTransaction: () => undefined,
    });
    await expect(controller.cancelCheckoutSession({ headers: {} })).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
    expect(cancelRequests).toEqual(["txn_open"]);
    expect(providerCalls).toEqual(["get:txn_open", "cancel:txn_open", "get:txn_open"]);
    expect(intents.get("intent_1")?.status).toBe("open");
  });

  it("rejects an invalid transaction query before reading checkout state", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { controller, intentQueries, providerCalls } = setup(null, {
      intents: [openIntent({ providerTransactionId: transactionId })],
      transactions: { [transactionId]: ready },
    });

    await expect(controller.cancelCheckoutSession({ headers: {} }, "txn_bad")).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
      message: "The checkout transaction id is invalid.",
    });
    expect(intentQueries).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it("cancels only the open intent matching the transaction id", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const otherTransactionId = "txn_abcdefghijklmnopqrstuvwxyz";
    const { controller, cancelRequests, providerCalls, intents } = setup(null, {
      intents: [
        openIntent({ id: "intent_1", providerTransactionId: transactionId }),
        openIntent({ id: "intent_2", providerTransactionId: otherTransactionId }),
      ],
      transactions: {
        [transactionId]: ready,
        [otherTransactionId]: ready,
      },
    });

    await expect(controller.cancelCheckoutSession({ headers: {} }, transactionId)).resolves.toBeUndefined();
    expect(cancelRequests).toEqual([transactionId]);
    expect(providerCalls).toEqual([
      `get:${transactionId}`,
      `cancel:${transactionId}`,
      `get:${transactionId}`,
    ]);
    expect(intents.get("intent_1")?.status).toBe("closed");
    expect(intents.get("intent_2")?.status).toBe("open");
  });

  it("refuses a transaction id that is not open in the caller's organization", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const otherTransactionId = "txn_abcdefghijklmnopqrstuvwxyz";
    const { controller, cancelRequests, providerCalls, intents } = setup(null, {
      intents: [
        openIntent({ id: "intent_1", providerTransactionId: transactionId }),
        openIntent({
          id: "intent_foreign",
          organizationId: "org_other",
          providerTransactionId: otherTransactionId,
        }),
      ],
      transactions: {
        [transactionId]: ready,
        [otherTransactionId]: ready,
      },
    });

    await expect(
      controller.cancelCheckoutSession({ headers: {} }, otherTransactionId),
    ).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
      message: "No open checkout was found for that transaction.",
    });
    expect(cancelRequests).toEqual([]);
    expect(providerCalls).toEqual([]);
    expect(intents.get("intent_1")?.status).toBe("open");
    expect(intents.get("intent_foreign")?.status).toBe("open");
  });

  it("does not cancel a targeted paid checkout", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { controller, cancelRequests } = setup(null, {
      intents: [openIntent({ providerTransactionId: transactionId })],
      transactions: { [transactionId]: { ...ready, status: "paid" } },
    });

    await expect(controller.cancelCheckoutSession({ headers: {} }, transactionId)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
    });
    expect(cancelRequests).toEqual([]);
  });

  it("returns a provider error without creating a checkout when transaction lookup fails", async () => {
    const { controller, checkoutRequests, intentRequests, intents } = setup(null, {
      intents: [openIntent()],
      failTransactionLookup: true,
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
    expect(intents.get("intent_1")?.status).toBe("open");
  });

  it("returns 409 when a completed bound intent has a live provider subscription and no local row", async () => {
    const { controller, checkoutRequests, intentRequests } = setup(null, {
      intents: [completedIntent()],
      subscriptionSnapshots: {
        sub_bound: snapshot({ providerSubscriptionId: "sub_bound", status: "active" }),
      },
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
      message: "The organization already has an active subscription.",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
  });

  it("allows checkout when a completed bound intent's provider subscription is canceled", async () => {
    const { controller, checkoutRequests, intentRequests } = setup(null, {
      intents: [completedIntent()],
      subscriptionSnapshots: {
        sub_bound: snapshot({ providerSubscriptionId: "sub_bound", status: "canceled" }),
      },
    });
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({
      url: "https://example.com/checkout",
    });
    expect(checkoutRequests).toHaveLength(1);
    expect(intentRequests).toHaveLength(1);
  });

  it("returns a provider error without creating a checkout when a completed bound intent lookup fails", async () => {
    const { controller, checkoutRequests, intentRequests } = setup(null, {
      intents: [completedIntent()],
      failSubscriptionLookup: true,
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
  });

  it("returns a provider error when a completed bound intent's subscription is missing at the provider", async () => {
    const { controller, checkoutRequests, intentRequests } = setup(null, {
      intents: [completedIntent()],
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
  });

  it("returns 409 when a completed intent without a binding has a paid transaction", async () => {
    const { controller, checkoutRequests, intentRequests } = setup(null, {
      intents: [completedIntent({ providerSubscriptionId: null })],
      transactions: {
        txn_completed: { status: "paid", url: "https://example.com/checkout", providerSubscriptionId: "sub_bound" },
      },
    });
    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      status: 409,
      code: "SUBSCRIPTION_EXISTS",
      message: "The organization already has an active subscription.",
    });
    expect(checkoutRequests).toEqual([]);
    expect(intentRequests).toEqual([]);
  });
});

describe("BillingController.changeSubscription", () => {
  type Row = {
    organizationId: string;
    provider: string;
    providerSubscriptionId: string | null;
    providerCustomerId: string | null;
    plan: string;
    extraSeats: number;
    pendingOperationId?: string | null;
    pendingDispatchDeadlineAt?: Date | null;
    pendingDispatchMayHaveSent?: boolean;
    pendingSettledAt?: Date | null;
    pendingSeatLimit: number | null;
    pendingSeatLimitAt: Date | null;
    pendingPlan?: string | null;
    pendingInterval?: string | null;
    pendingExtraSeats?: number | null;
  };

  type SetupContext = {
    controller: BillingController;
    billingService: BillingService;
    subscriptions: Map<string, Row>;
    clock: FixedClock;
  };

  function setup(options: {
    row: Row;
    lockedRow?: Row;
    used?: number;
    changeError?: unknown;
    subscriptionSnapshot?: SubscriptionSnapshot | null;
    subscriptionError?: unknown;
    now?: Date;
    duringChangePlan?: (context: SetupContext) => Promise<void> | void;
    duringDispatch?: (context: SetupContext) => Promise<void> | void;
    duringGetSubscription?: (context: SetupContext) => Promise<void> | void;
  }) {
    const requests: unknown[] = [];
    const changeOptionsRequests: unknown[] = [];
    const lockQueries: string[] = [];
    // Every stored row has a provider revision; these are older than the provider snapshots below.
    const stored = {
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
      pendingOperationId: options.row.pendingSeatLimit != null ? "pending_op" : null,
      pendingSettledAt: null,
      ...options.row,
    };
    const subscriptions = new Map<string, Row>([["org_1", stored]]);
    const actor = {
      via: "session",
      sessionId: "session_1",
      organizationStatus: "ready",
      apiKey: null,
      membershipId: "member_1",
      organization: { id: "org_1" },
    } as unknown as ActorWithOrganization;
    const actors = {
      hasCredentialHeader: () => false,
      requireOrganizationActor: async () => actor,
    } as unknown as ActorService;
    const rawPrisma = {
      organization: {
        findUnique: async () => ({ id: "org_1" }),
      },
      billingCustomerOwnership: {
        findMany: async () => [],
        findUnique: async () => null,
        count: async () => 0,
      },
      billingVerifiedHistory: {
        findMany: async () => [],
        findUnique: async () => null,
        count: async () => 0,
      },
      billingCheckoutIntent: {
        findUnique: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => ({ id: "legacy-intent", ...data }),
      },
      billingEvent: {
        findUnique: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => ({
          id: "event_1",
          ...data,
        }),
        update: async () => ({ id: "event_1" }),
        updateMany: async () => ({ count: 1 }),
      },
      member: {
        findUnique: async () => ({ role: "owner", user: { email: "owner@example.com" } }),
      },
      subscription: {
        findUnique: async ({ where }: { where: { organizationId: string } }) =>
          subscriptions.get(where.organizationId) ?? null,
        update: async ({ where, data }: { where: { organizationId: string }; data: Partial<Row> }) => {
          const row = subscriptions.get(where.organizationId);
          if (!row) throw new Error("subscription not found");
          Object.assign(row, data);
          return row;
        },
        upsert: async ({ where, update }: { where: { organizationId: string }; update: Partial<Row> }) => {
          const row = subscriptions.get(where.organizationId);
          if (!row) throw new Error("subscription not found");
          Object.assign(row, update);
          return row;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<Row>;
        }) => {
          const organizationId = where.organizationId as string;
          const row = subscriptions.get(organizationId);
          if (
            row &&
            matchesSubscriptionWhere(
              row as unknown as Record<string, unknown>,
              where,
            )
          ) {
            Object.assign(row, data);
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        if (sql.includes("FOR UPDATE")) {
          lockQueries.push(sql);
          if (options.lockedRow !== undefined) subscriptions.set("org_1", options.lockedRow);
          return [{ id: "org_1" }];
        }
        return [{ members: options.used ?? 0, pending: 0 }];
      },
      $executeRaw: async () => 0,
      $transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => callback(rawPrisma),
    };
    const provider = {
      name: "paddle",
      async changePlan(input: unknown): Promise<void> {
        requests.push(input);
      },
      async getSubscription(): Promise<SubscriptionSnapshot | null> {
        return options.subscriptionSnapshot ?? null;
      },
    };
    const clock = new FixedClock();
    if (options.now !== undefined) clock.current = options.now;
    const prisma = rawPrisma as unknown as PrismaService;
    const billingService = new BillingService(
      prisma,
      clock,
      { send: async () => true } as unknown as BillingAlerts,
      provider as unknown as BillingProvider,
    );
    const controller = new BillingController(
      actors,
      prisma,
      provider as unknown as BillingProvider,
      clock,
      billingService,
    );
    const context: SetupContext = { controller, billingService, subscriptions, clock };
    provider.changePlan = async (
      input: unknown,
      changeOptions?: {
        onDispatch?: () => Promise<void>;
        deadline?: number;
        operationId?: string;
      },
    ): Promise<void> => {
      await options.duringDispatch?.(context);
      await changeOptions?.onDispatch?.();
      changeOptionsRequests.push(changeOptions);
      requests.push(input);
      await options.duringChangePlan?.(context);
      if (options.changeError !== undefined) throw options.changeError;
    };
    provider.getSubscription = async (): Promise<SubscriptionSnapshot | null> => {
      if (options.subscriptionError !== undefined) throw options.subscriptionError;
      await options.duringGetSubscription?.(context);
      if (options.subscriptionSnapshot !== undefined) return options.subscriptionSnapshot;
      // By default the provider shows the stored terms, older than the row so nothing is rewritten.
      const row = subscriptions.get("org_1")!;
      return snapshot({
        plan: row.plan,
        extraSeats: row.extraSeats,
        occurredAt: new Date("2025-12-01T00:00:00Z"),
      });
    };
    return { controller, billingService, requests, subscriptions, lockQueries, clock, changeOptionsRequests };
  }

  const request = {
    headers: { "content-type": "application/json", "content-length": "47" },
    body: { plan: "standard", interval: "month", extraSeats: 0 },
  };

  it("stores a pending lower limit under the organization lock before changing the plan", async () => {
    const { controller, requests, subscriptions, lockQueries } = setup({
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });
    await expect(controller.changeSubscription(request)).resolves.toEqual({ status: "pending" });
    // One lock applies the provider read, one writes the marker.
    expect(lockQueries).toHaveLength(2);
    expect(lockQueries[0]).toContain("FOR UPDATE");
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    expect(requests).toEqual([
      {
        providerSubscriptionId: "sub_1",
        plan: "standard",
        interval: "month",
        extraSeats: 0,
      },
    ]);
  });

  it("records a pending seat limit for an upgrade", async () => {
    const { controller, requests, subscriptions } = setup({
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "standard",
        extraSeats: 0,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });
    await expect(
      controller.changeSubscription({
        ...request,
        body: { plan: "team", interval: "month", extraSeats: 5 },
      }),
    ).resolves.toEqual({ status: "pending" });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 5,
    });
    expect(requests).toEqual([
      {
        providerSubscriptionId: "sub_1",
        plan: "team",
        interval: "month",
        extraSeats: 5,
      },
    ]);
  });

  it.each([
    ["another subscription", { providerSubscriptionId: "sub_2" }],
    ["other terms", { plan: "standard", extraSeats: 3 }],
  ])("re-reads the row under the organization lock and refuses %s", async (_label, moved) => {
    const { controller, requests, subscriptions, lockQueries } = setup({
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
      lockedRow: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
        providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
        ...moved,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
    });
    expect(lockQueries).toHaveLength(2);
    expect(requests).toEqual([]);
    expect(subscriptions.get("org_1")).toMatchObject({
      ...moved,
      pendingSeatLimit: null,
    });
  });

  it("rechecks seat capacity inside the locked transaction", async () => {
    const { controller, requests, subscriptions } = setup({
      used: 2,
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 409,
      code: "LIMIT_REACHED",
    });
    expect(subscriptions.get("org_1")?.pendingSeatLimit).toBeNull();
    expect(requests).toEqual([]);
  });

  it("rejects a second lowering change while a pending seat limit is unsettled", async () => {
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: 1,
        pendingSeatLimitAt,
      },
    });
    await expect(
      controller.changeSubscription({
        ...request,
        body: { plan: "team", interval: "month", extraSeats: 5 },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
    });
    expect(requests).toEqual([]);
  });

  it("rejects a non-lowering change while a pending seat limit is unsettled", async () => {
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 0,
        pendingSeatLimit: 1,
        pendingSeatLimitAt,
      },
    });
    await expect(
      controller.changeSubscription({
        ...request,
        body: { plan: "team", interval: "month", extraSeats: 2 },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
    });
    expect(requests).toEqual([]);
  });

  it("keeps the pending seat reservation when the provider outcome is uncertain", async () => {
    const { controller, requests, subscriptions } = setup({
      changeError: new Error("provider request timed out"),
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt: new Date("2026-01-16T00:00:00Z"),
    });
    expect(requests).toHaveLength(1);
  });

  it("clears the pending seat reservation on a definitive provider rejection", async () => {
    const rejection = new Error("provider rejected the request");
    (rejection as { status?: number }).status = 400;
    const { controller, requests, subscriptions } = setup({
      changeError: rejection,
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(requests).toHaveLength(1);
  });

  it("allows the change again after the settling window when the provider still shows the original terms", async () => {
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    const retryAt = new Date("2026-01-16T00:15:01Z");
    const { controller, requests, subscriptions } = setup({
      now: retryAt,
      subscriptionSnapshot: snapshot({
        plan: "team",
        extraSeats: 20,
        occurredAt: pendingSeatLimitAt,
      }),
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: 1,
        pendingSeatLimitAt,
        pendingPlan: "standard",
        pendingInterval: "month",
        pendingExtraSeats: 0,
      },
    });
    await expect(controller.changeSubscription(request)).resolves.toEqual({ status: "pending" });
    expect(requests).toEqual([
      {
        providerSubscriptionId: "sub_1",
        plan: "standard",
        interval: "month",
        extraSeats: 0,
      },
    ]);
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt: retryAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
  });

  it("retires an undispatched reservation when a definitive rejection follows an identical retry", async () => {
    const rejection = new Error("provider rejected the request");
    (rejection as { status?: number }).status = 400;
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    const retryAt = new Date("2026-01-16T00:15:01Z");
    const { controller, requests, subscriptions } = setup({
      now: retryAt,
      changeError: rejection,
      subscriptionSnapshot: snapshot({
        plan: "team",
        extraSeats: 20,
        occurredAt: pendingSeatLimitAt,
      }),
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: 1,
        pendingSeatLimitAt,
        pendingPlan: "standard",
        pendingInterval: "month",
        pendingExtraSeats: 0,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: null,
      pendingDispatchDeadlineAt: null,
      pendingDispatchMayHaveSent: false,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(requests).toHaveLength(1);
    await expect(
      controller.changeSubscription({
        headers: request.headers,
        body: { plan: "team", interval: "month", extraSeats: 3 },
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(requests).toHaveLength(2);
  });

  it("rejects a recent pending marker even when the provider still shows the original terms", async () => {
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      subscriptionSnapshot: snapshot({
        plan: "team",
        extraSeats: 20,
        occurredAt: pendingSeatLimitAt,
      }),
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: 1,
        pendingSeatLimitAt,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
    });
    expect(requests).toEqual([]);
  });

  it("rejects with PLAN_CHANGE_IN_PROGRESS when the provider subscription read fails", async () => {
    const pendingSeatLimitAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      subscriptionError: new Error("provider read timed out"),
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: 1,
        pendingSeatLimitAt,
      },
    });
    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSeatLimit: 1,
      pendingSeatLimitAt,
    });
    expect(requests).toEqual([]);
  });

  it("keeps the pending operation when a delayed snapshot arrives while the plan change is in flight", async () => {
    let secondChangeError: unknown;
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      subscriptionSnapshot: snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: markerAt,
      }),
      duringChangePlan: async ({ controller, billingService }) => {
        await billingService.applySnapshot(
          "paddle",
          snapshot({
            plan: "standard",
            interval: "month",
            extraSeats: 0,
            occurredAt: markerAt,
          }),
          false,
          null,
        );
        try {
          await controller.changeSubscription({
            headers: request.headers,
            body: { plan: "team", interval: "month", extraSeats: 3 },
          });
        } catch (error) {
          secondChangeError = error;
        }
      },
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });

    await expect(controller.changeSubscription(request)).resolves.toEqual({ status: "pending" });

    expect(secondChangeError).toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(requests).toHaveLength(1);
    expect(subscriptions.get("org_1")?.pendingOperationId).toBeTruthy();
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingSettledAt: markerAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
  });

  it("settles a successful plan change and clears the marker with a later matching snapshot", async () => {
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const { controller, billingService, requests, subscriptions } = setup({
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });

    await expect(controller.changeSubscription(request)).resolves.toEqual({ status: "pending" });

    expect(requests).toEqual([
      {
        providerSubscriptionId: "sub_1",
        plan: "standard",
        interval: "month",
        extraSeats: 0,
      },
    ]);
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: expect.any(String),
      pendingSettledAt: markerAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });

    const outcome = await billingService.applySnapshot(
      "paddle",
      snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: new Date("2026-01-17T00:00:00Z"),
      }),
      false,
      null,
    );

    expect(outcome).toBe("applied");
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: null,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
  });

  it("does not clear a pending operation written after refreshSubscription started its provider read", async () => {
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      subscriptionSnapshot: snapshot({
        plan: "standard",
        interval: "month",
        extraSeats: 0,
        occurredAt: markerAt,
      }),
      duringGetSubscription: ({ subscriptions }) => {
        const row = subscriptions.get("org_1");
        if (row === undefined) throw new Error("subscription not found");
        subscriptions.set("org_1", {
          ...row,
          pendingOperationId: "op_new",
          pendingSettledAt: markerAt,
          pendingSeatLimit: 1,
          pendingSeatLimitAt: markerAt,
          pendingPlan: "standard",
          pendingInterval: "month",
          pendingExtraSeats: 0,
        });
      },
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingOperationId: "op_old",
        pendingSettledAt: markerAt,
        pendingSeatLimit: 1,
        pendingSeatLimitAt: markerAt,
        pendingPlan: "standard",
        pendingInterval: "month",
        pendingExtraSeats: 0,
      },
    });

    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(requests).toEqual([]);
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: "op_new",
      pendingSettledAt: markerAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
  });

  it("passes the recorded dispatch deadline and operation id to the provider adapter", async () => {
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchedAt = new Date(markerAt.getTime() + 5 * 60_000);
    const dispatchDeadlineAt = new Date(dispatchedAt.getTime() + 15 * 60_000);
    const { controller, subscriptions, changeOptionsRequests } = setup({
      duringDispatch: ({ clock }) => {
        clock.current = dispatchedAt;
      },
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });

    await expect(controller.changeSubscription(request)).resolves.toEqual({ status: "pending" });

    expect(changeOptionsRequests).toHaveLength(1);
    expect(changeOptionsRequests[0]).toMatchObject({
      deadline: dispatchDeadlineAt.getTime(),
      operationId: subscriptions.get("org_1")?.pendingOperationId,
    });
    expect(subscriptions.get("org_1")?.pendingDispatchDeadlineAt).toEqual(dispatchDeadlineAt);
  });

  it("keeps an ambiguous reservation after its dispatch deadline and blocks a replacement change", async () => {
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const dispatchedAt = new Date(markerAt.getTime() + 5 * 60_000);
    const dispatchDeadlineAt = new Date(dispatchedAt.getTime() + 15 * 60_000);
    const { controller, billingService, subscriptions, requests, clock } = setup({
      changeError: new Error("provider timed out"),
      subscriptionSnapshot: snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: new Date("2026-01-15T00:00:00Z"),
      }),
      duringDispatch: ({ clock }) => {
        clock.current = dispatchedAt;
      },
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });

    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: expect.any(String),
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });

    clock.current = new Date(markerAt.getTime() + 16 * 60_000);
    await billingService.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: clock.current,
      }),
      false,
      clock.current,
    );
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: expect.any(String),
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
    });

    clock.current = new Date(dispatchDeadlineAt.getTime() + 60_000);
    await billingService.applySnapshot(
      "paddle",
      snapshot({
        plan: "team",
        interval: "month",
        extraSeats: 5,
        occurredAt: clock.current,
      }),
      false,
      clock.current,
    );
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: expect.any(String),
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
    });

    await expect(
      controller.changeSubscription({
        headers: request.headers,
        body: { plan: "team", interval: "month", extraSeats: 3 },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
      message: "A previous subscription change is still being applied. Try again in about 15 minutes.",
    });
    expect(requests).toHaveLength(1);
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: expect.any(String),
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
    });
  });

  it("does not dispatch an older plan change after its marker was replaced", async () => {
    const markerAt = new Date("2026-01-16T00:00:00Z");
    const { controller, requests, subscriptions } = setup({
      duringDispatch: ({ subscriptions }) => {
        const row = subscriptions.get("org_1");
        if (row === undefined) throw new Error("subscription not found");
        subscriptions.set("org_1", {
          ...row,
          pendingOperationId: "op_new",
          pendingDispatchDeadlineAt: null,
          pendingSettledAt: null,
          pendingSeatLimit: 1,
          pendingSeatLimitAt: markerAt,
          pendingPlan: "standard",
          pendingInterval: "month",
          pendingExtraSeats: 0,
        });
      },
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 5,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });

    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
    });
    expect(requests).toEqual([]);
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: "op_new",
      pendingDispatchDeadlineAt: null,
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
    });
  });

  it("clears only its own pending operation on a definitive provider rejection", async () => {
    const rejection = new Error("provider rejected the request");
    (rejection as { status?: number }).status = 400;
    const markerAt = new Date("2026-01-16T00:00:00Z");
    let ownOperationId: string | null = null;
    const { controller, requests, subscriptions } = setup({
      changeError: rejection,
      duringChangePlan: ({ subscriptions }) => {
        const row = subscriptions.get("org_1");
        if (row === undefined) throw new Error("subscription not found");
        ownOperationId = row.pendingOperationId ?? null;
        subscriptions.set("org_1", {
          ...row,
          pendingOperationId: "op_other",
          pendingSettledAt: null,
          pendingSeatLimit: 1,
          pendingSeatLimitAt: markerAt,
          pendingPlan: "standard",
          pendingInterval: "month",
          pendingExtraSeats: 0,
        });
      },
      row: {
        organizationId: "org_1",
        provider: "paddle",
        providerSubscriptionId: "sub_1",
        providerCustomerId: "ct_1",
        plan: "team",
        extraSeats: 20,
        pendingSeatLimit: null,
        pendingSeatLimitAt: null,
      },
    });

    await expect(controller.changeSubscription(request)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
    });

    expect(ownOperationId).toBeTruthy();
    expect(subscriptions.get("org_1")).toMatchObject({
      pendingOperationId: "op_other",
      pendingSettledAt: null,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: markerAt,
      pendingPlan: "standard",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    expect(requests).toHaveLength(1);
  });


});


describe("BillingService durable webhook processing", () => {
  it("acknowledges concurrent duplicate deliveries and creates one event row", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const controller = new BillingWebhookController(
      provider as unknown as BillingProvider,
      service,
    );
    const request = webhookRequest("evt_concurrent");

    const responses = await Promise.all([controller.receive(request), controller.receive(request)]);

    expect(responses).toEqual([{}, {}]);
    expect(prisma.events.size).toBe(1);
    await waitFor(() => prisma.events.get("paddle|evt_concurrent")?.processedAt !== null);
    expect(provider.parseStoredEventCalls).toEqual(["evt_concurrent"]);
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_1");
  });

  it("returns before processing finishes and processes the event afterwards", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    let release!: () => void;
    provider.parseStoredEventHook = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const controller = new BillingWebhookController(
      provider as unknown as BillingProvider,
      service,
    );

    const response = await controller.receive(webhookRequest("evt_async"));

    expect(response).toEqual({});
    await waitFor(() => provider.parseStoredEventCalls.includes("evt_async"));
    const event = prisma.events.get("paddle|evt_async");
    expect(event?.processedAt).toBeNull();
    expect(prisma.subscriptions.size).toBe(0);

    release();
    await waitFor(() => event?.processedAt !== null);
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_1");
  });

  it("settles a canceled event and retries when paid-through verification exceeds its deadline", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_timeout",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    const startedAt = Date.now();
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(startedAt);
    let settledBeforeVerification = false;
    provider.getLastPaidPeriodEndHook = async () => {
      settledBeforeVerification = prisma.subscriptions.get("org_1")?.status === "canceled";
      nowSpy.mockReturnValue(startedAt + 59_000);
      throw new Error("verification deadline exceeded");
    };
    try {
      await service.enqueueEvent("paddle", {
        eventId: "evt_cancel_timeout",
        type: "subscription.canceled",
        payload: storedWebhookPayload("evt_cancel_timeout", "subscription.canceled"),
      });
      await service.processPendingEvents();
    } finally {
      nowSpy.mockRestore();
    }

    const subscription = prisma.subscriptions.get("org_1");
    const event = prisma.events.get("paddle|evt_cancel_timeout");
    expect(settledBeforeVerification).toBe(true);
    expect(subscription?.status).toBe("canceled");
    expect(subscription?.verifiedPaidThrough ?? null).toBeNull();
    expect(event?.processedAt).toBeNull();
    expect(event?.failedAt).toBeNull();
    expect(event?.lockedUntil).toBeNull();
    expect(event?.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + 30_000);

    provider.getLastPaidPeriodEndHook = undefined;
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    provider.lastPaidPeriodEndReplies.set("sub_1", verifiedEnd);
    clock.current = event?.nextAttemptAt ?? clock.current;
    await service.processPendingEvents();
    expect(event?.processedAt).toEqual(clock.now());
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toEqual(verifiedEnd);
  });

  it("marks a canceled event processed when paid-through verification succeeds", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_verified",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    provider.lastPaidPeriodEndReplies.set("sub_1", verifiedEnd);
    let settledBeforeVerification = false;
    provider.getLastPaidPeriodEndHook = async () => {
      settledBeforeVerification = prisma.subscriptions.get("org_1")?.status === "canceled";
    };
    await service.enqueueEvent("paddle", {
      eventId: "evt_cancel_verified",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_cancel_verified", "subscription.canceled"),
    });
    await service.processPendingEvents();

    const event = prisma.events.get("paddle|evt_cancel_verified");
    expect(settledBeforeVerification).toBe(true);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "canceled",
      verifiedPaidThrough: verifiedEnd,
    });
    expect(event?.processedAt).toEqual(clock.now());
    expect(event?.nextAttemptAt).toBeNull();
    expect(event?.failedAt).toBeNull();
  });

  it("marks a canceled event processed when paid-history scan is empty", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_empty",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_cancel_empty",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_cancel_empty", "subscription.canceled"),
    });
    await service.processPendingEvents();

    const event = prisma.events.get("paddle|evt_cancel_empty");
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      status: "canceled",
      verifiedPaidThrough: null,
    });
    expect(event?.processedAt).toEqual(clock.now());
    expect(event?.lockedUntil).toBeNull();
    expect(event?.nextAttemptAt).toBeNull();
  });

  it("settles a canceled shortcut but alerts and skips paid-through on checkout conflict", async () => {
    const { prisma, clock, sent, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    seedIntent(prisma);
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    provider.transactionDetails.set(
      "txn_1",
      transactionDetails({
        items: [{ priceId: "pri_01hvteam_month_base_old", quantity: 1 }],
      }),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-15T00:00:00Z"));
    const canceled = snapshot({
      status: "canceled",
      organizationId: null,
      originTransactionId: null,
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_conflict",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_cancel_conflict",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_cancel_conflict", "subscription.canceled"),
    });
    await service.processPendingEvents();

    const subscription = prisma.subscriptions.get("org_1");
    const event = prisma.events.get("paddle|evt_cancel_conflict");
    expect(subscription?.status).toBe("canceled");
    expect(subscription?.verifiedPaidThrough ?? null).toBeNull();
    expect(event?.processedAt).toEqual(clock.now());
    expect(event?.verificationState).toBeNull();
    expect(provider.transactionIdListCalls).toEqual(["sub_1"]);
    expect(sent).toEqual([
      {
        condition: "subscription.checkout_intent_mismatch",
        subjectId: "sub_1",
        details: { organizationId: "org_1" },
      },
    ]);
  });

  it("persists scan progress and normal backoff on retryable partial scans", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const progressedCursor: PaidHistoryScanCursor = {
      nextAfter: "txn_page_2",
      listComplete: false,
      pendingTransactionIds: ["txn_2"],
      latestEndIso: "2026-02-15T00:00:00.000Z",
      pagesFetched: 1,
    };
    const scanCalls = installScanLastPaidPeriodEnd(provider, () => ({
      status: "partial",
      cursor: progressedCursor,
      retryableError: true,
    }));
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_retryable",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_cancel_retryable",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_cancel_retryable", "subscription.canceled"),
    });
    await service.processPendingEvents();

    const event = prisma.events.get("paddle|evt_cancel_retryable");
    expect(scanCalls).toHaveLength(1);
    expect(event?.verificationState).toEqual(progressedCursor);
    expect(event?.attempts).toBe(1);
    expect(event?.lockedUntil).toBeNull();
    expect(event?.failedAt).toBeNull();
    expect(event?.processedAt).toBeNull();
    expect(event?.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + 30_000);
  });

  it("does not refund attempts when a timeout scan makes no progress", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    installScanLastPaidPeriodEnd(provider, () => ({
      status: "partial",
      cursor: EMPTY_PAID_HISTORY_SCAN_CURSOR,
    }));
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_no_progress",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_cancel_no_progress",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_cancel_no_progress", "subscription.canceled"),
    });
    await service.processPendingEvents();

    const event = prisma.events.get("paddle|evt_cancel_no_progress");
    expect(event?.verificationState).toBeNull();
    expect(event?.attempts).toBe(1);
    expect(event?.lockedUntil).toBeNull();
    expect(event?.failedAt).toBeNull();
    expect(event?.processedAt).toBeNull();
    expect(event?.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + 30_000);
  });

  it("attributes a non-canceled snapshot before opening the settle transaction", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    seedIntent(prisma);
    provider.transactionDetails.set("txn_1", transactionDetails());
    const order: string[] = [];
    prisma.transactionHook = () => order.push("transaction");
    provider.listSubscriptionTransactionIds = async () => {
      order.push("provider_listing");
      return ["txn_1"];
    };
    provider.storedEventResults.set(
      "evt_slow_attribution",
      subscriptionResult(
        snapshot({ organizationId: null, originTransactionId: null }),
        "subscription.created",
      ),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_slow_attribution",
      type: "subscription.created",
      payload: storedWebhookPayload("evt_slow_attribution", "subscription.created"),
    });
    await service.processPendingEvents();

    expect(order).toEqual(["provider_listing", "transaction"]);
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_1");
    expect(prisma.events.get("paddle|evt_slow_attribution")?.processedAt).not.toBeNull();
  });

  it("reuses a completed paid-history scan when attribution fails once", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    const scanCalls = installScanLastPaidPeriodEnd(provider, () => ({
      status: "complete",
      end: verifiedEnd,
    }));
    const canceled = snapshot({
      organizationId: null,
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_scan_attribution_failure",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    let listCalls = 0;
    provider.listSubscriptionTransactionIds = async () => {
      listCalls += 1;
      if (listCalls === 1) throw new Error("provider unavailable");
      return [];
    };
    await service.enqueueEvent("paddle", {
      eventId: "evt_scan_attribution_failure",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_scan_attribution_failure", "subscription.canceled"),
    });
    await service.processPendingEvents();

    const event = prisma.events.get("paddle|evt_scan_attribution_failure");
    expect(event?.verificationState).toEqual({
      scanComplete: true,
      endIso: verifiedEnd.toISOString(),
    });
    expect(event?.processedAt).toBeNull();
    expect(event?.lockedUntil).toBeNull();
    expect(event?.failedAt).toBeNull();
    expect(event?.attempts).toBe(1);
    expect(event?.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + 30_000);
    expect(scanCalls).toHaveLength(1);

    clock.current = event?.nextAttemptAt ?? clock.current;
    await service.processPendingEvents();

    expect(scanCalls).toHaveLength(1);
    expect(event?.processedAt).toEqual(clock.now());
    expect(event?.verificationState).toBeNull();
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toEqual(verifiedEnd);
  });

  it("defers attribution from attempt 12 without dead-lettering a completed scan", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    provider.transactionIdsBySubscription.set("sub_1", []);
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    const startedAt = clock.now().getTime();
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(startedAt);
    const scanCalls = installScanLastPaidPeriodEnd(provider, () => {
      nowSpy.mockReturnValue(startedAt + 57_000);
      return {
        status: "complete",
        end: verifiedEnd,
      };
    });
    const canceled = snapshot({
      organizationId: null,
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_completed_scan_attempt_12",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_completed_scan_attempt_12",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_completed_scan_attempt_12", "subscription.canceled"),
    });
    const event = prisma.events.get("paddle|evt_completed_scan_attempt_12")!;
    event.attempts = 11;
    try {
      await service.processPendingEvents();
    } finally {
      nowSpy.mockRestore();
    }

    expect(scanCalls).toHaveLength(1);
    expect(event.failedAt).toBeNull();
    expect(event.processedAt).toBeNull();
    expect(event.attempts).toBe(11);
    expect(event.lockedUntil).toBeNull();
    expect(event.nextAttemptAt).toEqual(clock.now());
    expect(event.verificationState).toEqual({
      scanComplete: true,
      endIso: verifiedEnd.toISOString(),
    });

    clock.current = event.nextAttemptAt ?? clock.now();
    await service.processPendingEvents();

    expect(scanCalls).toHaveLength(1);
    expect(event.processedAt).toEqual(clock.now());
    expect(event.failedAt).toBeNull();
    expect(event.verificationState).toBeNull();
    expect(prisma.subscriptions.get("org_1")?.verifiedPaidThrough).toEqual(verifiedEnd);
  });

  it("backs off and dead-letters subsequent attribution failures without rescanning", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    seedIntent(prisma);
    provider.transactionIdsBySubscription.set("sub_1", ["txn_1"]);
    let attributionAttempt = 0;
    provider.getTransactionDetails = async () => {
      attributionAttempt += 1;
      if (attributionAttempt % 2 === 0) throw new Error("provider unavailable");
      return transactionDetails({
        status: "paid",
        providerSubscriptionId: null,
      });
    };
    const verifiedEnd = new Date("2026-02-15T00:00:00Z");
    const scanCalls = installScanLastPaidPeriodEnd(provider, () => ({
      status: "complete",
      end: verifiedEnd,
    }));
    const canceled = snapshot({
      organizationId: null,
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_scan_attribution_dead_letter",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_scan_attribution_dead_letter",
      type: "subscription.canceled",
      payload: storedWebhookPayload(
        "evt_scan_attribution_dead_letter",
        "subscription.canceled",
      ),
    });

    await service.processPendingEvents();
    const event = prisma.events.get("paddle|evt_scan_attribution_dead_letter")!;
    const savedScan = {
      scanComplete: true,
      endIso: verifiedEnd.toISOString(),
    };
    expect(scanCalls).toHaveLength(1);
    expect(event.attempts).toBe(1);
    expect(event.lockedUntil).toBeNull();
    expect(event.processedAt).toBeNull();
    expect(event.failedAt).toBeNull();
    expect(event.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + 30_000);
    expect(event.verificationState).toEqual(savedScan);

    await service.processPendingEvents();
    expect(event.attempts).toBe(1);
    expect(scanCalls).toHaveLength(1);

    for (let attempt = 2; attempt <= 12; attempt += 1) {
      clock.current = event.nextAttemptAt ?? clock.current;
      await service.processPendingEvents();
      expect(scanCalls).toHaveLength(1);
      expect(event.verificationState).toEqual(savedScan);
      expect(event.attempts).toBe(attempt);
      expect(event.processedAt).toBeNull();
      expect(event.lockedUntil).toBeNull();
      if (attempt < 12) {
        expect(event.failedAt).toBeNull();
        const delay = Math.min(30_000 * 2 ** (attempt - 1), 3_600_000);
        expect(event.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + delay);
        expect(event.nextAttemptAt?.getTime()).toBeGreaterThan(clock.now().getTime());
      } else {
        expect(event.failedAt).toEqual(clock.now());
        expect(event.nextAttemptAt).toBeNull();
      }
    }

    await service.processPendingEvents();
    expect(scanCalls).toHaveLength(1);
    expect(event.failedAt).not.toBeNull();
    expect(event.verificationState).toEqual(savedScan);
  });

  it("confirms a subscription replacement before opening the settle transaction", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ providerSubscriptionId: "sub_old", status: "canceled" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    seedIntent(prisma, { providerSubscriptionId: null });
    provider.subscriptionSnapshots.set(
      "sub_new",
      snapshot({ providerSubscriptionId: "sub_new", organizationId: null, status: "active" }),
    );
    provider.transactionIdsBySubscription.set("sub_new", ["txn_1"]);
    provider.transactionDetails.set(
      "txn_1",
      transactionDetails({ providerSubscriptionId: "sub_new" }),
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
    provider.storedEventResults.set(
      "evt_replacement_order",
      subscriptionResult(
        snapshot({ providerSubscriptionId: "sub_new", status: "active" }),
        "subscription.created",
      ),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_replacement_order",
      type: "subscription.created",
      payload: storedWebhookPayload("evt_replacement_order", "subscription.created"),
    });
    await service.processPendingEvents();

    expect(order).toEqual(["getSubscription", "provider_listing", "transaction"]);
    expect(prisma.subscriptions.get("org_1")).toMatchObject({
      providerSubscriptionId: "sub_new",
      status: "active",
    });
    expect(prisma.events.get("paddle|evt_replacement_order")?.processedAt).not.toBeNull();
  });

  it("uses the claimed verification cursor when a concurrent drain advances it", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.subscriptions.set("org_1", {
      ...snapshot({ status: "active" }),
      provider: "paddle",
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const staleCursor: PaidHistoryScanCursor = {
      nextAfter: "txn_old",
      listComplete: false,
      pendingTransactionIds: ["txn_old"],
      latestEndIso: "2026-02-01T00:00:00.000Z",
      pagesFetched: 1,
    };
    const newerCursor: PaidHistoryScanCursor = {
      nextAfter: "txn_new",
      listComplete: false,
      pendingTransactionIds: ["txn_new"],
      latestEndIso: "2026-02-15T00:00:00.000Z",
      pagesFetched: 3,
    };
    const scanCalls = installScanLastPaidPeriodEnd(provider, () => ({
      status: "complete",
      end: new Date("2026-02-15T00:00:00Z"),
    }));
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cursor_race",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    await service.enqueueEvent("paddle", {
      eventId: "evt_cursor_race",
      type: "subscription.canceled",
      payload: storedWebhookPayload("evt_cursor_race", "subscription.canceled"),
    });
    prisma.events.get("paddle|evt_cursor_race")!.verificationState = staleCursor;
    prisma.findManyHook = () => {
      const event = prisma.events.get("paddle|evt_cursor_race");
      if (event !== undefined) {
        prisma.events.set("paddle|evt_cursor_race", {
          ...event,
          verificationState: newerCursor,
        });
      }
    };
    await service.processPendingEvents();

    expect(scanCalls).toHaveLength(1);
    expect(scanCalls[0]?.cursor).toEqual(newerCursor);
  });

  it("reserves settlement time in the paid-through verification deadline", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const canceled = snapshot({
      status: "canceled",
      currentPeriodEnd: null,
      occurredAt: new Date("2026-01-17T00:00:00Z"),
    });
    provider.storedEventResults.set(
      "evt_cancel_deadline",
      subscriptionResult(canceled, "subscription.canceled"),
    );
    provider.lastPaidPeriodEndReplies.set("sub_1", new Date("2026-02-15T00:00:00Z"));
    const fixedNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(fixedNow);
    try {
      await service.enqueueEvent("paddle", {
        eventId: "evt_cancel_deadline",
        type: "subscription.canceled",
        payload: storedWebhookPayload("evt_cancel_deadline", "subscription.canceled"),
      });
      await service.processPendingEvents();
    } finally {
      nowSpy.mockRestore();
    }

    expect(provider.lastPaidPeriodEndCalls).toHaveLength(1);
    const deadline = provider.lastPaidPeriodEndCalls[0]?.options?.deadline;
    expect(deadline).toBe(fixedNow + 58_000);
  });

  it("retries failed pending events after backoff and leaves them unprocessed for the next run", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    await service.enqueueEvent("paddle", {
      eventId: "evt_retry",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_retry"),
    });
    let failed = false;
    provider.parseStoredEventHook = async () => {
      if (!failed) {
        failed = true;
        throw new Error("temporary provider failure");
      }
    };

    await service.processPendingEvents();
    const event = prisma.events.get("paddle|evt_retry");
    expect(event?.processedAt).toBeNull();
    expect(event?.nextAttemptAt).not.toBeNull();
    expect(prisma.subscriptions.size).toBe(0);

    provider.parseStoredEventHook = undefined;
    await service.processPendingEvents();
    expect(event?.processedAt).toBeNull();

    clock.current = event?.nextAttemptAt ?? clock.current;
    await service.processPendingEvents();
    expect(event?.processedAt).not.toBeNull();
    expect(prisma.subscriptions.get("org_1")?.providerSubscriptionId).toBe("sub_1");
  });

  it("stops pending processing once the deadline has passed", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");
    await service.enqueueEvent("paddle", {
      eventId: "evt_deadline",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_deadline"),
    });

    await service.processPendingEvents(Date.now() - 1);

    expect(prisma.events.get("paddle|evt_deadline")?.processedAt).toBeNull();
    expect(prisma.subscriptions.size).toBe(0);
  });

  it("does not process an already processed duplicate again", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    const payload = storedWebhookPayload("evt_done");
    await service.enqueueEvent("paddle", {
      eventId: "evt_done",
      type: "subscription.updated",
      payload,
    });
    await service.processPendingEvents();

    expect(prisma.events.get("paddle|evt_done")?.processedAt).not.toBeNull();
    expect(provider.parseStoredEventCalls).toEqual(["evt_done"]);

    expect(await service.enqueueEvent("paddle", {
      eventId: "evt_done",
      type: "subscription.updated",
      payload,
    })).toBe("duplicate");
    expect(await service.processStoredEvent("paddle", "evt_done")).toBe("duplicate");
    expect(provider.parseStoredEventCalls).toHaveLength(1);

    const controller = new BillingWebhookController(
      provider as unknown as BillingProvider,
      service,
    );
    expect(await controller.receive(webhookRequest("evt_done"))).toEqual({});
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 1));
    expect(provider.parseStoredEventCalls).toHaveLength(1);
    expect(prisma.events.size).toBe(1);
  });
});

describe("BillingService event claims and self-healing drains", () => {
  it("claims a pending event only once across concurrent drains", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    await service.enqueueEvent("paddle", {
      eventId: "evt_shared",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_shared"),
    });
    let release!: () => void;
    provider.parseStoredEventHook = async (eventId) => {
      if (eventId === "evt_shared") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    };
    const alerts = { send: async () => true } as unknown as BillingAlerts;
    const replica = new BillingService(
      prisma.asService(),
      new FixedClock(),
      alerts,
      provider as unknown as BillingProvider,
    );

    const drain = service.processPendingEvents();
    await waitFor(() => provider.parseStoredEventCalls.includes("evt_shared"));
    await replica.processPendingEvents();
    expect(provider.parseStoredEventCalls).toEqual(["evt_shared"]);

    release();
    await drain;
    expect(provider.parseStoredEventCalls).toEqual(["evt_shared"]);
    expect(prisma.events.get("paddle|evt_shared")?.processedAt).not.toBeNull();
    expect(prisma.events.get("paddle|evt_shared")?.attempts).toBe(1);
  });

  it("claims an expired lease again but not an unexpired lease", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    await service.enqueueEvent("paddle", {
      eventId: "evt_lease",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_lease"),
    });
    const event = prisma.events.get("paddle|evt_lease")!;
    const liveLease = new Date(clock.now().getTime() + 60_000);
    event.lockedUntil = liveLease;
    event.attempts = 1;

    await service.processPendingEvents();
    expect(provider.parseStoredEventCalls).toEqual([]);
    expect(event.attempts).toBe(1);

    clock.current = new Date(liveLease.getTime() + 1);
    await service.processPendingEvents();
    expect(provider.parseStoredEventCalls).toEqual(["evt_lease"]);
    expect(event.processedAt).not.toBeNull();
    expect(event.lockedUntil).toBeNull();
    expect(event.attempts).toBe(2);
  });

  it("reruns the drain when a wake-up arrives during an active drain", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    await service.enqueueEvent("paddle", {
      eventId: "evt_first",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_first"),
    });
    let release!: () => void;
    provider.parseStoredEventHook = async (eventId) => {
      if (eventId === "evt_first") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    };

    const drain = service.processPendingEvents();
    await waitFor(() => provider.parseStoredEventCalls.includes("evt_first"));
    await service.enqueueEvent("paddle", {
      eventId: "evt_wakeup",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_wakeup"),
    });
    await service.processPendingEvents();
    release();
    await drain;

    expect(provider.parseStoredEventCalls).toEqual(["evt_first", "evt_wakeup"]);
    expect(prisma.events.get("paddle|evt_first")?.processedAt).not.toBeNull();
    expect(prisma.events.get("paddle|evt_wakeup")?.processedAt).not.toBeNull();
  });

  it("backs off failures and dead-letters an event after the maximum attempts", async () => {
    const { prisma, clock, service, provider } = makeService();
    await service.enqueueEvent("paddle", {
      eventId: "evt_backoff",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_backoff"),
    });
    provider.parseStoredEventHook = async () => {
      throw new Error("provider unavailable");
    };

    await service.processPendingEvents();
    const event = prisma.events.get("paddle|evt_backoff")!;
    expect(event.attempts).toBe(1);
    expect(event.lockedUntil).toBeNull();
    expect(event.failedAt).toBeNull();
    expect(event.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + 30_000);

    await service.processPendingEvents();
    expect(provider.parseStoredEventCalls).toHaveLength(1);

    const delays: number[] = [];
    for (let attempt = 2; attempt <= 12; attempt += 1) {
      clock.current = event.nextAttemptAt ?? clock.current;
      await service.processPendingEvents();
      expect(event.attempts).toBe(attempt);
      if (attempt < 12) {
        expect(event.lockedUntil).toBeNull();
        expect(event.failedAt).toBeNull();
        const delay = Math.min(30_000 * 2 ** (attempt - 1), 3_600_000);
        expect(event.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + delay);
        delays.push(delay);
      } else {
        expect(event.failedAt).toEqual(clock.now());
        expect(event.lockedUntil).toBeNull();
        expect(event.nextAttemptAt).toBeNull();
      }
    }
    expect(delays.slice(0, 3)).toEqual([60_000, 120_000, 240_000]);
    expect(delays.at(-1)).toBe(3_600_000);
    expect(provider.parseStoredEventCalls).toHaveLength(12);

    await service.processPendingEvents();
    expect(provider.parseStoredEventCalls).toHaveLength(12);
    expect(event.failedAt).not.toBeNull();
  });

  it("does not let a failing or terminal oldest event block newer due events", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    prisma.now = new Date("2026-01-16T00:00:00Z");
    await service.enqueueEvent("paddle", {
      eventId: "evt_old",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_old"),
    });
    prisma.now = new Date("2026-01-16T00:05:00Z");
    await service.enqueueEvent("paddle", {
      eventId: "evt_new",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_new"),
    });
    provider.parseStoredEventHook = async (eventId) => {
      if (eventId === "evt_old") {
        throw new Error("oldest event fails");
      }
    };

    await service.processPendingEvents();
    expect(provider.parseStoredEventCalls).toEqual(["evt_old", "evt_new"]);
    expect(prisma.events.get("paddle|evt_old")?.processedAt).toBeNull();
    expect(prisma.events.get("paddle|evt_new")?.processedAt).not.toBeNull();

    const oldEvent = prisma.events.get("paddle|evt_old")!;
    oldEvent.failedAt = clock.now();
    oldEvent.attempts = 12;
    provider.parseStoredEventHook = undefined;
    prisma.now = new Date("2026-01-16T00:10:00Z");
    await service.enqueueEvent("paddle", {
      eventId: "evt_newer",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_newer"),
    });

    await service.processPendingEvents();
    expect(provider.parseStoredEventCalls).toEqual(["evt_old", "evt_new", "evt_newer"]);
    expect(prisma.events.get("paddle|evt_newer")?.processedAt).not.toBeNull();
  });

  it("does not write or mark processed when the claim is lost", async () => {
    const { prisma, service, provider } = makeService();
    prisma.organizations.add("org_1");
    await service.enqueueEvent("paddle", {
      eventId: "evt_lost",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_lost"),
    });
    provider.parseStoredEventHook = async () => {
      const event = prisma.events.get("paddle|evt_lost");
      if (event) event.attempts += 1;
    };
    prisma.queryRawReply = [];

    await expect(service.processStoredEvent("paddle", "evt_lost")).rejects.toThrow(
      "claim is no longer held",
    );
    const event = prisma.events.get("paddle|evt_lost")!;
    expect(event.processedAt).toBeNull();
    expect(event.failedAt).toBeNull();
    expect(event.lockedUntil).not.toBeNull();
    expect(prisma.subscriptions.size).toBe(0);
  });

  it("locks the organization row after the advisory lock", async () => {
    const { prisma, service } = makeService();
    prisma.organizations.add("org_1");

    await service.applySnapshot("paddle", snapshot());

    expect(prisma.rawSql).toHaveLength(2);
    expect(prisma.rawSql[0]).toContain("pg_advisory_xact_lock");
    expect(prisma.rawSql[1]).toContain("SELECT id FROM organization");
    expect(prisma.rawSql[1]).toContain("FOR UPDATE");
  });

  it("requeues only dead-lettered events", async () => {
    const { prisma, clock, service } = makeService();
    await service.enqueueEvent("paddle", {
      eventId: "evt_failed",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_failed"),
    });
    await service.enqueueEvent("paddle", {
      eventId: "evt_pending",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_pending"),
    });
    await service.enqueueEvent("paddle", {
      eventId: "evt_done",
      type: "subscription.updated",
      payload: storedWebhookPayload("evt_done"),
    });
    const failed = prisma.events.get("paddle|evt_failed")!;
    failed.failedAt = clock.now();
    failed.attempts = 12;
    failed.nextAttemptAt = new Date(clock.now().getTime() + 60_000);
    failed.lockedUntil = new Date(clock.now().getTime() + 60_000);
    const pending = prisma.events.get("paddle|evt_pending")!;
    pending.attempts = 3;
    pending.nextAttemptAt = new Date(clock.now().getTime() + 30_000);
    pending.lockedUntil = new Date(clock.now().getTime() + 60_000);
    const done = prisma.events.get("paddle|evt_done")!;
    done.processedAt = clock.now();
    done.failedAt = clock.now();
    done.attempts = 2;

    expect(await service.requeueFailedEvent("paddle", "evt_failed")).toBe(true);
    expect(failed.failedAt).toBeNull();
    expect(failed.attempts).toBe(0);
    expect(failed.nextAttemptAt).toBeNull();
    expect(failed.lockedUntil).toBeNull();
    expect(pending.failedAt).toBeNull();
    expect(pending.attempts).toBe(3);
    expect(pending.nextAttemptAt).not.toBeNull();
    expect(pending.lockedUntil).not.toBeNull();
    expect(done.processedAt).not.toBeNull();
    expect(done.failedAt).not.toBeNull();
    expect(done.attempts).toBe(2);

    expect(await service.requeueFailedEvent("paddle", "evt_failed")).toBe(false);
    expect(await service.requeueFailedEvent("paddle", "evt_pending")).toBe(false);
    expect(await service.requeueFailedEvent("paddle", "evt_done")).toBe(false);
    expect(await service.requeueFailedEvent("other", "evt_failed")).toBe(false);
  });

  it("continues draining when a full batch yields fewer claims", async () => {
    const { prisma, clock, service, provider } = makeService();
    prisma.organizations.add("org_1");
    for (let i = 0; i < 50; i += 1) {
      await service.enqueueEvent("paddle", {
        eventId: `evt_batch_${i}`,
        type: "subscription.updated",
        payload: storedWebhookPayload(`evt_batch_${i}`),
      });
    }
    provider.parseStoredEventHook = async (eventId) => {
      if (eventId !== "evt_batch_0") return;
      const lockedUntil = new Date(clock.now().getTime() + 60_000);
      for (let i = 1; i < 50; i += 1) {
        const event = prisma.events.get(`paddle|evt_batch_${i}`)!;
        event.lockedUntil = lockedUntil;
        event.attempts = 1;
      }
    };

    await service.processPendingEvents();

    expect(prisma.findManyCalls).toBe(2);
    expect(provider.parseStoredEventCalls).toEqual(["evt_batch_0"]);
    expect(prisma.events.get("paddle|evt_batch_0")?.processedAt).not.toBeNull();
    for (let i = 1; i < 50; i += 1) {
      const event = prisma.events.get(`paddle|evt_batch_${i}`)!;
      expect(event.processedAt).toBeNull();
      expect(event.attempts).toBe(1);
    }
  });
});
