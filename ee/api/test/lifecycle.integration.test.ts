import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "@factrove/api/dist/app.module.js";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { API_CONFIG, type ApiConfig } from "@factrove/api/dist/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "@factrove/api/dist/storage/blob-store.js";
import { EMAIL_SENDER, type OutboundEmail } from "@factrove/api/dist/mail/email-sender.js";
import { BILLING_ALERT_EMAIL, BillingAlerts } from "../src/billing/alerts.js";
import { BillingService } from "../src/billing/billing.service.js";
import { BILLING_PROVIDER, type SubscriptionSnapshot } from "../src/billing/provider/billing-provider.js";
import { billingApiOptions } from "../src/billing/billing.module.js";
import { CLOCK } from "../src/billing/clock.js";
import { GRANT_ENDS_AT } from "../src/billing/grant.js";
import { LIFECYCLE_LOCK_KEY, LifecycleJob } from "../src/billing/lifecycle.job.js";
import { LIFECYCLE_CONFIG, type LifecycleConfig } from "../src/billing/lifecycle-config.js";
import { CoreOrgPurge, ORG_PURGE, type OrgPurge, type Recheck } from "../src/billing/purge-port.js";
import { BillingReconciliation } from "../src/billing/reconciliation.js";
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

const mailbox = {
  sent: [] as OutboundEmail[],
  failFor: new Set<string>(),
  beforeSend: null as null | ((message: OutboundEmail) => Promise<void>),
  async send(message: OutboundEmail): Promise<void> {
    if (this.beforeSend !== null) await this.beforeSend(message);
    if (this.failFor.has(message.to)) throw new Error("send failed");
    this.sent.push(message);
  },
};

const purgeFake = {
  purged: [] as string[],
  beforeRecheck: null as null | ((id: string) => Promise<void>),
  counts: new Map<string, number>(),
  async countArtifacts(id: string): Promise<number> {
    return this.counts.get(id) ?? 0;
  },
  async purge(id: string, recheck: Recheck): Promise<{ deleted: number; kept: number } | null> {
    if (this.beforeRecheck !== null) await this.beforeRecheck(id);
    if (!(await recheck(prisma))) return null;
    this.purged.push(id);
    return { deleted: this.counts.get(id) ?? 0, kept: 0 };
  },
};

const lifecycleConfig: LifecycleConfig = {
  enabled: false,
  purgeLive: false,
  purgeMaxOrganizations: 5,
  billingUrl: "https://app.example.com/billing",
  runBudgetMs: 20 * 60 * 1000,
};

// Answers the cancellation and purge confirmation reads. Only subscriptions set here exist.
const paddle = {
  paidThrough: new Date(0),
  snapshot: null as SubscriptionSnapshot | null,
  name: "paddle",
  async getSubscription() { return this.snapshot; },
  async getLastPaidPeriodEnd() { return this.paidThrough; },
  async listSubscriptionTransactionIds() { return []; },
  async listSubscriptions() { return []; },
  async listCustomerSubscriptionStates() {
    return this.snapshot === null ? [] : [{ providerSubscriptionId: this.snapshot.providerSubscriptionId, status: this.snapshot.status }];
  },
};

const previousDatabaseUrl = process.env.DATABASE_URL;
let isolated: IsolatedDatabase;
let prisma: PrismaClient;
let app: INestApplication;
let job: LifecycleJob;

const DAY = 24 * 60 * 60 * 1000;
const CREATED = new Date("2027-06-01T00:00:00Z");
const at = (days: number): Date => new Date(CREATED.getTime() + days * DAY);

const notices = (): OutboundEmail[] => mailbox.sent.filter((m) => m.purpose === "Notice email");
const noticesTo = (addresses: string[]): OutboundEmail[] => notices().filter((m) => addresses.includes(m.to));
const alertsSent = (): OutboundEmail[] => mailbox.sent.filter((m) => m.purpose === "Alert email");
const alertWith = (text: string): OutboundEmail[] => alertsSent().filter((m) => m.subject.includes(text));

async function seedOrganization(label: string, createdAt: Date, owners: number, members: number): Promise<{ organizationId: string; ownerEmails: string[]; memberEmails: string[]; ownerUserId: string }> {
  const organizationId = randomUUID();
  await prisma.organization.create({
    data: { id: organizationId, name: label, slug: label + "-" + randomUUID().slice(0, 8), createdAt },
  });
  const ownerEmails: string[] = [];
  const memberEmails: string[] = [];
  let ownerUserId = "";
  for (let i = 0; i < owners + members; i += 1) {
    const role = i < owners ? "owner" : "member";
    const userId = randomUUID();
    const email = label + i + "-" + randomUUID().slice(0, 8) + "@example.com";
    if (role === "owner") {
      ownerEmails.push(email);
      if (ownerUserId === "") ownerUserId = userId;
    } else {
      memberEmails.push(email);
    }
    await prisma.user.create({ data: { id: userId, name: "User", email } });
    await prisma.member.create({ data: { id: randomUUID(), organizationId, userId, role, createdAt } });
  }
  return { organizationId, ownerEmails, memberEmails, ownerUserId };
}

async function addArtifact(organizationId: string, userId: string): Promise<string> {
  const id = randomUUID();
  await prisma.artifact.create({
    data: { id, creatorUserId: userId, organizationId, mimeType: "text/markdown", sizeBytes: 1, objectKey: id + ".md", uploadedAt: new Date() },
  });
  return id;
}

async function addProject(organizationId: string, userId: string): Promise<string> {
  const id = randomUUID();
  await prisma.project.create({
    data: { id, organizationId, createdByUserId: userId, name: "Project" },
  });
  return id;
}

