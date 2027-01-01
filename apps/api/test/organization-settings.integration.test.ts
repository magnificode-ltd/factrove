import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { EMAIL_SENDER, type EmailSender, type OutboundEmail } from "../src/mail/email-sender.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE } from "../src/storage/blob-store.js";
import { createFirstOrganization, createSessionApiKey, signUp, TEST_AUTH_SECRET } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));

const DAY = 86_400;
const DAYS_30 = 30 * DAY;
const DAYS_90 = 90 * DAY;
const DAYS_365 = 365 * DAY;
const ORIGIN = "http://localhost:3000";

const config: ApiConfig = {
  host: "127.0.0.1",
  port: 3001,
  webOrigin: ORIGIN,
  apiPublicOrigin: "http://localhost:3001",
  publicBaseUrl: ORIGIN,
  authSecret: TEST_AUTH_SECRET,
  authCookieDomain: null,
  trustedProxies: ["127.0.0.1"],
  shareTokenKey: null,
  turnstileSecret: null,
  google: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: false,
};

const sent: OutboundEmail[] = [];
const sender: EmailSender = {
  async send(message) {
    sent.push(message);
  },
};

type Person = { userId: string; email: string; name: string; cookie: string };
type Org = Person & { organizationId: string };
// The fields these tests read from settings, preview, create, and error responses.
type JsonBody = {
  id: string;
  key: string;
  code: string;
  message: string;
  error: { code: string };
  expiresAt: string;
  apiKeys: Array<{ id: string }>;
  shortenedApiKeys: number;
};

