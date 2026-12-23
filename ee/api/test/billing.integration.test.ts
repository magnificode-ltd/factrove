import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActorService } from "@factrove/api/dist/auth/actor.service.js";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { AppModule } from "@factrove/api/dist/app.module.js";
import { API_CONFIG, type ApiConfig } from "@factrove/api/dist/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "@factrove/api/dist/storage/blob-store.js";
import { ENTITLEMENTS, type EntitlementCheck } from "@factrove/api/dist/entitlements/index.js";
import { ApiErrorException } from "@factrove/api/dist/services/api-error.js";
import { type EntitlementAction } from "@factrove/contracts";
import { billingApiOptions } from "../src/billing/billing.module.js";
import { BillingController } from "../src/billing/billing.controller.js";
import { BillingService } from "../src/billing/billing.service.js";
import { commitCreatingAttemptResolution } from "../src/billing/checkout-intents.js";
import type { BillingProvider, SubscriptionSnapshot } from "../src/billing/provider/billing-provider.js";
import { BillingReconciliation } from "../src/billing/reconciliation.js";
import { CLOCK } from "../src/billing/clock.js";
import { PlanEntitlements } from "../src/billing/plan-entitlements.js";
import { BillingAlerts } from "../src/billing/alerts.js";
import { TEST_AUTH_SECRET } from "../../../apps/api/test/auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "../../../apps/api/test/isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("../../../apps/api/", import.meta.url));

const config: ApiConfig = {
  host: "127.0.0.1",
  port: 3001,
  webOrigin: "http://localhost:3000",
  apiPublicOrigin: "http://localhost:3001",
  publicBaseUrl: "http://localhost:3000",
  authSecret: TEST_AUTH_SECRET,
  authCookieDomain: null,
  trustedProxies: ["127.0.0.1"],
  shareTokenKey: null,
  turnstileSecret: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: true,
};

class FixedClock {
  constructor(public current: Date) {}

  now(): Date {
    return this.current;
  }
}

const clock = new FixedClock(new Date("2027-06-01T00:00:00Z"));

const store: BlobStore = {
  async put() {},
  async get() {
    throw new Error("unused");
  },
  async delete() {},
};

const previousDatabaseUrl = process.env.DATABASE_URL;
let isolated: IsolatedDatabase;
let prisma: PrismaClient;
let app: INestApplication;

const entitlements = () => app.get(ENTITLEMENTS) as PlanEntitlements;

async function seedOrganization(label: string, createdAt: Date, memberCount: number): Promise<{ organizationId: string; ownerUserId: string }> {
  const organizationId = randomUUID();
  await prisma.organization.create({
    data: {
      id: organizationId,
      name: label,
      slug: label + "-" + randomUUID().slice(0, 8),
      createdAt,
    },
  });
  let ownerUserId = "";
  for (let i = 0; i < memberCount; i += 1) {
    const userId = randomUUID();
    if (i === 0) ownerUserId = userId;
    await prisma.user.create({
      data: {
        id: userId,
        name: "User",
        email: label + i + "-" + randomUUID().slice(0, 8) + "@example.com",
      },
    });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId,
        role: i === 0 ? "owner" : "member",
        createdAt,
      },
    });
  }
  return { organizationId, ownerUserId };
}

async function invite(organizationId: string, inviterId: string, status: string, expiresAt: Date): Promise<string> {
  const id = randomUUID();
  await prisma.invitation.create({
    data: {
      id,
      organizationId,
      email: randomUUID().slice(0, 8) + "@example.com",
      role: "member",
      status,
      expiresAt,
      inviterId,
      tokenHash: status === "pending" ? (randomUUID() + randomUUID()).replace(/-/g, "") : null,
    },
  });
  return id;
}