function newJob(orgPurge: OrgPurge): LifecycleJob {
  return new LifecycleJob(
    app.get(PrismaService),
    app.get(CLOCK),
    app.get(EMAIL_SENDER),
    app.get(BillingAlerts),
    orgPurge,
    app.get(LIFECYCLE_CONFIG),
    app.get(BillingReconciliation),
    app.get(BillingService),
  );
}

async function waitForConnectionTermination(pid: number): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < 3_000) {
    const rows = await prisma.$queryRaw<Array<{ active: number }>>`
      SELECT COUNT(*)::int AS active
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid = ${pid}::int
    `;
    if ((rows[0]?.active ?? 0) === 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function addSubscription(organizationId: string, provider: string, currentPeriodEnd: Date): Promise<void> {
  await prisma.subscription.create({
    data: {
      id: randomUUID(),
      organizationId,
      plan: "team",
      interval: "year",
      status: "active",
      extraSeats: 0,
      currentPeriodEnd,
      cancelAtPeriodEnd: provider === "grant",
      provider,
      providerUpdatedAt: new Date(),
    },
  });
}

async function noticeKinds(organizationId: string): Promise<string[]> {
  const rows = await prisma.billingNotice.findMany({ where: { organizationId }, select: { kind: true } });
  return rows.map((row) => row.kind).sort();
}

// A deletion notice the owners received at sentAt, for the access period ending at periodEndsAt.
async function addWarning(organizationId: string, periodEndsAt: Date, sentAt: Date = periodEndsAt): Promise<void> {
  await prisma.billingNotice.create({ data: { id: randomUUID(), organizationId, kind: "access_ended", periodEndsAt, sentAt, deliveredAt: sentAt } });
}

// Runs the job an hour into each day and returns what each run that did something did.
async function runDays(org: { organizationId: string; ownerEmails: string[] }, from: number, to: number, before?: (day: number) => Promise<void>): Promise<[number, string][]> {
  const events: [number, string][] = [];
  for (let day = from; day <= to; day += 1) {
    clock.current = new Date(at(day).getTime() + 60 * 60 * 1000);
    await before?.(day);
    const sent = noticesTo(org.ownerEmails).length;
    const purged = purgeFake.purged.length;
    await job.run();
    for (const message of noticesTo(org.ownerEmails).slice(sent)) events.push([day, message.subject]);
    if (purgeFake.purged.slice(purged).includes(org.organizationId)) {
      events.push([day, "purged"]);
      // The real purge removes the content, so the organization stops being a candidate.
      await prisma.artifact.deleteMany({ where: { organizationId: org.organizationId } });
      await prisma.project.deleteMany({ where: { organizationId: org.organizationId } });
    }
  }
  return events;
}

async function cancelAfterDunning(label: string, renewal: number, cancel: number) {
  const org = await seedOrganization(label, CREATED, 1, 0);
  await addArtifact(org.organizationId, org.ownerUserId);
  const snapshot = (status: "past_due" | "canceled", when: Date): SubscriptionSnapshot => ({
    providerSubscriptionId: "sub-" + label, providerCustomerId: "ctm-" + label, organizationId: org.organizationId, plan: "team", interval: "year", status,
    currentPeriodEnd: at(renewal + 365), cancelAtPeriodEnd: false, extraSeats: 0, occurredAt: when,
  });
  const billing = app.get(BillingService);
  paddle.paidThrough = at(renewal);
  paddle.snapshot = snapshot("past_due", at(renewal - 1));
  await billing.applySnapshot("paddle", paddle.snapshot);
  const before = async (day: number): Promise<void> => {
    if (day !== cancel) return;
    paddle.snapshot = snapshot("canceled", at(day));
    await billing.applySnapshot("paddle", paddle.snapshot);
  };
  return { org, before };
}

const day = (value: number): string => at(value).toISOString().slice(0, 10);

async function addMarker(): Promise<void> {
  await prisma.billingGrantRun.create({ data: { id: randomUUID(), ranAt: new Date("2027-05-01T00:00:00Z") } });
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
    .overrideProvider(BILLING_PROVIDER)
    .useValue(paddle)
    .overrideProvider(CLOCK)
    .useValue(clock)
    .overrideProvider(EMAIL_SENDER)
    .useValue(mailbox)
    .overrideProvider(BILLING_ALERT_EMAIL)
    .useValue("ops@example.com")
    .overrideProvider(ORG_PURGE)
    .useValue(purgeFake)
    .overrideProvider(LIFECYCLE_CONFIG)
    .useValue(lifecycleConfig)
    .compile();
  app = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  await app.init();
  job = app.get(LifecycleJob);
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

beforeEach(async () => {
  mailbox.sent.length = 0;
  mailbox.failFor.clear();
  mailbox.beforeSend = null;
  purgeFake.purged.length = 0;
  purgeFake.counts.clear();
  lifecycleConfig.enabled = false;
  lifecycleConfig.purgeLive = false;
  lifecycleConfig.purgeMaxOrganizations = 5;
  lifecycleConfig.runBudgetMs = 20 * 60 * 1000;
  purgeFake.beforeRecheck = null;
  clock.current = CREATED;
  paddle.snapshot = null;
  // The alert sender remembers recent alerts per process; start each test clean.
  (app.get(BillingAlerts) as unknown as { lastSent: Map<string, number> }).lastSent.clear();
  await prisma.billingGrantRun.deleteMany();
  await prisma.artifact.deleteMany();
  await prisma.project.deleteMany();
  await prisma.apikey.deleteMany();
  await prisma.memberRemovalAudit.deleteMany();
  await prisma.subscription.deleteMany();
  await prisma.organization.deleteMany();
});

describe("lifecycle job", () => {
  it("sends the trial notice to every owner and only once", async () => {
    const org = await seedOrganization("trial-notice", CREATED, 2, 1);
    clock.current = at(11);
    await job.run();
    const sent = noticesTo([...org.ownerEmails, ...org.memberEmails]);
    expect(sent.map((m) => m.to).sort()).toEqual([...org.ownerEmails].sort());
    expect(sent.every((m) => m.subject.includes("ends in 3 days"))).toBe(true);
    expect(await noticeKinds(org.organizationId)).toEqual(["trial_ending"]);
    await job.run();
    expect(noticesTo(org.ownerEmails)).toHaveLength(2);
  });

  it("walks the trial lifecycle one notice at a time", async () => {
    await addMarker();
    const org = await seedOrganization("trial-walk", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    clock.current = at(10);
    await job.run();
    expect(noticesTo(org.ownerEmails)).toHaveLength(0);
    const steps: [number, string][] = [
      [11, "trial_ending"],
      [14, "access_ended"],
      [37, "deletion_7d"],
      [43, "deletion_1d"],
    ];
    let expected: string[] = [];
    for (const [day, kind] of steps) {
      clock.current = at(day);
      await job.run();
      expected = [...expected, kind].sort();
      expect(await noticeKinds(org.organizationId)).toEqual(expected);
      expect(noticesTo(org.ownerEmails)).toHaveLength(expected.length);
    }
    const late = await seedOrganization("trial-late", CREATED, 1, 0);
    await addArtifact(late.organizationId, late.ownerUserId);
    clock.current = at(40);
    await job.run();
    expect(await noticeKinds(late.organizationId)).toEqual(["deletion_7d"]);
  });

  it("sends the grant notices on the grant schedule", async () => {
    await addMarker();
    const org = await seedOrganization("grant-walk", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    await addSubscription(org.organizationId, "grant", new Date("2027-12-13T00:00:00Z"));
    const steps: [string, string][] = [
      ["2027-11-13T00:00:00Z", "grant_ending_30d"],
      ["2027-12-06T00:00:00Z", "grant_ending_7d"],
      ["2027-12-13T00:00:00Z", "access_ended"],
      ["2028-01-05T00:00:00Z", "deletion_7d"],
      ["2028-01-11T00:00:00Z", "deletion_1d"],
    ];
    const seen: string[] = [];
    for (const [when, kind] of steps) {
      clock.current = new Date(when);
      await job.run();
      seen.push(kind);
      expect(await noticeKinds(org.organizationId)).toEqual([...seen].sort());
    }
    expect(noticesTo(org.ownerEmails)).toHaveLength(steps.length);
  });

  it("sends nothing to a paying organization", async () => {
    const org = await seedOrganization("paying", CREATED, 1, 0);
    await addSubscription(org.organizationId, "paddle", new Date("2028-06-01T00:00:00Z"));
    for (const when of ["2027-06-12T00:00:00Z", "2027-07-16T00:00:00Z", "2027-11-01T00:00:00Z"]) {
      clock.current = new Date(when);
      await job.run();
    }
    expect(await noticeKinds(org.organizationId)).toEqual([]);
    expect(noticesTo(org.ownerEmails)).toHaveLength(0);
  });

  it("retries a notice when every send fails and records it when one owner got it", async () => {
    const org = await seedOrganization("send-fail", CREATED, 1, 0);
    clock.current = at(11);
    mailbox.failFor.add(org.ownerEmails[0]);
    const failed = await job.run();
    expect(failed.noticeFailures).toBeGreaterThanOrEqual(1);
    expect(noticesTo(org.ownerEmails)).toHaveLength(0);
    expect(await noticeKinds(org.organizationId)).toEqual([]);
    mailbox.failFor.clear();
    await job.run();
    expect(noticesTo(org.ownerEmails)).toHaveLength(1);
    expect(await noticeKinds(org.organizationId)).toEqual(["trial_ending"]);

    const two = await seedOrganization("send-partial", CREATED, 2, 0);
    mailbox.failFor.add(two.ownerEmails[0]);
    await job.run();
    expect(await noticeKinds(two.organizationId)).toEqual(["trial_ending"]);
    expect(noticesTo([two.ownerEmails[1]])).toHaveLength(1);
    expect(alertWith("notice.partial").length).toBeGreaterThanOrEqual(1);
  });

  it("alerts when an organization has no owner", async () => {
    const org = await seedOrganization("no-owner", CREATED, 0, 1);
    clock.current = at(11);
    await job.run();
    expect(await noticeKinds(org.organizationId)).toEqual([]);
    const alerts = alertWith("notice.no_owner");
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(alerts.every((m) => m.to === "ops@example.com")).toBe(true);
  });

  it("does not delete anything without the marker, and only reports in dry run", async () => {
    const org = await seedOrganization("purge-dry", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    await addWarning(org.organizationId, at(14));
    clock.current = at(45);
    lifecycleConfig.purgeLive = true;
    await job.run();
    expect(purgeFake.purged).toEqual([]);
    expect(alertWith("purge.marker_missing")).toHaveLength(1);

    await addMarker();
    lifecycleConfig.purgeLive = false;
    const dry = await job.run();
    expect(purgeFake.purged).toEqual([]);
    expect(alertWith("purge.dry_run").length).toBeGreaterThanOrEqual(1);
    expect(dry.purgeCandidates).toBeGreaterThanOrEqual(1);

    lifecycleConfig.purgeLive = true;
    const live = await job.run();
    expect(purgeFake.purged.filter((id) => id === org.organizationId)).toHaveLength(1);
    expect(live.purged).toBeGreaterThanOrEqual(1);
  });

  it("warns and purges organizations that contain only projects", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("project-only-purge", CREATED, 1, 0);
    await addProject(org.organizationId, org.ownerUserId);
    const events = await runDays(org, 10, 46);
    expect(events.map(([d]) => d)).toEqual([11, 14, 37, 43, 44]);
    expect(events[4][1]).toBe("purged");
    expect(await prisma.project.count({ where: { organizationId: org.organizationId } })).toBe(0);
  });

  it("never purges a paying, in-trial or pre-marker organization, and purges an expired grant", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const paying = await seedOrganization("keep-paying", CREATED, 1, 0);
    await addSubscription(paying.organizationId, "paddle", new Date("2028-06-01T00:00:00Z"));
    await addArtifact(paying.organizationId, paying.ownerUserId);
    const early = await seedOrganization("keep-early", new Date("2027-04-01T00:00:00Z"), 1, 0);
    await addArtifact(early.organizationId, early.ownerUserId);
    await addWarning(early.organizationId, new Date("2027-04-15T00:00:00Z"));
    const earlyGrant = await seedOrganization("grant-too-early", CREATED, 1, 0);
    await addSubscription(earlyGrant.organizationId, "grant", new Date("2027-05-15T00:00:00Z"));
    await addArtifact(earlyGrant.organizationId, earlyGrant.ownerUserId);
    await addWarning(earlyGrant.organizationId, new Date("2027-05-15T00:00:00Z"));
    clock.current = at(45);
    await job.run();
    expect(purgeFake.purged).not.toContain(paying.organizationId);
    expect(purgeFake.purged).not.toContain(early.organizationId);
    expect(purgeFake.purged).not.toContain(earlyGrant.organizationId);
    expect(alertWith("purge.predates_grant_run").length).toBeGreaterThanOrEqual(1);
    expect(alertWith("purge.inconsistent_row").length).toBeGreaterThanOrEqual(1);

    const expiredGrant = await seedOrganization("purge-grant", CREATED, 1, 0);
    await addSubscription(expiredGrant.organizationId, "grant", GRANT_ENDS_AT);
    await addArtifact(expiredGrant.organizationId, expiredGrant.ownerUserId);
    await addWarning(expiredGrant.organizationId, GRANT_ENDS_AT);
    clock.current = new Date("2028-02-01T00:00:00Z");
    await job.run();
    expect(purgeFake.purged).toContain(expiredGrant.organizationId);
    expect(purgeFake.purged).not.toContain(earlyGrant.organizationId);
    purgeFake.purged.length = 0;

    purgeFake.purged.length = 0;
    const inTrial = await seedOrganization("keep-trial", CREATED, 1, 0);
    await addArtifact(inTrial.organizationId, inTrial.ownerUserId);
    clock.current = at(30);
    await job.run();
    expect(purgeFake.purged).not.toContain(inTrial.organizationId);
  });

  it("purges at most the configured number of organizations per run", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    lifecycleConfig.purgeMaxOrganizations = 1;
    const ids: string[] = [];
    for (const label of ["cap-a", "cap-b"]) {
      const org = await seedOrganization(label, CREATED, 1, 0);
      await addArtifact(org.organizationId, org.ownerUserId);
      await addWarning(org.organizationId, at(14));
      ids.push(org.organizationId);
    }
    clock.current = at(45);
    await job.run();
    expect(purgeFake.purged.filter((id) => ids.includes(id))).toHaveLength(1);
    expect(alertWith("purge.cap_exceeded").length).toBeGreaterThanOrEqual(1);
  });

  it("does not purge an organization whose access is restored before the claim", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("restored", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    await addWarning(org.organizationId, at(14));
    purgeFake.beforeRecheck = async (id) => {
      if (id === org.organizationId) await addSubscription(id, "paddle", new Date("2028-06-01T00:00:00Z"));
    };
    clock.current = at(45);
    const summary = await job.run();
    expect(purgeFake.purged).not.toContain(org.organizationId);
    expect(summary.purgeCandidates).toBeGreaterThanOrEqual(1);
  });

  it("skips and reports rows without a verified access end or with a shortened deletion date", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const noEnd = await seedOrganization("no-end", CREATED, 1, 0);
    await prisma.subscription.create({
      data: { id: randomUUID(), organizationId: noEnd.organizationId, plan: "team", interval: "month", status: "canceled", extraSeats: 0, currentPeriodEnd: null, cancelAtPeriodEnd: false, provider: "paddle", providerUpdatedAt: new Date("2027-05-01T00:00:00Z") },
    });
    const shortened = await seedOrganization("shortened", CREATED, 1, 0);
    await prisma.subscription.create({
      data: { id: randomUUID(), organizationId: shortened.organizationId, plan: "team", interval: "month", status: "paused", extraSeats: 0, currentPeriodEnd: null, cancelAtPeriodEnd: false, provider: "paddle", providerUpdatedAt: new Date("2027-05-01T00:00:00Z"), deletesAt: new Date("2027-05-02T00:00:00Z") },
    });
    await addArtifact(noEnd.organizationId, noEnd.ownerUserId);
    await addArtifact(shortened.organizationId, shortened.ownerUserId);
    clock.current = at(45);
    await job.run();
    expect(purgeFake.purged).not.toContain(noEnd.organizationId);
    expect(purgeFake.purged).not.toContain(shortened.organizationId);
    expect(alertWith("purge.inconsistent_row").length).toBeGreaterThanOrEqual(2);
  });

  it("does not announce a deletion date for an organization the purge will skip", async () => {
    await addMarker();
    const early = await seedOrganization("early-notice", new Date("2027-04-01T00:00:00Z"), 1, 0);
    clock.current = new Date("2027-05-10T00:00:00Z");
    await job.run();
    expect(await noticeKinds(early.organizationId)).toEqual([]);
    expect(noticesTo(early.ownerEmails)).toHaveLength(0);
  });

  it("stops sending notices once the lifecycle lock is no longer held", async () => {
    const org = await seedOrganization("lock-lost-notice", CREATED, 2, 0);
    clock.current = at(11);
    mailbox.beforeSend = async (message) => {
      if (message.purpose === "Notice email") {
        (job as unknown as { lockPid: number }).lockPid = -1;
      }
    };
    const summary = await job.run();
    expect(noticesTo(org.ownerEmails)).toHaveLength(1);
    expect(summary.budgetExceeded).toBe(true);
    expect(await noticeKinds(org.organizationId)).toEqual(["trial_ending"]);
  });

  it.each([29, 30])("gives the full deletion delay after a failed renewal is canceled on day %i", async (cancelDay) => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const cancel = 100 + cancelDay;
    const { org, before } = await cancelAfterDunning("dunning-" + cancelDay, 100, cancel);
    const events = await runDays(org, 100, cancel + 32, before);
    expect(events.map(([d]) => d)).toEqual([cancel, cancel + 23, cancel + 29, cancel + 30]);
    expect(events[0][1]).toContain("has ended");
    expect(events[1][1]).toContain(day(cancel + 30));
    expect(events[3][1]).toBe("purged");
  });

  it("keeps the schedule of a cancellation at the period end", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const { org, before } = await cancelAfterDunning("period-end", 100, 100);
    const events = await runDays(org, 100, 132, before);
    expect(events.map(([d]) => d)).toEqual([100, 123, 129, 130]);
    expect(events[3][1]).toBe("purged");
  });

  it("purges a warned trial on the normal schedule", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("normal-purge", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    const events = await runDays(org, 10, 46);
    expect(events.map(([d]) => d)).toEqual([11, 14, 37, 43, 44]);
    expect(events[4][1]).toBe("purged");
  });

  it.each([
    ["long after the deletion date", 60],
    ["a few days before the deletion date", 40],
  ])("warns first and waits a week when the job is enabled %s", async (_name, start) => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("late-" + start, CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    const events = await runDays(org, start, start + 10);
    expect(events.map(([d]) => d)).toEqual([start, start + 6, start + 7]);
    const stated = day(start + 7) + " 01:00:00 UTC";
    expect(events[0][1]).toContain(stated);
    expect(events[1][1]).toContain(stated);
    expect(events[2][1]).toBe("purged");
    const [first] = await prisma.billingNotice.findMany({ where: { organizationId: org.organizationId }, orderBy: { sentAt: "asc" } });
    expect(first.sentAt).toEqual(new Date(at(start).getTime() + 60 * 60 * 1000));
    expect(first.deliveredAt).toEqual(first.sentAt);
  });

  it("counts only warned organizations in a dry run", async () => {
    await addMarker();
    const org = await seedOrganization("dry-unwarned", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    clock.current = at(60);
    expect((await job.run()).purgeCandidates).toBe(0);
    expect(alertWith("purge.dry_run")).toHaveLength(0);
    clock.current = at(66);
    expect((await job.run()).purgeCandidates).toBe(0);
    clock.current = at(67);
    expect((await job.run()).purgeCandidates).toBe(1);
  });

  it("never purges while no owner has received the warning", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const unowned = await seedOrganization("unwarned-no-owner", CREATED, 0, 1);
    const [member] = await prisma.member.findMany({ where: { organizationId: unowned.organizationId } });
    await addArtifact(unowned.organizationId, member.userId);
    const org = await seedOrganization("unwarned-send-fail", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    mailbox.failFor.add(org.ownerEmails[0]);
    expect(await runDays(org, 60, 70)).toEqual([]);
    expect(purgeFake.purged).toEqual([]);
    expect(await noticeKinds(org.organizationId)).toEqual([]);
    expect(await noticeKinds(unowned.organizationId)).toEqual([]);
    mailbox.failFor.clear();
    expect((await runDays(org, 71, 80)).map(([d]) => d)).toEqual([71, 77, 78]);
    expect(purgeFake.purged).toEqual([org.organizationId]);
  });

  it("sends a notice again when an interrupted run left it claimed but unsent", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("stale-claim", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    await prisma.billingNotice.create({ data: { id: randomUUID(), organizationId: org.organizationId, kind: "deletion_7d", periodEndsAt: at(14), sentAt: new Date("9999-01-01T00:00:00Z") } });
    expect((await runDays(org, 60, 68)).map(([d]) => d)).toEqual([60, 66, 67]);
  });

  it("does not purge when the warning is gone by the time of the claim", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("warning-gone", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    await addWarning(org.organizationId, at(14));
    purgeFake.beforeRecheck = async (id) => {
      await prisma.billingNotice.deleteMany({ where: { organizationId: id } });
    };
    clock.current = at(45);
    const summary = await job.run();
    expect(summary.purgeCandidates).toBe(1);
    expect(purgeFake.purged).toEqual([]);
  });

  it("keeps an extended deletion date across later revisions of a paused subscription", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("extended", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    const billing = app.get(BillingService);
    const revision = (status: "paused" | "canceled", when: Date): SubscriptionSnapshot => ({
      providerSubscriptionId: "sub-extended", providerCustomerId: "ctm-extended", organizationId: org.organizationId, plan: "team", interval: "year", status,
      currentPeriodEnd: null, cancelAtPeriodEnd: false, extraSeats: 0, occurredAt: when,
    });
    const row = () => prisma.subscription.findUniqueOrThrow({ where: { organizationId: org.organizationId } });
    paddle.snapshot = revision("paused", at(100));
    await billing.applySnapshot("paddle", paddle.snapshot);
    await prisma.subscription.update({ where: { organizationId: org.organizationId }, data: { deletesAt: at(190) } });
    expect((await runDays(org, 100, 100))[0][1]).toContain("has ended");
    paddle.snapshot = revision("paused", at(110));
    expect(await billing.applySnapshot("paddle", paddle.snapshot)).toBe("applied");
    expect((await row()).deletesAt).toEqual(at(190));
    expect((await runDays(org, 110, 191)).map(([d]) => d)).toEqual([183, 189]);
    expect(purgeFake.purged).not.toContain(org.organizationId);

    // A cancellation whose own grace period ends later than the stored date replaces it.
    paddle.paidThrough = at(100);
    paddle.snapshot = revision("canceled", at(200));
    await billing.applySnapshot("paddle", paddle.snapshot);
    expect((await row()).deletesAt).toBeNull();
  });

  it("alerts when no owner could be sent a notice", async () => {
    const org = await seedOrganization("undelivered", CREATED, 2, 0);
    for (const email of org.ownerEmails) mailbox.failFor.add(email);
    clock.current = at(11);
    await job.run();
    expect(alertWith("notice.undelivered").length).toBeGreaterThanOrEqual(1);
    expect(await noticeKinds(org.organizationId)).toEqual([]);
  });

  it("sends no deletion reminders while there is nothing to delete, and warns if something turns up", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const normal = await seedOrganization("empty-normal", CREATED, 1, 0);
    expect((await runDays(normal, 10, 46)).map(([d]) => d)).toEqual([11, 14]);
    const late = await seedOrganization("empty-late", CREATED, 1, 0);
    const unowned = await seedOrganization("empty-unowned", CREATED, 0, 1);
    expect(await runDays(late, 60, 70)).toEqual([]);
    expect(await noticeKinds(late.organizationId)).toEqual([]);
    expect(await noticeKinds(unowned.organizationId)).toEqual([]);
    expect(alertWith("notice.no_owner").filter((m) => m.text.includes(unowned.organizationId))).toEqual([]);
    await addArtifact(late.organizationId, late.ownerUserId);
    expect((await runDays(late, 71, 80)).map(([d]) => d)).toEqual([71, 77, 78]);
  });

  it("sends the final notice a day ahead when a later run comes a few minutes earlier", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("early-run", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    const runAt = async (dayNumber: number, minutes: number): Promise<number> => {
      clock.current = new Date(at(dayNumber).getTime() + minutes * 60 * 1000);
      await job.run();
      return noticesTo(org.ownerEmails).length;
    };
    expect(await runAt(60, 60)).toBe(1);
    expect(await runAt(66, 50)).toBe(2);
    expect(await runAt(67, 55)).toBe(2);
    expect(purgeFake.purged).not.toContain(org.organizationId);
    await runAt(68, 45);
    expect(purgeFake.purged).toContain(org.organizationId);
  });

  it("does not purge right after a final notice that went out late", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("late-final", CREATED, 1, 0);
    await addArtifact(org.organizationId, org.ownerUserId);
    await addWarning(org.organizationId, at(14));
    clock.current = new Date(at(44).getTime() - 60 * 1000);
    await job.run();
    expect(noticesTo(org.ownerEmails)).toHaveLength(1);
    clock.current = new Date(at(44).getTime() + 60 * 1000);
    await job.run();
    expect(purgeFake.purged).not.toContain(org.organizationId);
    clock.current = at(45);
    await job.run();
    expect(purgeFake.purged).toContain(org.organizationId);
  });

  it("stops starting work when the run budget is spent", async () => {
    const org = await seedOrganization("budget", CREATED, 1, 0);
    clock.current = at(11);
    lifecycleConfig.runBudgetMs = -1;
    const summary = await job.run();
    expect(summary.ran).toBe(true);
    expect(summary.budgetExceeded).toBe(true);
    expect(await noticeKinds(org.organizationId)).toEqual([]);
  });

  it("skips purge when a checkout intent is created after confirmation", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("intent-after-confirm", CREATED, 1, 0);
    await addSubscription(org.organizationId, "grant", GRANT_ENDS_AT);
    await addArtifact(org.organizationId, org.ownerUserId);
    await addWarning(org.organizationId, GRANT_ENDS_AT);
    clock.current = new Date("2028-02-01T00:00:00Z");
    purgeFake.beforeRecheck = async (id) => {
      if (id !== org.organizationId) return;
      await prisma.billingCheckoutIntent.create({
        data: {
          id: randomUUID(),
          organizationId: id,
          provider: "paddle",
          providerTransactionId: "txn-" + randomUUID(),
          providerSubscriptionId: null,
          plan: "team",
          interval: "month",
          extraSeats: 0,
          status: "open",
        },
      });
    };
    const summary = await job.run();
    expect(purgeFake.purged).not.toContain(org.organizationId);
    expect(summary.purged).toBe(0);
  });

  it("claims and deletes the content through the real purge port only while the recheck holds", async () => {
    const port = app.get(CoreOrgPurge);
    const kept = await seedOrganization("real-kept", CREATED, 1, 0);
    await addArtifact(kept.organizationId, kept.ownerUserId);
    expect(await port.purge(kept.organizationId, async () => false, () => false)).toBeNull();
    expect(await prisma.artifact.count({ where: { organizationId: kept.organizationId, deletionClaim: null } })).toBe(1);

    const gone = await seedOrganization("real-gone", CREATED, 1, 0);
    await addArtifact(gone.organizationId, gone.ownerUserId);
    expect(await port.purge(gone.organizationId, async () => true, () => false)).toEqual({ deleted: 1, kept: 0 });
    expect(await prisma.artifact.count({ where: { organizationId: gone.organizationId } })).toBe(0);

    const stopped = await seedOrganization("real-stopped", CREATED, 1, 0);
    await addArtifact(stopped.organizationId, stopped.ownerUserId);
    expect(await port.purge(stopped.organizationId, async () => true, () => true)).toEqual({ deleted: 0, kept: 1 });
    expect(await prisma.artifact.count({ where: { organizationId: stopped.organizationId } })).toBe(1);

    const projectOnly = await seedOrganization("real-project-only", CREATED, 1, 0);
    await addProject(projectOnly.organizationId, projectOnly.ownerUserId);
    expect(await port.purge(projectOnly.organizationId, async () => true, () => false)).toEqual({ deleted: 0, kept: 0 });
    expect(await prisma.project.count({ where: { organizationId: projectOnly.organizationId } })).toBe(0);
  });

  it("keeps projects and artifact links when the purge recheck rejects", async () => {
    const port = app.get(CoreOrgPurge);
    const rejected = await seedOrganization("real-recheck-rejected", CREATED, 1, 0);
    const rejectedProjectId = await addProject(rejected.organizationId, rejected.ownerUserId);
    const rejectedArtifactId = await addArtifact(rejected.organizationId, rejected.ownerUserId);
    await prisma.artifact.update({ where: { id: rejectedArtifactId }, data: { projectId: rejectedProjectId } });
    expect(await port.purge(rejected.organizationId, async () => false, () => false)).toBeNull();
    expect((await prisma.project.findUnique({ where: { id: rejectedProjectId } }))?.organizationId).toBe(rejected.organizationId);
    expect(await prisma.artifact.findUnique({ where: { id: rejectedArtifactId }, select: { projectId: true, deletionClaim: true } })).toEqual({
      projectId: rejectedProjectId,
      deletionClaim: null,
    });

    const rolled = await seedOrganization("real-recheck-rolled", CREATED, 1, 0);
    const rolledProjectId = await addProject(rolled.organizationId, rolled.ownerUserId);
    const rolledArtifactId = await addArtifact(rolled.organizationId, rolled.ownerUserId);
    await prisma.artifact.update({ where: { id: rolledArtifactId }, data: { projectId: rolledProjectId } });
    let checks = 0;
    expect(await port.purge(rolled.organizationId, async () => checks++ === 0, () => false)).toBeNull();
    expect((await prisma.project.findUnique({ where: { id: rolledProjectId } }))?.organizationId).toBe(rolled.organizationId);
    expect(await prisma.artifact.findUnique({ where: { id: rolledArtifactId }, select: { projectId: true, deletionClaim: true } })).toEqual({
      projectId: rolledProjectId,
      deletionClaim: null,
    });
  });

  it("rolls back project deletion and claims when eligibility is lost while the delete waits", async () => {
    const port = app.get(CoreOrgPurge);
    const org = await seedOrganization("real-recheck-delete-wait", CREATED, 1, 0);
    const projectId = await addProject(org.organizationId, org.ownerUserId);
    const artifactId = await addArtifact(org.organizationId, org.ownerUserId);
    await prisma.artifact.update({ where: { id: artifactId }, data: { projectId } });

    let locked = (): void => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 20_000 });
    await isLocked;

    let eligible = true;
    const purge = port.purge(org.organizationId, async () => eligible, () => false);
    const started = Date.now();
    let waiting = false;
    while (Date.now() - started < 3_000) {
      const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
        SELECT COUNT(*)::int AS waiting
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND state = 'active'
          AND wait_event_type = 'Lock'
          AND query ILIKE '%DELETE%'
          AND query ILIKE '%project%'
      `;
      if (Number(rows[0]?.waiting ?? 0) > 0) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);

    eligible = false;
    release();
    await lock;

    expect(await purge).toBeNull();
    expect((await prisma.project.findUnique({ where: { id: projectId } }))?.organizationId).toBe(org.organizationId);
    expect(await prisma.artifact.findUnique({ where: { id: artifactId }, select: { projectId: true, deletionClaim: true } })).toEqual({
      projectId,
      deletionClaim: null,
    });
  });

  it("rolls back a purge interrupted before commit and succeeds on retry", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("purge-terminated", CREATED, 1, 0);
    const artifactId = await addArtifact(org.organizationId, org.ownerUserId);
    const projectId = await addProject(org.organizationId, org.ownerUserId);
    await prisma.artifact.update({ where: { id: artifactId }, data: { projectId } });
    await addWarning(org.organizationId, at(14));
    clock.current = at(45);

    const port = app.get(CoreOrgPurge);
    let rechecks = 0;
    let reachedFinal = () => {};
    const finalRechecked = new Promise<void>((resolve) => {
      reachedFinal = resolve;
    });
    let releaseFinal = () => {};
    const finalReleased = new Promise<void>((resolve) => {
      releaseFinal = resolve;
    });
    const purgeSession: { pid?: number } = {};
    const pausedPort: OrgPurge = {
      countArtifacts: (id) => port.countArtifacts(id),
      purge: (id, recheck, shouldStop, deadlineExceeded) =>
        port.purge(
          id,
          async (db) => {
            const eligible = await recheck(db);
            rechecks += 1;
            if (eligible && rechecks === 2) {
              const [session] = await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
              purgeSession.pid = session?.pid ?? -1;
              reachedFinal();
              await finalReleased;
            }
            return eligible;
          },
          shouldStop,
          deadlineExceeded,
        ),
    };
    const interruptedJob = newJob(pausedPort);

    const interruptedRun = interruptedJob.run();
    await finalRechecked;

    // The purge transaction holds the lifecycle lock, so another lifecycle run cannot start.
    const concurrentRun = await newJob(port).run();
    expect(concurrentRun.ran).toBe(false);
    expect(concurrentRun.purged).toBe(0);

    // Terminate the connection doing the purge before it can commit.
    const pid = purgeSession.pid ?? -1;
    expect(pid).toBeGreaterThan(0);
    const [terminated] = await prisma.$queryRaw<Array<{ terminated: boolean }>>`
      SELECT pg_terminate_backend(${pid}::int) AS terminated
    `;
    expect(terminated?.terminated).toBe(true);
    expect(await waitForConnectionTermination(pid)).toBe(true);
    releaseFinal();
    const interrupted = await interruptedRun;

    expect(interrupted.purged).toBe(0);
    expect((await prisma.project.findUnique({ where: { id: projectId } }))?.organizationId).toBe(org.organizationId);
    expect(await prisma.artifact.findUnique({ where: { id: artifactId }, select: { projectId: true, deletionClaim: true } })).toEqual({
      projectId,
      deletionClaim: null,
    });

    const retry = await newJob(port).run();
    expect(retry.purged).toBe(1);
    expect(retry.artifactsDeleted).toBe(1);
    expect(await prisma.project.count({ where: { organizationId: org.organizationId } })).toBe(0);
    expect(await prisma.artifact.count({ where: { organizationId: org.organizationId } })).toBe(0);
  });

  it("rolls back the claim and project delete when the deadline passes during the final recheck", async () => {
    await addMarker();
    lifecycleConfig.purgeLive = true;
    const org = await seedOrganization("deadline-recheck", CREATED, 1, 0);
    const artifactId = await addArtifact(org.organizationId, org.ownerUserId);
    const projectId = await addProject(org.organizationId, org.ownerUserId);
    await prisma.artifact.update({ where: { id: artifactId }, data: { projectId } });
    await addWarning(org.organizationId, at(14));
    clock.current = at(45);

    const port = app.get(CoreOrgPurge);
    let rechecks = 0;
    const deadlineJobRef: { job?: LifecycleJob } = {};
    const deadlineJob = newJob({
      countArtifacts: (id) => port.countArtifacts(id),
      purge: (id, recheck, shouldStop, deadlineExceeded) =>
        port.purge(
          id,
          async (db) => {
            const eligible = await recheck(db);
            rechecks += 1;
            if (eligible && rechecks === 2) {
              (deadlineJobRef.job as unknown as { deadline: number }).deadline = Date.now() - 1;
            }
            return eligible;
          },
          shouldStop,
          deadlineExceeded,
        ),
    });
    deadlineJobRef.job = deadlineJob;

    await deadlineJob.run();
    expect((await prisma.project.findUnique({ where: { id: projectId } }))?.organizationId).toBe(org.organizationId);
    expect(await prisma.artifact.findUnique({ where: { id: artifactId }, select: { projectId: true, deletionClaim: true } })).toEqual({
      projectId,
      deletionClaim: null,
    });
  });

  it("does not announce deletion in a notice when the subscription row is inconsistent", async () => {
    await addMarker();
    const org = await seedOrganization("notice-inconsistent", CREATED, 1, 0);
    await prisma.subscription.create({
      data: { id: randomUUID(), organizationId: org.organizationId, plan: "team", interval: "month", status: "paused", extraSeats: 0, currentPeriodEnd: null, cancelAtPeriodEnd: false, provider: "paddle", providerUpdatedAt: new Date("2027-05-01T00:00:00Z"), deletesAt: new Date("2027-05-02T00:00:00Z") },
    });
    clock.current = at(10);
    await job.run();
    expect(await noticeKinds(org.organizationId)).toEqual([]);
  });

  it("deletes only processed events older than the retention period", async () => {
    clock.current = at(200);
    const event = async (suffix: string, processedAt: Date | null, receivedAt: Date) =>
      prisma.billingEvent.create({
        data: { id: randomUUID(), provider: "test", providerEventId: "retention-" + suffix + "-" + randomUUID(), type: "t", payload: {}, receivedAt, processedAt },
      });
    const old = await event("old", new Date(clock.current.getTime() - 100 * DAY), new Date(clock.current.getTime() - 100 * DAY));
    const recent = await event("recent", new Date(clock.current.getTime() - 10 * DAY), new Date(clock.current.getTime() - 10 * DAY));
    const unprocessed = await event("unprocessed", null, new Date(clock.current.getTime() - 100 * DAY));
    await job.run();
    const left = await prisma.billingEvent.findMany({ where: { id: { in: [old.id, recent.id, unprocessed.id] } }, select: { id: true } });
    expect(left.map((row) => row.id).sort()).toEqual([recent.id, unprocessed.id].sort());
  });

  it("lets only one instance run at a time", async () => {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY}::bigint)`;
        const summary = await job.run();
        expect(summary.ran).toBe(false);
      },
      { timeout: 60_000 },
    );
    const after = await job.run();
    expect(after.ran).toBe(true);
  });
});
