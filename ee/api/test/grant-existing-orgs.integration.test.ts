import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GRANT_ENDS_AT, countGrantTargets, grantExistingOrganizations } from "../src/scripts/grant-existing-orgs.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "../../../apps/api/test/isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("../../../apps/api/", import.meta.url));

let isolated: IsolatedDatabase | undefined;
let prisma: PrismaClient;
const previousDatabaseUrl = process.env.DATABASE_URL;

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  process.env.DATABASE_URL = isolated.databaseUrl;
  await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
  });
  prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
  await prisma.$connect();
});

afterAll(async () => {
  await prisma?.$disconnect();
  if (isolated) {
    await dropIsolatedDatabase(isolated);
  }
  if (previousDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = previousDatabaseUrl;
  }
});

async function seedOrganization(label: string, memberCount: number): Promise<string> {
  const organizationId = randomUUID();
  await prisma.organization.create({
    data: { id: organizationId, name: label, slug: label + "-" + randomUUID().slice(0, 8), createdAt: new Date("2026-12-01T00:00:00Z") },
  });
  for (let i = 0; i < memberCount; i += 1) {
    const userId = randomUUID();
    await prisma.user.create({
      data: { id: userId, name: "User", email: label + i + "-" + randomUUID().slice(0, 8) + "@example.com" },
    });
    await prisma.member.create({
      data: { id: randomUUID(), organizationId, userId, role: i === 0 ? "owner" : "member", createdAt: new Date("2026-12-01T00:00:00Z") },
    });
  }
  return organizationId;
}

describe("grant script", () => {
  it("writes the marker once even when no organization exists, and grants nothing", async () => {
    const dry = await grantExistingOrganizations(prisma, { dryRun: true });
    expect(dry).toMatchObject({ organizations: 0, withoutSubscription: 0, markerExists: false, dryRun: true, granted: 0, markerWritten: false });
    expect(await prisma.billingGrantRun.count()).toBe(0);

    const first = await grantExistingOrganizations(prisma, { dryRun: false });
    expect(first).toMatchObject({ granted: 0, markerWritten: true, markerExists: true });
    expect(await prisma.billingGrantRun.count()).toBe(1);
  });

  it("grants organizations without a row, keeps other rows, and keeps the first marker time on a rerun", async () => {
    await prisma.billingGrantRun.deleteMany();
    const big = await seedOrganization("big", 13);
    const small = await seedOrganization("small", 3);
    const paid = await seedOrganization("paid", 2);
    await prisma.subscription.create({
      data: {
        id: randomUUID(),
        organizationId: paid,
        plan: "standard",
        interval: "month",
        status: "active",
        extraSeats: 0,
        provider: "paddle",
        providerSubscriptionId: "sub_" + randomUUID().slice(0, 8),
        providerUpdatedAt: new Date("2027-01-01T00:00:00Z"),
      },
    });

    const dry = await countGrantTargets(prisma);
    expect(dry).toEqual({ organizations: 3, withoutSubscription: 2, markerExists: false });
    expect(await prisma.subscription.count()).toBe(1);

    const run = await grantExistingOrganizations(prisma, { dryRun: false });
    expect(run).toMatchObject({ granted: 2, markerWritten: true, withoutSubscription: 0 });
    const marker = await prisma.billingGrantRun.findFirstOrThrow();

    const rows = await prisma.subscription.findMany({ where: { provider: "grant" } });
    expect(rows).toHaveLength(2);
    const byOrg = new Map(rows.map((row) => [row.organizationId, row]));
    for (const row of rows) {
      expect(row).toMatchObject({ plan: "team", interval: "year", status: "active", cancelAtPeriodEnd: true, providerCustomerId: null, providerSubscriptionId: null });
      expect(row.currentPeriodEnd?.toISOString()).toBe(GRANT_ENDS_AT.toISOString());
    }
    expect(byOrg.get(big)?.extraSeats).toBe(3);
    expect(byOrg.get(small)?.extraSeats).toBe(0);
    const untouched = await prisma.subscription.findUniqueOrThrow({ where: { organizationId: paid } });
    expect(untouched).toMatchObject({ provider: "paddle", plan: "standard", interval: "month" });

    const again = await grantExistingOrganizations(prisma, { dryRun: false });
    expect(again).toMatchObject({ granted: 0, markerWritten: false });
    expect(await prisma.subscription.count()).toBe(3);
    const markerAfter = await prisma.billingGrantRun.findMany();
    expect(markerAfter).toHaveLength(1);
    expect(markerAfter[0]?.id).toBe(marker.id);
    expect(markerAfter[0]?.ranAt.toISOString()).toBe(marker.ranAt.toISOString());
  });

  it("does not grant an organization created after the first run, and keeps the first marker", async () => {
    const marker = await prisma.billingGrantRun.findFirstOrThrow();
    const late = await seedOrganization("late", 1);
    const run = await grantExistingOrganizations(prisma, { dryRun: false });
    expect(run).toMatchObject({ granted: 0, markerWritten: false, markerExists: true });
    expect(await prisma.subscription.findUnique({ where: { organizationId: late } })).toBeNull();
    expect((await prisma.billingGrantRun.findFirstOrThrow()).ranAt.toISOString()).toBe(marker.ranAt.toISOString());
  });
});
