import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Inject, Injectable, Logger, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { entitlementsSchema, type EntitlementAction, type EntitlementsResponse } from "@factrove/contracts";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { type EntitlementCheck, type Entitlements } from "../src/entitlements/entitlements.js";
import { ApiErrorException } from "../src/services/api-error.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "../src/storage/blob-store.js";
import { TEST_AUTH_SECRET } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));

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
  google: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  // The log mailer must keep the accept link so the test can read the invitation token from it.
  emailLogFullLinks: true,
};

@Injectable()
class SeatLimitEntitlements implements Entitlements {
  static limit = 2;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async get(organizationId: string): Promise<EntitlementsResponse> {
    void organizationId;
    return Promise.resolve(entitlementsSchema.parse({
      status: "active",
      limits: {},
      banner: null,
      billing: { enabled: false },
    }));
  }

  async assert(
    organizationId: string,
    action: EntitlementAction,
    tx?: Prisma.TransactionClient,
    check?: EntitlementCheck,
  ): Promise<void> {
    if (action !== "members.invite") {
      return;
    }
    const db = tx ?? this.prisma;
    const members = await db.member.count({ where: { organizationId } });
    const pending = await db.invitation.count({
      where: { organizationId, status: "pending", expiresAt: { gt: new Date() } },
    });
    let newSeats = 1;
    if (check?.invitationId !== undefined) {
      const named = await db.invitation.findUnique({ where: { id: check.invitationId } });
      newSeats = named !== null
        && named.organizationId === organizationId
        && named.status === "pending"
        && named.expiresAt.getTime() > Date.now()
        ? 0
        : 1;
    }
    if (members + pending + newSeats > SeatLimitEntitlements.limit) {
      throw new ApiErrorException(403, "LIMIT_REACHED", "Limit reached.");
    }
  }
}

