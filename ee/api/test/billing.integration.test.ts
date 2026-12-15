import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "@factrove/api/dist/app.module.js";
import { API_CONFIG, type ApiConfig } from "@factrove/api/dist/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "@factrove/api/dist/storage/blob-store.js";
import { ENTITLEMENTS, type EntitlementCheck } from "@factrove/api/dist/entitlements/index.js";
import { ApiErrorException } from "@factrove/api/dist/services/api-error.js";
import { type EntitlementAction } from "@factrove/contracts";
import { billingApiOptions } from "../src/billing/billing.module.js";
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