async function assertSeats(organizationId: string, action: EntitlementAction, tx?: Prisma.TransactionClient, check?: EntitlementCheck): Promise<void> {
  await entitlements().assert(organizationId, action, tx, check);
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  let error: unknown = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ApiErrorException);
  expect((error as ApiErrorException).code).toBe(code);
}

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  process.env.DATABASE_URL = isolated.databaseUrl;
  await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
  });
  prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
  await prisma.$connect();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(billingApiOptions)] })
    .overrideProvider(API_CONFIG)
    .useValue(config)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .overrideProvider(CLOCK)
    .useValue(clock)
    .compile();
  app = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  await app.init();
});

afterAll(async () => {
  await app?.close();
  await prisma?.$disconnect();
  if (isolated !== undefined) await dropIsolatedDatabase(isolated);
  if (previousDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = previousDatabaseUrl;
  }
});

describe("billing integration", () => {
  it("binds ENTITLEMENTS to PlanEntitlements", () => {
    expect(app.get(ENTITLEMENTS)).toBeInstanceOf(PlanEntitlements);
    expect(app.get(BillingAlerts)).toBeInstanceOf(BillingAlerts);
  });

  it("counts members and live pending invitations by the database clock, not expired or canceled ones", async () => {
    const clockNow = clock.current.getTime();
    const { organizationId, ownerUserId } = await seedOrganization("trial-org", new Date(clockNow - 24 * 60 * 60 * 1000), 9);
    const expiredId = await invite(organizationId, ownerUserId, "pending", new Date());
    await prisma.$executeRaw`UPDATE invitation SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '1 hour' WHERE id = ${expiredId}`;
    const canceledId = await invite(organizationId, ownerUserId, "canceled", new Date());
    await prisma.$executeRaw`UPDATE invitation SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '7 days' WHERE id = ${canceledId}`;
    await assertSeats(organizationId, "members.invite");
    const liveId = await invite(organizationId, ownerUserId, "pending", new Date());
    await prisma.$executeRaw`UPDATE invitation SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '7 days' WHERE id = ${liveId}`;
    await expectCode(assertSeats(organizationId, "members.invite"), "LIMIT_REACHED");
    await assertSeats(organizationId, "members.invite", undefined, { invitationId: liveId });
    await expectCode(
      prisma.$transaction((tx) => entitlements().assert(organizationId, "members.invite", tx)),
      "LIMIT_REACHED",
    );
    await prisma.$transaction((tx) => entitlements().assert(organizationId, "members.invite", tx, { invitationId: liveId }));
    await expectCode(assertSeats(organizationId, "members.invite", undefined, { invitationId: expiredId }), "LIMIT_REACHED");
  });

  it("judges invitation expiry in UTC whatever the session time zone is", async () => {
    const clockNow = clock.current.getTime();
    const { organizationId, ownerUserId } = await seedOrganization("zone-org", new Date(clockNow - 24 * 60 * 60 * 1000), 9);
    const expiredId = await invite(organizationId, ownerUserId, "pending", new Date());
    await prisma.$executeRaw`UPDATE invitation SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '1 hour' WHERE id = ${expiredId}`;
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL TIME ZONE '" + zone + "'");
        await entitlements().assert(organizationId, "members.invite", tx);
      });
    }
    const liveId = await invite(organizationId, ownerUserId, "pending", new Date());
    await prisma.$executeRaw`UPDATE invitation SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '1 hour' WHERE id = ${liveId}`;
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      await expectCode(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL TIME ZONE '" + zone + "'");
          await entitlements().assert(organizationId, "members.invite", tx);
        }),
        "LIMIT_REACHED",
      );
    }
  });

  it("counts an invitation created inside the caller's transaction", async () => {
    const clockNow = clock.current.getTime();
    const { organizationId, ownerUserId } = await seedOrganization("tx-org", new Date(clockNow - 24 * 60 * 60 * 1000), 9);
    const rollback = new Error("rollback");
    let insideCode = "";
    try {
      await prisma.$transaction(async (tx) => {
        await tx.invitation.create({
          data: {
            id: randomUUID(),
            organizationId,
            email: randomUUID().slice(0, 8) + "@example.com",
            role: "member",
            status: "pending",
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            inviterId: ownerUserId,
            tokenHash: (randomUUID() + randomUUID()).replace(/-/g, ""),
          },
        });
        try {
          await entitlements().assert(organizationId, "members.invite", tx);
        } catch (error) {
          insideCode = error instanceof ApiErrorException ? error.code : "other";
        }
        // The uncommitted invitation is invisible to the base client, so only the transaction counts it.
        await assertSeats(organizationId, "members.invite");
        throw rollback;
      });
    } catch (error) {
      expect(error).toBe(rollback);
    }
    expect(insideCode).toBe("LIMIT_REACHED");
    await assertSeats(organizationId, "members.invite");
  });

  it("an organization past its trial is suspended", async () => {
    const clockNow = clock.current.getTime();
    const { organizationId } = await seedOrganization("suspended-org", new Date(clockNow - 20 * 24 * 60 * 60 * 1000), 1);
    const state = await entitlements().get(organizationId);
    expect(state.status).toBe("suspended");
    expect(state.suspension?.redirectTo).toBe("/billing");
    await expectCode(assertSeats(organizationId, "share.password"), "ACCESS_SUSPENDED");
  });

  it("a grant row keeps access and adds its extra seats", async () => {
    const { organizationId } = await seedOrganization("grant-org", new Date("2026-01-01T00:00:00Z"), 1);
    await prisma.subscription.create({
      data: {
        id: randomUUID(),
        organizationId,
        plan: "team",
        interval: "year",
        status: "active",
        extraSeats: 4,
        currentPeriodEnd: new Date("2027-12-13T00:00:00Z"),
        cancelAtPeriodEnd: true,
        provider: "grant",
        providerUpdatedAt: new Date(),
      },
    });
    const state = await entitlements().get(organizationId);
    expect(state.status).toBe("active");
    expect(state.limits.members).toBe(14);
    expect(state.banner).toBeNull();
  });
});

