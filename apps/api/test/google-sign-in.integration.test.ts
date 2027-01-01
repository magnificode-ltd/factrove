import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { InviteMailer } from "../src/mail/invite-mailer.js";
import { API_CONFIG, readApiConfig, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "../src/storage/blob-store.js";
import { TEST_AUTH_SECRET } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

// Better Auth skips its origin and callback URL checks when it detects a test
// runtime. Run this file the way a server does, so those checks are exercised.
vi.hoisted(() => {
  process.env.NODE_ENV = "production";
  delete process.env.TEST;
});

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));

const WEB_ORIGIN = "http://localhost:3000";
const API_ORIGIN = "http://localhost:3001";
const CLIENT_ID = "test-client-id.apps.googleusercontent.com";
const CLIENT_SECRET = "test-google-client-secret";

const realFetch = globalThis.fetch;

const disabled: ApiConfig = readApiConfig({
  BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
  WEB_ORIGIN,
  API_PUBLIC_ORIGIN: API_ORIGIN,
  // Lets each request use its own client address for the rate limiter.
  TRUSTED_PROXIES: "127.0.0.1",
});
const enabled: ApiConfig = { ...disabled, google: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } };

type Profile = { sub: string; email: string; email_verified: boolean; name: string };

describe("Google sign-in configuration", () => {
  const base = { BETTER_AUTH_SECRET: TEST_AUTH_SECRET };

  it("is off when both values are unset or blank", () => {
    expect(readApiConfig(base).google).toBeNull();
    expect(readApiConfig({ ...base, GOOGLE_CLIENT_ID: "  ", GOOGLE_CLIENT_SECRET: "" }).google).toBeNull();
  });

  it("is on when both are set", () => {
    expect(readApiConfig({ ...base, GOOGLE_CLIENT_ID: ` ${CLIENT_ID} `, GOOGLE_CLIENT_SECRET: CLIENT_SECRET }).google)
      .toEqual({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  });

  it("refuses to start with only one, without printing a value", () => {
    const message = "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET together, or leave both unset.";
    expect(() => readApiConfig({ ...base, GOOGLE_CLIENT_ID: CLIENT_ID })).toThrow(message);
    expect(() => readApiConfig({ ...base, GOOGLE_CLIENT_SECRET: CLIENT_SECRET })).toThrow(message);
  });
});

describe("Google sign-in", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let prisma: PrismaClient;
  let app: INestApplication;
  let offApp: INestApplication;
  let baseUrl = "";
  let offUrl = "";
  let profile: Profile;
  let address = 0;
  const verificationEmails: string[] = [];
  const resetUrls: string[] = [];

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    prisma = new PrismaClient();
    await prisma.$connect();

    // Google is never contacted. Only its token endpoint is used by the redirect flow.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        return Response.json({
          access_token: "google-access-token",
          refresh_token: "google-refresh-token",
          id_token: unsignedIdToken(profile),
          expires_in: 3600,
          token_type: "Bearer",
          scope: "openid email profile",
        });
      }
      if (new URL(url).hostname !== "127.0.0.1") {
        throw new Error("Unexpected network request in the Google sign-in test");
      }
      return realFetch(input, init);
    });

    app = await createApp(enabled);
    offApp = await createApp(disabled);
    const mailer = app.get(InviteMailer);
    vi.spyOn(mailer, "sendVerification").mockImplementation(async (message) => {
      verificationEmails.push(message.email);
    });
    vi.spyOn(mailer, "sendPasswordReset").mockImplementation(async (message) => {
      resetUrls.push(message.resetUrl);
    });
    await app.listen(0, "127.0.0.1");
    await offApp.listen(0, "127.0.0.1");
    baseUrl = (await app.getUrl()).replace("[::1]", "127.0.0.1");
    offUrl = (await offApp.getUrl()).replace("[::1]", "127.0.0.1");
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await prisma?.$disconnect();
    await app?.close();
    await offApp?.close();
    if (isolated) {
      await dropIsolatedDatabase(isolated);
    }
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  function nextAddress(): string {
    address += 1;
    return `198.19.200.${address}`;
  }

  function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: WEB_ORIGIN,
        "x-forwarded-for": nextAddress(),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  async function start(next = "/") {
    const response = await post(baseUrl, "/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: `${WEB_ORIGIN}${next}`,
      errorCallbackURL: `${WEB_ORIGIN}/login`,
    });
    expect(response.status).toBe(200);
    const { url } = (await response.json()) as { url: string };
    const authorize = new URL(url);
    return {
      authorize,
      state: authorize.searchParams.get("state") ?? "",
      setCookies: response.headers.getSetCookie(),
      cookie: cookieHeader(response),
    };
  }

  function callback(query: Record<string, string>, cookie: string): Promise<Response> {
    return fetch(`${baseUrl}/api/auth/callback/google?${new URLSearchParams(query).toString()}`, {
      redirect: "manual",
      headers: { cookie, "x-forwarded-for": nextAddress() },
    });
  }

  async function signInWithGoogle(next: string, identity: Profile): Promise<Response> {
    profile = identity;
    const flow = await start(next);
    return callback({ code: "authorization-code", state: flow.state }, flow.cookie);
  }

  async function passwordSignUp(email: string): Promise<void> {
    const response = await post(baseUrl, "/api/auth/sign-up/email", {
      name: "Local",
      email,
      password: "local-password-1",
    });
    expect(response.status).toBe(200);
  }

  it("stays off without credentials", async () => {
    const options = await fetch(`${offUrl}/api/v1/sign-in-options`);
    expect(await options.json()).toEqual({ google: false, password: true, automaticJoin: false, organizationCreation: true });
    const response = await post(offUrl, "/api/auth/sign-in/social", { provider: "google" });
    expect(response.status).toBe(404);
  });

  it("starts the redirect flow with the basic scopes and the API callback", async () => {
    const options = await fetch(`${baseUrl}/api/v1/sign-in-options`, { headers: { origin: WEB_ORIGIN } });
    expect(await options.json()).toEqual({ google: true, password: true, automaticJoin: false, organizationCreation: true });
    expect(options.headers.get("access-control-allow-origin")).toBe(WEB_ORIGIN);

    const flow = await start();
    expect(flow.authorize.origin).toBe("https://accounts.google.com");
    expect(flow.authorize.searchParams.get("redirect_uri")).toBe(`${API_ORIGIN}/api/auth/callback/google`);
    expect(flow.authorize.searchParams.get("scope")?.split(" ").sort()).toEqual(["email", "openid", "profile"]);
    expect(flow.authorize.searchParams.get("prompt")).toBe("select_account");
    expect(flow.authorize.searchParams.has("include_granted_scopes")).toBe(false);
    expect(flow.authorize.toString()).not.toContain(CLIENT_SECRET);
    const stateCookie = flow.setCookies.find((value) => value.startsWith("better-auth.state="));
    expect(stateCookie).toMatch(/SameSite=Lax/i);
    expect(stateCookie).toMatch(/HttpOnly/i);
  });

  it("refuses off-site return URLs and wider requests", async () => {
    for (const body of [
      { provider: "google", callbackURL: "https://evil.example.com/" },
      { provider: "google", callbackURL: `${WEB_ORIGIN}/`, errorCallbackURL: "https://evil.example.com/" },
      { provider: "google", callbackURL: `${WEB_ORIGIN}/`, newUserCallbackURL: "//evil.example.com/" },
    ]) {
      expect((await post(baseUrl, "/api/auth/sign-in/social", body)).status).toBe(403);
    }
    for (const extra of [
      { scopes: ["https://www.googleapis.com/auth/drive"] },
      { additionalParams: { access_type: "offline" } },
      { idToken: { token: "posted-token" } },
    ]) {
      const response = await post(baseUrl, "/api/auth/sign-in/social", {
        provider: "google",
        callbackURL: `${WEB_ORIGIN}/`,
        ...extra,
      });
      expect(response.status).toBe(400);
    }
  });

  it("limits sign-in starts to 10 a minute for one address", async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 11; index += 1) {
      const response = await post(baseUrl, "/api/auth/sign-in/social", {
        provider: "google",
        callbackURL: `${WEB_ORIGIN}/`,
      }, { "x-forwarded-for": "198.19.201.1" });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429]);
  });

  it("creates a verified user who still needs an organization, and keeps no tokens", async () => {
    const identity = { sub: randomUUID(), email: "New.Person@example.com", email_verified: true, name: "New Person" };
    const invite = "/invites/accept?token=invite-token";
    const response = await signInWithGoogle(invite, identity);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${WEB_ORIGIN}${invite}`);

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: "new.person@example.com" },
      include: { accounts: true, members: true },
    });
    expect(user.emailVerified).toBe(true);
    expect(user.members).toEqual([]);
    expect(verificationEmails).not.toContain(user.email);
    expect(user.accounts).toHaveLength(1);
    expectNoTokens(user.accounts[0]);

    const context = await fetch(`${baseUrl}/api/v1/context`, { headers: { cookie: cookieHeader(response) } });
    expect(context.status).toBe(403);
    expect(((await context.json()) as { error: { code: string } }).error.code).toBe("ORGANIZATION_SETUP_REQUIRED");

    const again = await signInWithGoogle(invite, identity);
    expect(again.headers.get("location")).toBe(`${WEB_ORIGIN}${invite}`);
    const accounts = await prisma.account.findMany({ where: { userId: user.id } });
    expect(accounts).toHaveLength(1);
    expectNoTokens(accounts[0]);
  });

  it("links to an existing user whose email is verified", async () => {
    await passwordSignUp("verified@example.com");
    const before = await prisma.user.update({ where: { email: "verified@example.com" }, data: { emailVerified: true } });
    const response = await signInWithGoogle("/", {
      sub: randomUUID(), email: "verified@example.com", email_verified: true, name: "Other Name",
    });
    expect(response.headers.get("location")).toBe(`${WEB_ORIGIN}/`);
    const accounts = await prisma.account.findMany({ where: { userId: before.id } });
    expect(accounts.map((account) => account.providerId).sort()).toEqual(["credential", "google"]);
    accounts.forEach(expectNoTokens);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: before.id } })).name).toBe("Local");
  });

  it.each([
    ["the local email is unverified", "unverified@example.com", false, true],
    ["Google has not verified the email", "google-unverified@example.com", true, false],
  ])("does not link when %s", async (_label, email, localVerified, googleVerified) => {
    await passwordSignUp(email);
    const user = await prisma.user.update({ where: { email }, data: { emailVerified: localVerified } });
    const sessions = await prisma.session.count({ where: { userId: user.id } });
    const response = await signInWithGoogle("/", {
      sub: randomUUID(), email, email_verified: googleVerified, name: "Someone",
    });
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(`${WEB_ORIGIN}/login`);
    expect(location.searchParams.get("error")).toBe("account_not_linked");
    expect(response.headers.getSetCookie().join(";")).not.toContain("session_token=");
    expect(await prisma.account.count({ where: { userId: user.id, providerId: "google" } })).toBe(0);
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(sessions);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBe(localVerified);
  });

  it("creates nothing when Google has not verified a new email", async () => {
    const email = "unverified-new@example.com";
    const sub = randomUUID();
    const response = await signInWithGoogle("/", { sub, email, email_verified: false, name: "Someone" });
    expect(response.headers.get("location")).toMatch(/^http:\/\/localhost:3000\/login\?error=email_not_verified(&|$)/);
    expect(response.headers.getSetCookie().join(";")).not.toContain("session_token=");
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    expect(await prisma.account.count({ where: { accountId: sub } })).toBe(0);
  });

  it("returns a cancelled consent screen and a lost state cookie to the web app", async () => {
    const flow = await start();
    const cancelled = await callback({ error: "access_denied", state: flow.state }, flow.cookie);
    expect(cancelled.headers.get("location")).toBe(`${WEB_ORIGIN}/login?error=access_denied`);

    const other = await start();
    const withoutCookie = await callback({ code: "authorization-code", state: other.state }, "");
    expect(withoutCookie.headers.get("location")).toBe(`${WEB_ORIGIN}/login?error=state_mismatch`);

    const unknown = await callback({ code: "authorization-code", state: "never-issued" }, "");
    const location = new URL(unknown.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(`${WEB_ORIGIN}/login`);
  });

  it("lets a Google-only user add a password through forgot password", async () => {
    const email = "google-only@example.com";
    await signInWithGoogle("/", { sub: randomUUID(), email, email_verified: true, name: "Google Only" });
    const requested = await post(baseUrl, "/api/auth/request-password-reset", { email });
    expect(requested.status).toBe(200);
    await vi.waitFor(() => expect(resetUrls).toHaveLength(1));
    const token = new URL(resetUrls[0] ?? "").searchParams.get("token");
    const reset = await post(baseUrl, "/api/auth/reset-password", { token, newPassword: "a-new-password-42" });
    expect(reset.status).toBe(200);
    const signedIn = await post(baseUrl, "/api/auth/sign-in/email", { email, password: "a-new-password-42" });
    expect(signedIn.status).toBe(200);
  });
});

function expectNoTokens(account: unknown): void {
  expect(account).toMatchObject({
    accessToken: null,
    refreshToken: null,
    idToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  });
}

function cookieHeader(response: Response): string {
  return response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
}

function unsignedIdToken(profile: Profile): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    part({ alg: "RS256", kid: "test" }),
    part({ iss: "https://accounts.google.com", aud: CLIENT_ID, ...profile }),
    "signature",
  ].join(".");
}

async function createApp(config: ApiConfig): Promise<INestApplication> {
  const store: BlobStore = {
    async put() {},
    async get() {
      throw new Error("Blob store is unused by the Google sign-in test");
    },
    async delete() {},
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
    .overrideProvider(API_CONFIG)
    .useValue(config)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  await application.init();
  return application;
}