describe("organization settings: API key lifetime limit", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let prisma: PrismaClient;
  let app: INestApplication;
  let baseUrl = "";
  let sequence = 0;

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = TEST_AUTH_SECRET;
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
      .overrideProvider(API_CONFIG)
      .useValue(config)
      .overrideProvider(BLOB_STORE)
      .useValue({})
      .overrideProvider(EMAIL_SENDER)
      .useValue(sender)
      .compile();
    app = moduleRef.createNestApplication({ logger: false, bodyParser: false });
    configureHttpApp(app);
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (address === null || typeof address === "string") {
      throw new Error("The test server did not bind a port.");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app?.close();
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

  it("lets any member read, and only an owner with a browser session change, the settings", async () => {
    const ada = await owner("authz");
    const bea = await addMember(ada, "Bea");
    const key = await createSessionApiKey(baseUrl, ada.cookie, "cli");

    for (const person of [ada, bea]) {
      const read = await call("GET", "/organization/settings", person.cookie);
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ apiKeyMaxExpiresIn: null });
    }
    const memberPatch = await call("PATCH", "/organization/settings", bea.cookie, { apiKeyMaxExpiresIn: DAYS_30 });
    expect(memberPatch.status).toBe(403);
    expect(memberPatch.body.error.code).toBe("FORBIDDEN");
    const memberPreview = await call("GET", `/organization/settings/preview?apiKeyMaxExpiresIn=${DAYS_30}`, bea.cookie);
    expect(memberPreview.status).toBe(403);

    for (const [method, path] of [
      ["GET", "/organization/settings"],
      ["GET", `/organization/settings/preview?apiKeyMaxExpiresIn=${DAYS_30}`],
      ["PATCH", "/organization/settings"],
    ] as const) {
      const byKey = await fetch(`${baseUrl}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${key.apiKey}`, "content-type": "application/json" },
        body: method === "PATCH" ? JSON.stringify({ apiKeyMaxExpiresIn: DAYS_30 }) : undefined,
      });
      expect(byKey.status).toBe(401);
    }
    const otherOrigin = await fetch(`${baseUrl}/api/v1/organization/settings`, {
      method: "PATCH",
      headers: { cookie: ada.cookie, origin: "https://elsewhere.example.com", "content-type": "application/json" },
      body: JSON.stringify({ apiKeyMaxExpiresIn: DAYS_30 }),
    });
    expect(otherOrigin.status).toBe(403);

    for (const body of [
      {},
      undefined,
      { apiKeyMaxExpiresIn: 60 },
      { apiKeyMaxExpiresIn: "2592000" },
      { apiKeyMaxExpiresIn: DAYS_30, name: "Renamed" },
      { metadata: "x" },
    ]) {
      const response = await call("PATCH", "/organization/settings", ada.cookie, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe("INVALID_REQUEST");
    }
    for (const query of ["", "?apiKeyMaxExpiresIn=60", "?apiKeyMaxExpiresIn=none"]) {
      expect((await call("GET", `/organization/settings/preview${query}`, ada.cookie)).status).toBe(400);
    }

    const pluginUpdate = await fetch(`${baseUrl}/api/auth/organization/update`, {
      method: "POST",
      headers: { cookie: ada.cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ organizationId: ada.organizationId, data: { apiKeyMaxExpiresIn: DAYS_30 } }),
    });
    expect(pluginUpdate.status).toBe(403);
    expect(await storedLimit(ada.organizationId)).toBeNull();
    await expect(prisma.$executeRaw`UPDATE organization SET "apiKeyMaxExpiresIn" = 60 WHERE id = ${ada.organizationId}`)
      .rejects.toThrow(/organization_api_key_max_expires_in_check/);
  });

  it("shortens only this organization's longer, enabled, unexpired keys", async () => {
    const ada = await owner("shorten");
    const other = await owner("untouched");
    const never = await createKey(ada.cookie, "never", null);
    const long = await createKey(ada.cookie, "long", DAYS_365);
    const short = await createKey(ada.cookie, "short", DAYS_30);
    const expired = await createKey(ada.cookie, "expired", DAYS_365);
    const disabled = await createKey(ada.cookie, "disabled", null);
    const elsewhere = await createKey(other.cookie, "elsewhere", null);
    await prisma.apikey.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - DAY * 1000) } });
    await prisma.apikey.update({ where: { id: disabled.id }, data: { enabled: false } });
    const before = await expiries([short.id, expired.id, disabled.id, elsewhere.id]);

    const preview = await call("GET", `/organization/settings/preview?apiKeyMaxExpiresIn=${DAYS_90}`, ada.cookie);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      apiKeyMaxExpiresIn: DAYS_90,
      count: 2,
      apiKeys: [
        { id: never.id, name: "never", creatorName: ada.name },
        { id: long.id, name: "long", creatorName: ada.name },
      ],
    });
    expectNear(preview.body.expiresAt, DAYS_90);
    expect(await storedLimit(ada.organizationId)).toBeNull();
    expect((await storedExpiry(never.id))).toBeNull();

    const saved = await setLimit(ada, DAYS_90);
    expect(saved).toEqual({ settings: { apiKeyMaxExpiresIn: DAYS_90 }, shortenedApiKeys: 2 });
    expectNear(await storedExpiry(never.id), DAYS_90);
    expectNear(await storedExpiry(long.id), DAYS_90);
    expect(await expiries([short.id, expired.id, disabled.id, elsewhere.id])).toEqual(before);
    expect(await storedLimit(other.organizationId)).toBeNull();
    expect((await call("GET", "/organization/settings", other.cookie)).body).toEqual({ apiKeyMaxExpiresIn: null });
    const otherPreview = await call("GET", `/organization/settings/preview?apiKeyMaxExpiresIn=${DAYS_30}`, other.cookie);
    expect(otherPreview.body.apiKeys.map((key: { id: string }) => key.id)).toEqual([elsewhere.id]);

    // The same value again, a raise, and clearing move no date.
    const limited = await expiries([never.id, long.id, short.id]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const value of [DAYS_90, DAYS_365, null]) {
      const same = await call("GET", `/organization/settings/preview?apiKeyMaxExpiresIn=${value ?? DAYS_365}`, ada.cookie);
      expect(same.status).toBe(200);
      expect(await setLimit(ada, value)).toEqual({ settings: { apiKeyMaxExpiresIn: value }, shortenedApiKeys: 0 });
      expect(await expiries([never.id, long.id, short.id])).toEqual(limited);
    }
    expect(await storedLimit(ada.organizationId)).toBeNull();

    // Lowering again applies the rule again. The 30 day key already fits.
    expect((await setLimit(ada, DAYS_30)).shortenedApiKeys).toBe(2);
    expectNear(await storedExpiry(never.id), DAYS_30);
    expectNear(await storedExpiry(long.id), DAYS_30);
    expect(await storedExpiry(short.id)).toEqual(limited[2]);
  });

  it("rejects a new key over the limit and defaults to the shorter of 90 days and the limit", async () => {
    const ada = await owner("create");
    for (const [limit, fallback] of [[DAYS_30, DAYS_30], [DAYS_90, DAYS_90], [DAYS_365, DAYS_90]] as const) {
      await setLimit(ada, limit);
      const omitted = await create(ada.cookie, { name: "omitted" });
      expect(omitted.status).toBe(200);
      expectNear(omitted.body.expiresAt, fallback);
      expect(new Date(omitted.body.expiresAt)).toEqual(await storedExpiry(omitted.body.id));

      const atLimit = await create(ada.cookie, { name: "at-limit", expiresIn: limit });
      expect(atLimit.status).toBe(200);
      expect(new Date(atLimit.body.expiresAt)).toEqual(await storedExpiry(atLimit.body.id));

      const count = await prisma.apikey.count({ where: { referenceId: ada.organizationId } });
      const over = [null, ...[DAYS_90, DAYS_365].filter((value) => value > limit)];
      for (const expiresIn of over) {
        const rejected = await create(ada.cookie, { name: "over", expiresIn });
        expect(rejected.status).toBe(400);
        expect(rejected.body.code).toBe("API_KEY_LIFETIME_OVER_LIMIT");
        expect(rejected.body.message).toContain(`limits API keys to ${limit / DAY} days`);
      }
      expect(await prisma.apikey.count({ where: { referenceId: ada.organizationId } })).toBe(count);
    }
    await setLimit(ada, null);
    const unlimited = await create(ada.cookie, { name: "forever", expiresIn: null });
    expect(unlimited.status).toBe(200);
    expect(unlimited.body.expiresAt).toBeNull();
  });

  it("checks again that the actor is still an owner after taking the organization lock", async () => {
    const ada = await owner("demoted");
    const key = await createKey(ada.cookie, "cli", null);
    const holder = await connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM organization WHERE id = $1 FOR UPDATE", [ada.organizationId]);
      const pending = call("PATCH", "/organization/settings", ada.cookie, { apiKeyMaxExpiresIn: DAYS_30 });
      await waitForLockWait();
      await prisma.member.updateMany({ where: { userId: ada.userId }, data: { role: "member" } });
      await holder.query("COMMIT");
      expect((await pending).status).toBe(403);
    } finally {
      await holder.end();
    }
    expect(await storedLimit(ada.organizationId)).toBeNull();
    expect(await storedExpiry(key.id)).toBeNull();
  });

  it("shortens a key whose insert was in progress when the limit was saved", async () => {
    const ada = await owner("race-create-first");
    const paused = await pauseAt("BEFORE INSERT ON apikey");
    try {
      const creating = create(ada.cookie, { name: "in-flight", expiresIn: null });
      await waitForLockWait(1);
      const saving = call("PATCH", "/organization/settings", ada.cookie, { apiKeyMaxExpiresIn: DAYS_30 });
      // The save waits for the insert transaction's lock on the organization.
      await waitForLockWait(2);
      await paused.release();
      const [created, saved] = await Promise.all([creating, saving]);
      expect(created.status).toBe(200);
      expect(saved.body.shortenedApiKeys).toBe(1);
      expectNear(await storedExpiry(created.body.id), DAYS_30);
    } finally {
      await paused.remove();
    }
  });

  it("applies a limit that commits after the request was checked but before the insert", async () => {
    const ada = await owner("race-save-first");
    for (const [name, body] of [["explicit", { expiresIn: DAYS_365 }], ["omitted", {}]] as const) {
      await setLimit(ada, null);
      const paused = await pauseAt("BEFORE UPDATE ON organization");
      try {
        const saving = call("PATCH", "/organization/settings", ada.cookie, { apiKeyMaxExpiresIn: DAYS_30 });
        await waitForLockWait(1);
        // The request check still reads no limit. The insert waits for the save.
        const creating = create(ada.cookie, { name, ...body });
        await waitForLockWait(2);
        await paused.release();
        const [saved, created] = await Promise.all([saving, creating]);
        expect(saved.status).toBe(200);
        if (name === "explicit") {
          expect(created.status).toBe(400);
          expect(created.body.code).toBe("API_KEY_LIFETIME_OVER_LIMIT");
          expect(await prisma.apikey.count({ where: { referenceId: ada.organizationId } })).toBe(0);
        } else {
          expect(created.status).toBe(200);
          expectNear(created.body.expiresAt, DAYS_30);
          expect(new Date(created.body.expiresAt)).toEqual(await storedExpiry(created.body.id));
        }
      } finally {
        await paused.remove();
      }
    }
  });

  it("sends no mail when saving a limit shortens a key", async () => {
    const ada = await owner("no-mail");
    const key = await createKey(ada.cookie, "cli", null);
    // Signup sends its own mail through the same sender.
    await vi.waitFor(() => expect(sent.some((message) => message.to === ada.email)).toBe(true));
    sent.length = 0;
    expect((await setLimit(ada, DAYS_30)).shortenedApiKeys).toBe(1);
    expectNear(await storedExpiry(key.id), DAYS_30);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toEqual([]);
  });

  async function signUpPerson(name: string): Promise<Person> {
    sequence += 1;
    const email = `settings-${sequence}@example.com`;
    const user = await signUp(baseUrl, { email, password: "settings-password-1", name });
    return { userId: user.userId, email, name, cookie: user.cookie };
  }

  async function owner(label: string): Promise<Org> {
    const person = await signUpPerson(`Owner ${label}`);
    const organization = await createFirstOrganization(baseUrl, person.cookie, `Org ${label}`);
    return { ...person, organizationId: organization.id };
  }

  async function addMember(org: Org, name: string): Promise<Person> {
    const person = await signUpPerson(name);
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: org.organizationId,
        userId: person.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    return person;
  }

  async function call(method: string, path: string, cookie: string, body?: unknown) {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: {
        cookie,
        origin: ORIGIN,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as JsonBody };
  }

  async function setLimit(org: Org, apiKeyMaxExpiresIn: number | null) {
    const response = await call("PATCH", "/organization/settings", org.cookie, { apiKeyMaxExpiresIn });
    expect(response.status).toBe(200);
    return response.body as { settings: { apiKeyMaxExpiresIn: number | null }; shortenedApiKeys: number };
  }

  async function create(cookie: string, body: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/api/auth/api-key/create`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as JsonBody };
  }

  async function createKey(cookie: string, name: string, expiresIn: number | null) {
    const created = await create(cookie, { name, expiresIn });
    expect(created.status).toBe(200);
    return { id: created.body.id as string, secret: created.body.key as string };
  }

  async function storedLimit(organizationId: string): Promise<number | null> {
    const row = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
    return row.apiKeyMaxExpiresIn;
  }

  async function storedExpiry(id: string): Promise<Date | null> {
    return (await prisma.apikey.findUniqueOrThrow({ where: { id } })).expiresAt;
  }

  async function expiries(ids: string[]): Promise<Array<Date | null>> {
    return Promise.all(ids.map(storedExpiry));
  }

  function expectNear(value: Date | string | null, seconds: number): void {
    expect(value).not.toBeNull();
    const remaining = new Date(value as Date | string).getTime() - Date.now();
    expect(Math.abs(remaining - seconds * 1000)).toBeLessThan(60_000);
  }

  async function connect(): Promise<Client> {
    const client = new Client({ connectionString: isolated?.databaseUrl });
    await client.connect();
    return client;
  }

  // Holds the named write inside its transaction until release, using a
  // trigger that waits for an advisory lock this connection owns.
  async function pauseAt(event: string): Promise<{ release: () => Promise<void>; remove: () => Promise<void> }> {
    const table = event.split(" ").at(-1);
    const holder = await connect();
    await holder.query("SELECT pg_advisory_lock(4711)");
    await holder.query(`
      CREATE OR REPLACE FUNCTION test_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(4711);
        RETURN NEW;
      END $$
    `);
    await holder.query(`CREATE TRIGGER test_pause ${event} FOR EACH ROW EXECUTE FUNCTION test_pause()`);
    let held = true;
    const release = async () => {
      if (held) {
        held = false;
        await holder.query("SELECT pg_advisory_unlock(4711)");
      }
    };
    return {
      release,
      remove: async () => {
        await release();
        await holder.query(`DROP TRIGGER test_pause ON ${table}`);
        await holder.end();
      },
    };
  }

  async function waitForLockWait(count = 1): Promise<void> {
    await vi.waitFor(async () => {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      expect(rows[0]?.count).toBeGreaterThanOrEqual(count);
    }, { timeout: 3_000, interval: 20 });
  }
});