describe("quarantined recovered payments", () => {
  const items = [{ priceId: "pri_01hvteam_month_base", quantity: 1 }];
  const otherItems = [{ priceId: "pri_01hvstandard_month_base", quantity: 1 }];
  const sent: Array<{ condition: string; subjectId: string }> = [];
  const alerts = {
    async send(condition: string, subjectId: string) {
      sent.push({ condition, subjectId });
      return true;
    },
  } as unknown as BillingAlerts;
  const database = () => prisma as unknown as PrismaService;

  type Reason = "binding" | "items" | "customer" | "none";

  // One organization with a checkout intent, and a provider that knows its transaction and
  // subscription. Tests change `state` to move the provider on.
  async function world(intentStatus: "creating" | "closed", reason: Reason = "binding") {
    const key = randomUUID().replace(/-/g, "").slice(0, 16);
    const { organizationId } = await seedOrganization("quarantine", new Date("2027-01-01T00:00:00Z"), 1);
    const transactionId = "txn_" + key;
    const subscriptionId = "sub_" + key;
    const customerId = "ctm_" + key;
    const paidCustomerId = reason === "customer" ? "ctm_other_" + key : customerId;
    const paidItems = reason === "items" ? otherItems : items;
    const intent = await prisma.billingCheckoutIntent.create({
      data: {
        organizationId,
        provider: "paddle",
        providerTransactionId: intentStatus === "creating" ? "creating_" + key : transactionId,
        providerCustomerId: customerId,
        plan: "team",
        interval: "month",
        extraSeats: 0,
        expectedItems: items,
        status: intentStatus,
        transactionDispatched: true,
      },
    });
    const state = {
      status: "active" as SubscriptionSnapshot["status"],
      failReads: 0,
      transactionIds: [transactionId],
      checkoutTransaction: { subscriptionId: subscriptionId as string | null, missing: false },
    };
    const snapshot = (status = state.status): SubscriptionSnapshot => ({
      providerSubscriptionId: subscriptionId,
      providerCustomerId: paidCustomerId,
      organizationId: null,
      plan: "team",
      interval: "month",
      status,
      currentPeriodEnd: new Date("2027-07-01T00:00:00Z"),
      cancelAtPeriodEnd: false,
      extraSeats: 0,
      occurredAt: new Date(status === "canceled" ? "2027-02-01T00:00:00Z" : "2027-01-30T00:00:00Z"),
    });
    const provider = {
      name: "paddle",
      async ensureCustomerBound() {
        return {
          status: reason === "binding" ? "ambiguous" : "bound",
          providerCustomerId: customerId,
          taggedOrganizationId: null,
        };
      },
      async parseStoredEvent(payload: { event_id: string; data: { status: SubscriptionSnapshot["status"] } }) {
        return {
          kind: "subscription",
          eventId: payload.event_id,
          type: "subscription.updated",
          snapshot: snapshot(payload.data.status),
        };
      },
      async getSubscription(id: string) {
        if (id !== subscriptionId) return null;
        if (state.failReads > 0) {
          state.failReads -= 1;
          throw new Error("provider unavailable");
        }
        return snapshot();
      },
      async listSubscriptions() {
        return [snapshot()];
      },
      async getTransactionDetails() {
        return {
          status: "completed",
          providerCustomerId: paidCustomerId,
          providerSubscriptionId: subscriptionId,
          items: paidItems,
        };
      },
      async getCheckoutTransaction() {
        const { subscriptionId: linked, missing } = state.checkoutTransaction;
        return missing
          ? null
          : { status: "completed", url: null, providerSubscriptionId: linked, providerCustomerId: paidCustomerId };
      },
      async createCheckoutSession(input: { onBeforeTransactionCreate?: () => Promise<void> }) {
        await input.onBeforeTransactionCreate?.();
        return { url: "https://example.com/pay", providerTransactionId: "txn_new_" + key, providerCustomerId: customerId, items };
      },
      async getSubscriptionLifecycle() {
        const current = snapshot();
        return { providerSubscriptionId: subscriptionId, status: current.status, occurredAt: current.occurredAt };
      },
      async getLastPaidPeriodEnd() {
        return new Date("2027-02-01T00:00:00Z");
      },
      async listSubscriptionTransactionIds(id: string) {
        return id === subscriptionId ? state.transactionIds : [];
      },
      async expectedCheckoutItems() {
        return items;
      },
    } as unknown as BillingProvider;
    const billing = new BillingService(database(), clock, alerts, provider);
    const reconciliation = new BillingReconciliation(database(), provider, billing, alerts, clock);
    let events = 0;
    const enqueue = async (status: SubscriptionSnapshot["status"] = "active") => {
      events += 1;
      const eventId = `evt_${key}_${events}`;
      await billing.enqueueEvent("paddle", {
        eventId,
        type: "subscription.updated",
        payload: { event_id: eventId, data: { id: subscriptionId, status } },
      });
      return eventId;
    };
    return {
      organizationId,
      transactionId,
      subscriptionId,
      customerId,
      paidCustomerId,
      paidItems,
      intent,
      state,
      provider,
      billing,
      reconciliation,
      enqueue,
      readIntent: () => prisma.billingCheckoutIntent.findUniqueOrThrow({ where: { id: intent.id } }),
      readRow: () => prisma.subscription.findUnique({ where: { organizationId } }),
      readEvent: (eventId: string) =>
        prisma.billingEvent.findUniqueOrThrow({
          where: { provider_providerEventId: { provider: "paddle", providerEventId: eventId } },
        }),
    };
  }

  type World = Awaited<ReturnType<typeof world>>;

  async function recover(w: World, reason: Reason, linked: boolean) {
    return commitCreatingAttemptResolution(
      database(),
      w.intent,
      {
        kind: "matched",
        status: "completed",
        ...(reason === "customer" ? { mismatch: true as const } : {}),
        transaction: {
          providerTransactionId: w.transactionId,
          status: "paid",
          providerCustomerId: w.paidCustomerId,
          // A payment can be rejected before the provider has linked its subscription.
          providerSubscriptionId: linked ? w.subscriptionId : null,
          items: w.paidItems,
        },
      },
      w.provider,
    );
  }

  const later = () => {
    clock.current = new Date(clock.current.getTime() + 2 * 60 * 60 * 1000);
  };

  async function deadLetter(w: World, eventId: string) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await expect(w.billing.processStoredEvent("paddle", eventId)).rejects.toThrow();
      later();
    }
    expect(await w.readEvent(eventId)).toMatchObject({ processedAt: null, attempts: 12 });
    expect((await w.readEvent(eventId)).failedAt).not.toBeNull();
  }

  // Runs the SQL exactly as the operator instructions in ee/README.md give it, committing even
  // when the row count says to roll back, and returns the rows each statement changed.
  async function follow(
    heading: string,
    w: World,
    typed: { intentId?: string; subscriptionId?: string } = {},
  ): Promise<number[]> {
    const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
    const section = readme.slice(readme.indexOf("#### " + heading));
    const sql = /```sql\n([\s\S]*?)```/.exec(section)![1]!
      .replaceAll("<subscription id>", typed.subscriptionId ?? w.subscriptionId)
      .replaceAll("<intent id>", typed.intentId ?? w.intent.id)
      .replaceAll("<customer id>", w.paidCustomerId);
    // The interactive transaction stands in for the documented BEGIN and COMMIT.
    return prisma.$transaction(
      sql
        .split(";")
        .map((statement) => statement.trim())
        .filter((statement) => !["", "BEGIN", "COMMIT"].includes(statement))
        .map((statement) => prisma.$executeRawUnsafe(statement)),
    );
  }

  const cases = (["binding", "items", "customer"] as const).flatMap((reason) =>
    [true, false].map((linked) => [reason, linked ? "linked" : "unlinked", linked] as const),
  );

  it.each(cases)(
    "grants nothing after a %s failure (%s) until the documented accept steps run",
    async (reason, _label, linked) => {
      const w = await world("creating", reason);
      expect(await recover(w, reason, linked)).toBe("operator_review");
      const eventId = await w.enqueue();
      sent.length = 0;
      await deadLetter(w, eventId);

      expect(await w.readIntent()).toMatchObject({
        status: "needs_operator",
        providerSubscriptionId: linked ? w.subscriptionId : null,
      });
      expect(await w.readRow()).toBeNull();
      expect(sent).toContainEqual({ condition: "subscription.checkout_intent_mismatch", subjectId: w.intent.id });
      expect(await w.reconciliation.confirmForPurge(w.organizationId)).toBe(false);
      if (linked) {
        // A caller that already resolved the organization does not get in either.
        await expect(
          w.billing.applySnapshot("paddle", {
            ...(await w.provider.getSubscription(w.subscriptionId))!,
            organizationId: w.organizationId,
          }, false),
        ).rejects.toThrow();
        expect(await w.readRow()).toBeNull();
      }

      expect((await follow("Accept the payment", w))[1]).toBe(1);
      await expect(w.billing.processStoredEvent("paddle", eventId)).resolves.toBe("applied");
      expect(await w.readRow()).toMatchObject({ providerSubscriptionId: w.subscriptionId, status: "active" });
      expect(await w.readIntent()).toMatchObject({ status: "completed" });
    },
  );

  it.each(cases)(
    "never grants a payment refused by the documented steps after a %s failure (%s)",
    async (reason, _label, linked) => {
      const w = await world("creating", reason);
      await recover(w, reason, linked);
      const eventId = await w.enqueue();
      await deadLetter(w, eventId);
      expect(await w.reconciliation.confirmForPurge(w.organizationId)).toBe(false);

      w.state.status = "canceled";
      expect((await follow("Refuse the payment", w))[1]).toBe(1);
      expect(await w.readIntent()).toMatchObject({ status: "refused", providerSubscriptionId: w.subscriptionId });
      expect((await w.readEvent(eventId)).processedAt).not.toBeNull();

      const late = await w.enqueue("canceled");
      await expect(w.billing.processStoredEvent("paddle", late)).resolves.toBe("ignored_no_organization");
      await w.reconciliation.reconcileSubscriptions();
      expect(await w.readRow()).toBeNull();
      expect(await w.readIntent()).toMatchObject({ status: "refused" });
      expect(await w.reconciliation.confirmForPurge(w.organizationId)).toBe(true);
    },
  );

  it("never attributes a refused intent that holds no link", async () => {
    const w = await world("closed");
    await prisma.billingCheckoutIntent.update({ where: { id: w.intent.id }, data: { status: "refused" } });
    const late = await w.enqueue("canceled");

    await expect(w.billing.processStoredEvent("paddle", late)).resolves.toBe("ignored_no_organization");
    expect(await w.readRow()).toBeNull();
    expect(await w.readIntent()).toMatchObject({ status: "refused", providerSubscriptionId: null });
  });

  const procedures = ["Accept the payment", "Refuse the payment"];

  async function quarantinedWithEvent() {
    const w = await world("creating", "items");
    await recover(w, "items", false);
    const eventId = await w.enqueue();
    await deadLetter(w, eventId);
    return { w, eventId };
  }

  // Everything an operator mistake could damage.
  async function damageable(w: World, eventId: string) {
    const event = await w.readEvent(eventId);
    return {
      intents: await prisma.billingCheckoutIntent.findMany({
        where: { OR: [{ organizationId: w.organizationId }, { providerSubscriptionId: w.subscriptionId }] },
        orderBy: { id: "asc" },
      }),
      processedAt: event.processedAt,
      failedAt: event.failedAt,
      attempts: event.attempts,
      row: await w.readRow(),
    };
  }

  async function otherOrganization() {
    return (await seedOrganization("other", new Date("2027-01-01T00:00:00Z"), 1)).organizationId;
  }

  it.each(procedures)("changes nothing on a mistyped intent id: %s", async (heading) => {
    const { w, eventId } = await quarantinedWithEvent();
    await prisma.billingCheckoutIntent.create({
      data: {
        organizationId: w.organizationId,
        provider: "paddle",
        providerTransactionId: w.transactionId + "_first",
        providerSubscriptionId: w.subscriptionId,
        plan: "team",
        interval: "month",
        status: "closed",
      },
    });
    const before = await damageable(w, eventId);

    expect(await follow(heading, w, { intentId: "mistyped" })).toEqual([0, 0, 0]);
    expect(await damageable(w, eventId)).toEqual(before);
  });

  it.each(procedures)("changes nothing for a subscription stored for another organization: %s", async (heading) => {
    const { w, eventId } = await quarantinedWithEvent();
    const organizationId = await otherOrganization();
    await prisma.subscription.create({
      data: {
        organizationId,
        provider: "paddle",
        providerSubscriptionId: w.subscriptionId,
        plan: "team",
        interval: "month",
        status: "active",
        providerUpdatedAt: new Date("2027-01-01T00:00:00Z"),
      },
    });
    const before = await damageable(w, eventId);

    expect(await follow(heading, w)).toEqual([0, 0, 0]);
    expect(await damageable(w, eventId)).toEqual(before);
  });

  it.each(procedures)("fails when another organization's intent holds the subscription: %s", async (heading) => {
    const { w, eventId } = await quarantinedWithEvent();
    await prisma.billingCheckoutIntent.create({
      data: {
        organizationId: await otherOrganization(),
        provider: "paddle",
        providerTransactionId: w.transactionId + "_theirs",
        providerSubscriptionId: w.subscriptionId,
        plan: "team",
        interval: "month",
        status: "completed",
      },
    });
    const before = await damageable(w, eventId);

    await expect(follow(heading, w)).rejects.toThrow();
    expect(await damageable(w, eventId)).toEqual(before);
  });

  it.each(procedures)("changes nothing on an intent that is not quarantined: %s", async (heading) => {
    const { w, eventId } = await quarantinedWithEvent();
    await prisma.billingCheckoutIntent.update({
      where: { id: w.intent.id },
      data: { status: heading === "Accept the payment" ? "refused" : "closed" },
    });
    // Another intent of the same organization holds the link, which must stay where it is.
    await prisma.billingCheckoutIntent.create({
      data: {
        organizationId: w.organizationId,
        provider: "paddle",
        providerTransactionId: w.transactionId + "_first",
        providerSubscriptionId: w.subscriptionId,
        plan: "team",
        interval: "month",
        status: "closed",
      },
    });
    const before = await damageable(w, eventId);

    expect(await follow(heading, w)).toEqual([0, 0, 0]);
    expect(await damageable(w, eventId)).toEqual(before);
  });

  it.each([
    ["completed with no subscription", false],
    ["missing", true],
  ])("releases checkout and purge by deleting a refused intent whose transaction is %s", async (_label, missing) => {
    const w = await world("closed");
    await prisma.billingCheckoutIntent.update({ where: { id: w.intent.id }, data: { status: "refused" } });
    w.state.checkoutTransaction = { subscriptionId: null, missing };
    const member = await prisma.member.findFirstOrThrow({ where: { organizationId: w.organizationId } });
    await prisma.user.update({ where: { id: member.userId }, data: { emailVerified: true } });
    const controller = new BillingController(
      {
        hasCredentialHeader: () => false,
        requireOrganizationActor: async () => ({
          via: "session",
          membershipId: member.id,
          organization: { id: w.organizationId },
        }),
      } as unknown as ActorService,
      database(),
      w.provider,
      clock,
      w.billing,
      alerts,
    );
    const request = {
      headers: { "content-type": "application/json", "content-length": "47" },
      body: { plan: "team", interval: "month", extraSeats: 0 },
    };

    await expect(controller.createCheckoutSession(request)).rejects.toMatchObject({
      code: missing ? "PROVIDER_ERROR" : "SUBSCRIPTION_EXISTS",
    });
    expect(await w.reconciliation.confirmForPurge(w.organizationId)).toBe(false);

    expect(await follow("Release a refused payment with no subscription", w)).toEqual([1]);

    expect(await w.reconciliation.confirmForPurge(w.organizationId)).toBe(true);
    await expect(controller.createCheckoutSession(request)).resolves.toEqual({ url: "https://example.com/pay" });
  });

  it.each([
    ["refused first", ["_refused", ""]],
    ["refused last", ["", "_refused"]],
  ])("holds through a closed link when a quarantined transaction is listed with a %s", async (_label, order) => {
    const w = await world("closed");
    await prisma.billingCheckoutIntent.update({ where: { id: w.intent.id }, data: { status: "needs_operator" } });
    for (const [suffix, status, linked] of [["_refused", "refused", false], ["_first", "closed", true]] as const) {
      await prisma.billingCheckoutIntent.create({
        data: {
          organizationId: w.organizationId,
          provider: "paddle",
          providerTransactionId: w.transactionId + suffix,
          ...(linked ? { providerSubscriptionId: w.subscriptionId } : {}),
          plan: "team",
          interval: "month",
          status,
        },
      });
    }
    w.state.transactionIds = order.map((suffix) => w.transactionId + suffix);
    const eventId = await w.enqueue();

    await expect(w.billing.processStoredEvent("paddle", eventId)).rejects.toThrow();
    expect(await w.readRow()).toBeNull();
    expect((await w.readEvent(eventId)).processedAt).toBeNull();
  });

  it.each(["needs_operator", "refused"])(
    "does not grant through a closed link while the subscription's transaction is %s",
    async (status) => {
      const w = await world("closed");
      await prisma.billingCheckoutIntent.update({ where: { id: w.intent.id }, data: { status } });
      await prisma.billingCheckoutIntent.create({
        data: {
          organizationId: w.organizationId,
          provider: "paddle",
          providerTransactionId: w.transactionId + "_first",
          providerSubscriptionId: w.subscriptionId,
          plan: "team",
          interval: "month",
          status: "closed",
        },
      });
      const eventId = await w.enqueue();

      if (status === "refused") {
        await expect(w.billing.processStoredEvent("paddle", eventId)).resolves.toBe("ignored_no_organization");
        expect((await w.readEvent(eventId)).processedAt).not.toBeNull();
      } else {
        await expect(w.billing.processStoredEvent("paddle", eventId)).rejects.toThrow();
        expect((await w.readEvent(eventId)).processedAt).toBeNull();
      }
      expect(await w.readRow()).toBeNull();
    },
  );

  // A checkout closed by expiry or owner cancel can still be paid.
  it("applies a paid closed checkout through reconciliation alone", async () => {
    const w = await world("closed");
    await w.reconciliation.reconcileSubscriptions();

    expect(await w.readRow()).toMatchObject({ providerSubscriptionId: w.subscriptionId, status: "active" });
    expect(await w.readIntent()).toMatchObject({ status: "completed" });
  });

  it("applies a paid closed checkout when the webhook follows reconciliation", async () => {
    const w = await world("closed");
    const eventId = await w.enqueue();
    await w.reconciliation.reconcileSubscriptions();
    await w.billing.processStoredEvent("paddle", eventId);

    expect(await w.readRow()).toMatchObject({ providerSubscriptionId: w.subscriptionId, status: "active" });
  });

  it.each([
    ["a failed provider read over a canceled subscription", "canceled"],
    ["another subscription still live", "active"],
  ])("applies a paid closed checkout after %s", async (_label, oldStatus) => {
    const w = await world("closed");
    await prisma.subscription.create({
      data: {
        organizationId: w.organizationId,
        provider: "paddle",
        providerSubscriptionId: w.subscriptionId + "_old",
        plan: "team",
        interval: "month",
        status: oldStatus as "active" | "canceled",
        providerUpdatedAt: new Date("2027-01-01T00:00:00Z"),
      },
    });
    w.state.failReads = oldStatus === "canceled" ? 1 : 0;
    const eventId = await w.enqueue();
    await w.billing.processStoredEvent("paddle", eventId);
    expect((await w.readRow())?.providerSubscriptionId).toBe(w.subscriptionId + "_old");

    await prisma.subscription.update({ where: { organizationId: w.organizationId }, data: { status: "canceled" } });
    await w.reconciliation.reconcileSubscriptions();

    expect(await w.readRow()).toMatchObject({ providerSubscriptionId: w.subscriptionId, status: "active" });
  });

  it.each([
    ["parks", "items", "needs_operator"],
    ["completes", "none", "completed"],
  ] as const)("%s without the link only when another intent holds it", async (_label, kind, status) => {
    for (const taken of [false, true]) {
      const w = await world("creating", kind);
      if (taken) {
        await prisma.billingCheckoutIntent.create({
          data: {
            organizationId: w.organizationId,
            provider: "paddle",
            providerTransactionId: w.transactionId + "_first",
            providerSubscriptionId: w.subscriptionId,
            plan: "team",
            interval: "month",
            status: "closed",
          },
        });
      }
      await recover(w, kind, true);

      expect(await w.readIntent()).toMatchObject({
        status,
        providerSubscriptionId: taken ? null : w.subscriptionId,
      });
    }
  });
});