describe("organization seat limit", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let prisma: PrismaClient;
  let app: INestApplication;
  let baseUrl = "";
  let sequence = 0;

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
    await prisma.$connect();
    app = await createApp(config);
    await seedLocalIdentities(app.get(PrismaService));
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

  it("sends only one invitation when two owners race on the last seat", async () => {
    const ada = await owner("limit-a");
    const second = await register({ email: nextEmail("limit-a2"), password: "password-123", name: "Second Owner" });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: ada.organizationId,
        userId: second.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await prisma.session.updateMany({
      where: { userId: second.userId },
      data: { activeOrganizationId: ada.organizationId },
    });
    await verify(second.userId);
    SeatLimitEntitlements.limit = 3;
    try {
      const first = postJson("/organization/invitations", ada.cookie, { email: nextEmail("limit-a1") });
      const secondSend = postJson("/organization/invitations", second.cookie, { email: nextEmail("limit-a3") });
      const [a, b] = await Promise.all([first, secondSend]);
      const statuses = [a.response.status, b.response.status].sort();
      expect(statuses).toEqual([201, 403]);
      const rejected = a.response.status === 403 ? a : b;
      expect(rejected.body.error?.code).toBe("LIMIT_REACHED");
    } finally {
      SeatLimitEntitlements.limit = 2;
    }
  });

  it("resends the reserved invitation at capacity", async () => {
    const ada = await owner("limit-b");
    const created = await sendWithToken(ada.cookie, nextEmail("limit-b1"));
    expect(created.response.status).toBe(201);
    await prisma.$executeRaw`UPDATE invitation SET "lastSentAt" = date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '2 minutes' WHERE id = ${created.body.invitation!.id}`;
    const resent = await postJson(`/organization/invitations/${created.body.invitation!.id}/resend`, ada.cookie, undefined);
    expect(resent.response.status).toBe(200);
    expect(resent.body.delivery).toBe("queued");
  });

  it("accepts the reserved invitation at capacity and then blocks a new invitation", async () => {
    const ada = await owner("limit-c");
    const address = nextEmail("limit-c1");
    const created = await sendWithToken(ada.cookie, address);
    expect(created.response.status).toBe(201);
    const invitee = await register({ email: address, password: "password-123", name: "Limit Guest" });
    await verify(invitee.userId);
    const accepted = await postJson("/invitations/accept", invitee.cookie, { token: created.token });
    expect(accepted.response.status).toBe(200);
    expect(accepted.body.organization).toEqual({ id: ada.organizationId, name: "limit-c lab" });
    const extra = await postJson("/organization/invitations", ada.cookie, { email: nextEmail("limit-c2") });
    expect(extra.response.status).toBe(403);
    expect(extra.body.error?.code).toBe("LIMIT_REACHED");
  });

  function nextEmail(label: string): string {
    sequence += 1;
    return `${label}${sequence}@example.com`;
  }

  async function owner(label: string): Promise<{ cookie: string; userId: string; organizationId: string; email: string }> {
    const address = nextEmail(label);
    const user = await register({ email: address, password: "password-123", name: "Ada Owner" });
    const organization = await createOrg(user.cookie, `${label} lab`);
    await verify(user.userId);
    return { cookie: user.cookie, userId: user.userId, organizationId: organization.id, email: address };
  }

  async function register(input: { email: string; password: string; name: string }): Promise<{ userId: string; email: string; name: string; cookie: string }> {
    const response = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        "x-forwarded-for": uniqueIp(),
      },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`sign-up failed ${response.status}: ${text}`);
    }
    const parsed = JSON.parse(text) as { user?: { id?: string } };
    const userId = parsed.user?.id;
    if (!userId) {
      throw new Error(`sign-up did not return a user: ${text}`);
    }
    const pairs = response.headers.getSetCookie?.() ?? [];
    const cookie = pairs.map((value) => value.split(";", 1)[0]?.trim()).filter((value): value is string => Boolean(value)).join("; ");
    if (cookie.length === 0) {
      throw new Error("sign-up did not set a session cookie");
    }
    return { userId, email: input.email, name: input.name, cookie };
  }

  async function createOrg(cookie: string, name: string): Promise<{ id: string; name: string }> {
    const response = await fetch(`${baseUrl}/api/v1/onboarding/organization`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "http://localhost:3000",
        "x-forwarded-for": uniqueIp(),
      },
      body: JSON.stringify({ name }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`organization failed ${response.status}: ${text}`);
    }
    const parsed = JSON.parse(text) as { organization: { id: string; name: string } };
    return parsed.organization;
  }

  function uniqueIp(): string {
    sequence += 1;
    return `203.0.${113 + Math.floor(sequence / 200)}.${(sequence % 200) + 1}`;
  }

  async function verify(userId: string): Promise<void> {
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
  }

  async function sendWithToken(cookie: string, email: string): Promise<{ response: Response; body: Payload; token: string }> {
    const logs: string[] = [];
    const log = Logger.prototype.log;
    Logger.prototype.log = function (message: unknown) {
      logs.push(String(message));
      return this;
    };
    try {
      const result = await postJson("/organization/invitations", cookie, { email });
      const token = await waitForToken(() => logs);
      return { ...result, token };
    } finally {
      Logger.prototype.log = log;
    }
  }

  async function waitForToken(getLines: () => string[]): Promise<string> {
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      const line = getLines().find((entry) => entry.includes("/invites/accept?token="));
      if (line) {
        const match = /token=([^&\s]+)/.exec(line);
        if (match) {
          return decodeURIComponent(match[1]);
        }
      }
      await delay(25);
    }
    throw new Error("Timed out waiting for the invitation token in the log mailer.");
  }

  async function postJson(
    path: string,
    cookie: string | undefined,
    body: unknown,
  ): Promise<{ response: Response; body: Payload }> {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method: "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: body === undefined ? "{}" : JSON.stringify(body),
    });
    const text = await response.text();
    return { response, body: text.length === 0 ? null : JSON.parse(text) };
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
});

type Payload = {
  delivery?: string;
  invitation?: { id: string; email: string };
  organization?: { id: string; name: string };
  error?: { code: string; message: string };
};

async function createApp(appConfig: ApiConfig): Promise<INestApplication> {
  const store: BlobStore = {
    async put() {},
    async get() {
      throw new Error("unused");
    },
    async delete() {},
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register({ entitlements: SeatLimitEntitlements })] })
    .overrideProvider(API_CONFIG)
    .useValue(appConfig)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  await application.init();
  return application;
}
