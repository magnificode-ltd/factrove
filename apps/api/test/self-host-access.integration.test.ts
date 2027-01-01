import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Logger, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { entitlementsSchema, type EntitlementsResponse } from "@factrove/contracts";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { AuthService } from "../src/auth/auth.service.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { OrganizationsRepository } from "../src/database/repositories/organizations.repository.js";
import { claimLocalArtifacts } from "../src/database/seed/claim-local-artifacts.js";
import { localUserFixture, seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import type { Entitlements } from "../src/entitlements/entitlements.js";
import { InviteMailer } from "../src/mail/invite-mailer.js";
import { API_CONFIG, readApiConfig, type ApiConfig } from "../src/services/api-config.js";
import { ApiErrorException } from "../src/services/api-error.js";
import { BLOB_STORE, type BlobStore } from "../src/storage/blob-store.js";
import { TEST_AUTH_SECRET } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";
import { listMountedAuthRoutes } from "./mounted-auth-routes.js";

// Better Auth skips its origin and callback URL checks when it detects a test
// runtime. Run this file the way a server does.
vi.hoisted(() => {
  process.env.NODE_ENV = "production";
  delete process.env.TEST;
});

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));

const WEB_ORIGIN = "http://localhost:3000";
const API_ORIGIN = "http://localhost:3001";
const CLIENT_ID = "test-client-id.apps.googleusercontent.com";
const PASSWORD = "local-password-1";

const realFetch = globalThis.fetch;

const baseEnv = {
  BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
  WEB_ORIGIN,
  API_PUBLIC_ORIGIN: API_ORIGIN,
  TRUSTED_PROXIES: "127.0.0.1",
};
const googleEnv = { ...baseEnv, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "test-google-client-secret" };

type Profile = { sub: string; email: string; email_verified: boolean; name: string; hd?: string };

// The member limit and suspension a test sets.
const access = { suspended: false, memberLimit: Number.POSITIVE_INFINITY };

class TestEntitlements implements Entitlements {
  async get(): Promise<EntitlementsResponse> {
    return entitlementsSchema.parse({
      status: access.suspended ? "suspended" : "active",
      limits: {},
      banner: null,
      billing: { enabled: false },
    });
  }

  async assert(organizationId: string, action: string, tx?: Prisma.TransactionClient): Promise<void> {
    if (action !== "members.invite" || !tx) {
      return;
    }
    if (await tx.member.count({ where: { organizationId } }) + 1 > access.memberLimit) {
      throw new ApiErrorException(403, "LIMIT_REACHED", "The members limit is reached.");
    }
  }
}

describe("self-host access configuration", () => {
  const read = (extra: Record<string, string>) => readApiConfig({ ...googleEnv, ...extra });

  it("keeps both methods and one organization when the settings are unset or blank", () => {
    for (const extra of [{}, { AUTH_ALLOWED_METHODS: " ", GOOGLE_ALLOWED_DOMAINS: "", SINGLE_ORGANIZATION: " " }]) {
      expect(read(extra)).toMatchObject({ passwordSignIn: true, googleAllowedDomains: null, singleOrganization: true });
      expect(read(extra).google).not.toBeNull();
    }
    expect(readApiConfig(baseEnv)).toMatchObject({ passwordSignIn: true, google: null });
  });

  it("reads the allowed methods", () => {
    expect(read({ AUTH_ALLOWED_METHODS: "google" })).toMatchObject({ passwordSignIn: false });
    expect(read({ AUTH_ALLOWED_METHODS: " Password , google " })).toMatchObject({ passwordSignIn: true });
    const passwordOnly = read({ AUTH_ALLOWED_METHODS: "password" });
    expect(passwordOnly.google).toBeNull();
    expect(passwordOnly.passwordSignIn).toBe(true);
  });

  it.each(["github", "password,saml", ",", " , , "])("refuses AUTH_ALLOWED_METHODS=%j", (value) => {
    expect(() => read({ AUTH_ALLOWED_METHODS: value })).toThrow("AUTH_ALLOWED_METHODS must be");
  });

  it("refuses google without credentials", () => {
    expect(() => readApiConfig({ ...baseEnv, AUTH_ALLOWED_METHODS: "google" }))
      .toThrow("AUTH_ALLOWED_METHODS includes google. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET");
    expect(() => readApiConfig({ ...baseEnv, AUTH_ALLOWED_METHODS: "password,google" })).toThrow("GOOGLE_CLIENT_ID");
  });

  it("normalizes domains and refuses anything else", () => {
    expect(read({ GOOGLE_ALLOWED_DOMAINS: " Example.COM, example.org,example.com " }).googleAllowedDomains)
      .toEqual(["example.com", "example.org"]);
    expect(read({ GOOGLE_ALLOWED_DOMAINS: "bücher.example" }).googleAllowedDomains).toEqual(["xn--bcher-kva.example"]);
    for (const value of ["example", "@example.com", "https://example.com", "*.example.com", "*", "a b.com", "example.com:443", "127.0.0.1", ",", "-a.com"]) {
      expect(() => read({ GOOGLE_ALLOWED_DOMAINS: value }), value).toThrow("GOOGLE_ALLOWED_DOMAINS must be");
    }
  });

  it("refuses domains while Google is off", () => {
    expect(() => readApiConfig({ ...baseEnv, GOOGLE_ALLOWED_DOMAINS: "example.com" })).toThrow("needs Google sign-in");
    expect(() => read({ GOOGLE_ALLOWED_DOMAINS: "example.com", AUTH_ALLOWED_METHODS: "password" })).toThrow("needs Google sign-in");
  });

  it("accepts only true or false for SINGLE_ORGANIZATION", () => {
    expect(read({ SINGLE_ORGANIZATION: "TRUE" }).singleOrganization).toBe(true);
    expect(read({ SINGLE_ORGANIZATION: "false" }).singleOrganization).toBe(false);
    for (const value of ["1", "yes", "on"]) {
      expect(() => read({ SINGLE_ORGANIZATION: value })).toThrow("SINGLE_ORGANIZATION must be true or false.");
    }
  });
});

describe("self-host access", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let prisma: PrismaClient;
  const apps: INestApplication[] = [];
  // defaults: nothing set. open: several organizations allowed. company: the full recipe. second: another API process with the recipe.
  // mixed: single organization and domains, with passwords still on.
  let defaults: Server;
  let open: Server;
  let company: Server;
  let second: Server;
  let mixed: Server;
  const profiles = new Map<string, Profile>();
  const inviteTokens = new Map<string, string>();
  const verificationUrls: string[] = [];
  let address = 0;

  type Server = { url: string; app: INestApplication };

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    prisma = new PrismaClient();
    await prisma.$connect();

    // Google is never contacted. The authorization code selects the identity it would return.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        const code = new URLSearchParams(String(init?.body)).get("code") ?? "";
        const profile = profiles.get(code);
        if (!profile) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: "google-access-token",
          id_token: unsignedIdToken(profile),
          expires_in: 3600,
          token_type: "Bearer",
          scope: "openid email profile",
        });
      }
      if (new URL(url).hostname !== "127.0.0.1") {
        throw new Error("Unexpected network request in the self-host access test");
      }
      return realFetch(input, init);
    });

    defaults = await start(readApiConfig(googleEnv));
    open = await start(readApiConfig({ ...googleEnv, SINGLE_ORGANIZATION: "false" }));
    const recipe = readApiConfig({
      ...googleEnv,
      AUTH_ALLOWED_METHODS: "google",
      GOOGLE_ALLOWED_DOMAINS: "company.example",
      SINGLE_ORGANIZATION: "true",
    });
    company = await start(recipe);
    second = await start(recipe);
    mixed = await start(readApiConfig({ ...googleEnv, GOOGLE_ALLOWED_DOMAINS: "company.example,other.example", SINGLE_ORGANIZATION: "true" }));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await prisma?.$disconnect();
    for (const app of apps) {
      await app.close();
    }
    if (isolated) {
      await dropIsolatedDatabase(isolated);
    }
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  beforeEach(async () => {
    access.suspended = false;
    access.memberLimit = Number.POSITIVE_INFINITY;
    await prisma.$executeRawUnsafe(
      `TRUNCATE "user", organization, verification, member_removal_audit, artifact, project, apikey CASCADE`,
    );
    await seedLocalIdentities(prisma);
  });

  async function start(config: ApiConfig): Promise<Server> {
    const app = await createApp(config);
    apps.push(app);
    const mailer = app.get(InviteMailer);
    vi.spyOn(mailer, "trySendOrganizationInvite").mockImplementation((message) => {
      inviteTokens.set(message.email, new URL(message.acceptUrl).searchParams.get("token") ?? "");
      return true;
    });
    vi.spyOn(mailer, "sendVerification").mockImplementation(async (message) => {
      verificationUrls.push(message.verifyUrl);
    });
    await app.listen(0, "127.0.0.1");
    return { app, url: (await app.getUrl()).replace("[::1]", "127.0.0.1") };
  }

  function headers(cookie = "", extra: Record<string, string> = {}): Record<string, string> {
    address += 1;
    return {
      origin: WEB_ORIGIN,
      "x-forwarded-for": `198.18.${Math.floor(address / 250)}.${(address % 250) + 1}`,
      ...(cookie ? { cookie } : {}),
      ...extra,
    };
  }

  function call(server: Server, method: string, path: string, cookie = "", body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
    return fetch(`${server.url}${path}`, {
      method,
      redirect: "manual",
      headers: headers(cookie, { ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const post = (server: Server, path: string, cookie: string, body?: unknown) => call(server, "POST", path, cookie, body);
  const get = (server: Server, path: string, cookie = "") => call(server, "GET", path, cookie);

  async function errorCode(response: Response): Promise<string | undefined> {
    const body = (await response.json()) as { code?: string; error?: { code?: string } };
    return body.error?.code ?? body.code;
  }

  function identity(email: string, hd: string | undefined = "company.example"): Profile {
    return { sub: `sub-${email}`, email, email_verified: true, name: email.split("@")[0] ?? email, ...(hd === undefined ? {} : { hd }) };
  }

  async function google(server: Server, profile: Profile, options: { cookie?: string; query?: Record<string, string>; link?: boolean } = {}) {
    const code = randomUUID();
    profiles.set(code, profile);
    const started = await call(server, "POST", options.link ? "/api/auth/link-social" : "/api/auth/sign-in/social", options.cookie ?? "", {
      provider: "google",
      callbackURL: `${WEB_ORIGIN}/`,
      errorCallbackURL: `${WEB_ORIGIN}/login`,
    });
    expect(started.status).toBe(200);
    const authorize = new URL(((await started.json()) as { url: string }).url);
    const cookie = [options.cookie, cookieHeader(started)].filter(Boolean).join("; ");
    const query = new URLSearchParams({ code, state: authorize.searchParams.get("state") ?? "", ...options.query });
    const response = await get(server, `/api/auth/callback/google?${query.toString()}`, cookie);
    const location = new URL(response.headers.get("location") ?? `${WEB_ORIGIN}/missing`);
    return {
      authorize,
      error: location.searchParams.get("error"),
      cookie: response.headers.getSetCookie().some((value) => value.includes("session_token=")) ? cookieHeader(response) : "",
    };
  }

  async function passwordSignUp(server: Server, email: string, verified = true): Promise<string> {
    const response = await post(server, "/api/auth/sign-up/email", "", { name: "Local", email, password: PASSWORD });
    expect(response.status).toBe(200);
    if (verified) {
      await prisma.user.update({ where: { email }, data: { emailVerified: true } });
    }
    return cookieHeader(response);
  }

  async function createOrganization(server: Server, cookie: string, name = "Company"): Promise<Response> {
    return post(server, "/api/v1/onboarding/organization", cookie, { name });
  }

  async function onboarding(server: Server, cookie: string): Promise<unknown> {
    return (await get(server, "/api/v1/onboarding", cookie)).json();
  }

  async function memberships(email: string) {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { members: true } });
    return user.members.map((member) => member.role);
  }

  // The admin signs in first and creates the organization.
  async function companyOwner(server = company): Promise<string> {
    const admin = await google(server, identity("admin@company.example"));
    expect((await createOrganization(server, admin.cookie)).status).toBe(201);
    return admin.cookie;
  }

  async function invite(owner: string, email: string): Promise<string> {
    const response = await post(company, "/api/v1/organization/invitations", owner, { email });
    expect(response.status).toBe(201);
    return inviteTokens.get(email) ?? "";
  }

  async function remove(owner: string, email: string): Promise<void> {
    const member = await prisma.member.findFirstOrThrow({ where: { user: { email } } });
    const preview = await get(company, `/api/v1/organization/members/${member.id}/removal-preview`, owner);
    const { version } = (await preview.json()) as { version: string };
    const response = await call(company, "DELETE", `/api/v1/organization/members/${member.id}`, owner, { artifacts: "delete", version });
    expect(response.status).toBe(200);
  }

  describe("with nothing set", () => {
    it("lets the first person create the organization and nobody after", async () => {
      expect(await (await get(defaults, "/api/v1/sign-in-options")).json()).toEqual({ google: true, password: true, automaticJoin: false, organizationCreation: true });
      // The seeded local organization is there and does not close creation.
      expect(await prisma.organization.findMany({ select: { id: true } })).toEqual([{ id: "local-org" }]);
      const first = await passwordSignUp(defaults, "first@example.com");
      const second = await passwordSignUp(defaults, "second@example.com");
      expect((await createOrganization(defaults, first)).status).toBe(201);
      // The next request sees it, with no restart and nothing cached.
      expect(await (await get(defaults, "/api/v1/sign-in-options")).json()).toMatchObject({ organizationCreation: false });
      const refused = await createOrganization(defaults, second, "Second");
      expect(refused.status).toBe(403);
      expect(await errorCode(refused)).toBe("ORGANIZATION_CREATION_CLOSED");
      expect(await onboarding(defaults, second)).toEqual({ creation: "closed", join: null, signInAgain: false });
      expect(await memberships("second@example.com")).toEqual([]);
    });
  });

  describe("with several organizations allowed", () => {
    it("offers both methods and does not close creation or join anyone", async () => {
      expect(await (await get(open, "/api/v1/sign-in-options")).json()).toEqual({ google: true, password: true, automaticJoin: false, organizationCreation: true });
      const first = await passwordSignUp(open, "first@example.com");
      expect((await createOrganization(open, first)).status).toBe(201);
      expect(await (await get(open, "/api/v1/sign-in-options")).json()).toMatchObject({ organizationCreation: true });
      const consumer = await google(open, identity("someone@gmail.com", undefined));
      expect(consumer.error).toBeNull();
      expect(consumer.authorize.searchParams.has("hd")).toBe(false);
      expect(await memberships("someone@gmail.com")).toEqual([]);
      expect(await onboarding(open, consumer.cookie)).toEqual({ creation: "open", join: null, signInAgain: false });
      expect((await createOrganization(open, consumer.cookie, "Second")).status).toBe(201);
      expect(await prisma.googleSignIn.count()).toBe(0);
    });
  });

  describe("with passwords off", () => {
    it("reports it without naming the domains", async () => {
      expect(await (await get(company, "/api/v1/sign-in-options")).json()).toEqual({ google: true, password: false, automaticJoin: true, organizationCreation: true });
    });

    it("refuses every password route while sessions and API keys keep working", async () => {
      const session = await passwordSignUp(open, "old@example.com", false);
      expect((await createOrganization(open, session)).status).toBe(201);
      const created = await post(open, "/api/auth/api-key/create", session, { name: "agent" });
      expect(created.status).toBe(200);
      const { key } = (await created.json()) as { key: string };
      await post(open, "/api/auth/request-password-reset", "", { email: "old@example.com" });
      const reset = await prisma.verification.findFirstOrThrow();
      const before = await prisma.account.findFirstOrThrow({ where: { providerId: "credential" } });
      const sessions = await prisma.session.count();

      const body = {
        email: "old@example.com",
        name: "Someone",
        password: PASSWORD,
        newPassword: "another-password-9",
        currentPassword: PASSWORD,
        token: "reset-token",
      };
      // Every mounted route whose path mentions a password or an email sign-in, so a new one is noticed.
      const routes = listMountedAuthRoutes({ api: (await mountedApi(company.app)) })
        .filter((route) => /password|\/sign-in\/email|\/sign-up\//.test(route.path));
      expect(routes.map((route) => route.path)).toEqual(expect.arrayContaining([
        "/change-password",
        "/request-password-reset",
        "/reset-password",
        "/reset-password/:token",
        "/sign-in/email",
        "/sign-up/email",
        "/verify-password",
      ]));
      for (const route of routes) {
        if (route.path === "/verify-password") {
          // Server-only: never reachable over HTTP.
          // Server-only in Better Auth, so it is checked over HTTP here and not in the loop below.
          const response = await post(company, "/api/auth/verify-password", session, body);
          expect(response.status).toBe(403);
          expect(await errorCode(response)).toBe("PASSWORD_SIGN_IN_DISABLED");
          continue;
        }
        const path = `/api/auth${route.path.replace(":token", "reset-token")}`;
        const query = route.method === "GET" ? "?callbackURL=%2F" : "";
        const response = await call(company, route.method, `${path}${query}`, session, route.method === "GET" ? undefined : body);
        expect(response.status, `${route.method} ${route.path}`).toBe(403);
        expect(await errorCode(response)).toBe("PASSWORD_SIGN_IN_DISABLED");
      }
      for (const variant of [
        "/api/auth/sign-in/email/",
        "/api/auth//sign-in/email",
        "/api/auth/SIGN-IN/EMAIL",
        "/api/auth/sign-in/%65mail",
        "/api/auth/sign-in/email?x=1",
        "/api/auth/x/../sign-in/email",
        "/api/auth/sign-up/email/",
        "/api/auth/reset-password/",
      ]) {
        const response = await post(company, variant, "", body);
        expect(response.status, variant).toBeGreaterThanOrEqual(400);
        expect(response.headers.getSetCookie().join(";")).not.toContain("session_token=");
      }

      expect(await prisma.account.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
      expect(await prisma.session.count()).toBe(sessions);
      expect(await prisma.user.count({ where: { email: { not: localUserFixture.email } } })).toBe(1);
      expect(await prisma.verification.findUnique({ where: { id: reset.id } })).not.toBeNull();
      expect((await get(company, "/api/v1/context", session)).status).toBe(200);
      const byKey = await call(company, "GET", "/api/v1/context", "", undefined, { authorization: `Bearer ${key}` });
      expect(byKey.status).toBe(200);
    });

    it("confirms an address from the emailed link without signing anyone in", async () => {
      await passwordSignUp(open, "unconfirmed@company.example", false);
      verificationUrls.length = 0;
      const refused = await google(company, identity("unconfirmed@company.example"));
      expect(refused.error).toBe("account_not_linked");
      const requested = await post(company, "/api/auth/send-verification-email", "", { email: "unconfirmed@company.example" });
      expect(requested.status).toBe(200);
      await vi.waitFor(() => expect(verificationUrls).toHaveLength(1));
      const token = new URL(verificationUrls[0] ?? "").searchParams.get("token") ?? "";
      const verified = await get(company, `/api/auth/verify-email?token=${encodeURIComponent(token)}`);
      expect(verified.status).toBe(200);
      expect(verified.headers.getSetCookie().join(";")).not.toContain("session_token=");
      expect((await google(company, identity("unconfirmed@company.example"))).error).toBeNull();
    });
  });

  describe("allowed Google domains", () => {
    it("passes Google a hint", async () => {
      expect((await google(company, identity("a@company.example"))).authorize.searchParams.get("hd")).toBe("company.example");
      const several = await google(mixed, identity("b@other.example", "other.example"));
      expect(several.authorize.searchParams.get("hd")).toBe("*");
      expect(several.authorize.searchParams.get("prompt")).toBe("select_account");
      expect(several.error).toBeNull();
    });

    it.each([
      ["another domain", "a@elsewhere.example", "elsewhere.example"],
      ["a company address with no hd", "b@company.example", undefined],
      ["a lookalike suffix", "c@company.example", "evilcompany.example"],
      ["a subdomain", "d@company.example", "sub.company.example"],
      ["a lookalike prefix", "e@company.example", "company.example.evil.example"],
      ["a trailing dot", "f@company.example", "company.example."],
    ])("refuses %s and creates nothing", async (_label, email, hd) => {
      const profile = identity(email, hd);
      const result = await google(company, { ...profile, ...(hd === undefined ? { hd: undefined } : {}) }, {
        // Client input must not stand in for Google's claim.
        query: { hd: "company.example" },
      });
      expect(result.error).toBe("domain_not_allowed");
      expect(result.cookie).toBe("");
      expect(await prisma.user.count({ where: { email } })).toBe(0);
      expect(await prisma.account.count({ where: { accountId: profile.sub } })).toBe(0);
    });

    it("keeps refusing an unverified address", async () => {
      const result = await google(company, { ...identity("u@company.example"), email_verified: false });
      expect(result.error).toBe("email_not_verified");
    });

    it("checks every later sign-in, and linking, without storing tokens", async () => {
      expect((await google(company, identity("later@company.example"))).error).toBeNull();
      const again = await google(company, identity("later@company.example", "elsewhere.example"));
      expect(again.error).toBe("domain_not_allowed");
      expect(again.cookie).toBe("");
      const none = await google(company, { ...identity("later@company.example"), hd: undefined });
      expect(none.error).toBe("domain_not_allowed");

      // An existing password account is not linked by a refused identity, implicitly or by /link-social.
      const session = await passwordSignUp(open, "linker@company.example");
      const consumer = { ...identity("linker@company.example"), hd: undefined };
      expect((await google(company, consumer)).error).toBe("domain_not_allowed");
      expect((await google(company, consumer, { cookie: session, link: true })).error).toBe("domain_not_allowed");
      expect(await prisma.account.count({ where: { providerId: "google", user: { email: "linker@company.example" } } })).toBe(0);
      const account = await prisma.account.findFirstOrThrow({ where: { providerId: "google" } });
      expect(account.idToken).toBeNull();
      expect(account.accessToken).toBeNull();
    });
  });

  describe("single organization", () => {
    it("ignores the seeded local organization", async () => {
      const admin = await google(company, identity("admin@company.example"));
      expect(await onboarding(company, admin.cookie)).toEqual({ creation: "open", join: null, signInAgain: false });
      expect((await createOrganization(company, admin.cookie)).status).toBe(201);
      expect(await memberships("admin@company.example")).toEqual(["owner"]);
    });

    it("creates one organization when two people submit at once on two processes", async () => {
      // Password accounts cannot be joined, so the loser sees the closed answer.
      for (let round = 0; round < 5; round += 1) {
        await prisma.$executeRawUnsafe(`TRUNCATE "user", organization CASCADE`);
        const one = await passwordSignUp(open, `one-${round}@example.com`);
        const two = await passwordSignUp(open, `two-${round}@example.com`);
        const responses = await Promise.all([createOrganization(mixed, one, "One"), createOrganization(company, two, "Two")]);
        expect(responses.map((response) => response.status).sort()).toEqual([201, 403]);
        const loser = responses.find((response) => response.status === 403);
        expect(await errorCode(loser as Response)).toBe("ORGANIZATION_CREATION_CLOSED");
        expect(await prisma.organization.count({ where: { id: { not: "local-org" } } })).toBe(1);
        expect(await prisma.member.count()).toBe(1);
      }
    });

    it("joins an eligible loser of that race", async () => {
      const one = await google(company, identity("one@company.example"));
      const two = await google(second, identity("two@company.example"));
      const responses = await Promise.all([
        createOrganization(company, one.cookie, "One"),
        createOrganization(second, two.cookie, "Two"),
      ]);
      expect(responses.map((response) => response.status)).toEqual([201, 201]);
      const ids = await Promise.all(responses.map(async (response) => ((await response.json()) as { organization: { id: string } }).organization.id));
      expect(ids[0]).toBe(ids[1]);
      expect([...await memberships("one@company.example"), ...await memberships("two@company.example")].sort()).toEqual(["member", "owner"]);
    });

    it("keeps existing organizations and joins nobody when there are several", async () => {
      for (const name of ["a", "b"]) {
        const cookie = await passwordSignUp(open, `${name}@example.com`);
        expect((await createOrganization(open, cookie, name)).status).toBe(201);
      }
      const person = await google(company, identity("new@company.example"));
      expect(await memberships("new@company.example")).toEqual([]);
      expect(await onboarding(company, person.cookie)).toEqual({ creation: "closed", join: null, signInAgain: false });
      expect(await errorCode(await createOrganization(company, person.cookie))).toBe("ORGANIZATION_CREATION_CLOSED");
      expect(await errorCode(await post(company, "/api/v1/onboarding/join", person.cookie))).toBe("ORGANIZATION_CREATION_CLOSED");
      expect(await prisma.organization.count()).toBe(3);
    });
  });

  describe("automatic joining", () => {
    it("joins at sign-in, once, and selects the organization", async () => {
      await companyOwner();
      const person = await google(company, identity("new@company.example"));
      expect(await memberships("new@company.example")).toEqual(["member"]);
      expect((await get(company, "/api/v1/context", person.cookie)).status).toBe(200);
      const session = await prisma.session.findFirstOrThrow({ where: { user: { email: "new@company.example" } } });
      expect(session.activeOrganizationId).not.toBeNull();
      await google(company, identity("new@company.example"));
      expect(await memberships("new@company.example")).toEqual(["member"]);
      expect(await errorCode(await post(company, "/api/v1/onboarding/join", person.cookie))).toBe("ORGANIZATION_EXISTS");
    });

    it("adds one membership when the same person signs in on two processes at once", async () => {
      await companyOwner();
      await google(open, identity("twice@company.example"));
      expect(await memberships("twice@company.example")).toEqual([]);
      const results = await Promise.all([
        google(company, identity("twice@company.example")),
        google(second, identity("twice@company.example")),
      ]);
      expect(results.map((result) => result.error)).toEqual([null, null]);
      expect(await memberships("twice@company.example")).toEqual(["member"]);
    });

    it("offers the join to someone who signed in before the organization existed", async () => {
      const early = await google(company, identity("early@company.example"));
      await companyOwner();
      expect(await memberships("early@company.example")).toEqual([]);
      expect(await onboarding(company, early.cookie)).toEqual({ creation: "closed", join: { organization: { name: "Company" } }, signInAgain: false });
      expect((await post(company, "/api/v1/onboarding/join", early.cookie)).status).toBe(201);
      expect(await memberships("early@company.example")).toEqual(["member"]);
    });

    it("never joins a password session", async () => {
      await companyOwner();
      const cookie = await passwordSignUp(mixed, "typed@company.example");
      expect(await onboarding(mixed, cookie)).toEqual({ creation: "closed", join: null, signInAgain: false });
      expect(await errorCode(await createOrganization(mixed, cookie))).toBe("ORGANIZATION_CREATION_CLOSED");
      // Having a linked Google account is not a Google sign-in either.
      const linked = await google(mixed, identity("typed@company.example"), { cookie, link: true });
      expect(linked.error).toBeNull();
      expect(await prisma.account.count({ where: { providerId: "google", user: { email: "typed@company.example" } } })).toBe(1);
      expect(await onboarding(mixed, cookie)).toEqual({ creation: "closed", join: null, signInAgain: false });
      const password = await post(mixed, "/api/auth/sign-in/email", "", { email: "typed@company.example", password: PASSWORD });
      expect(await onboarding(mixed, cookieHeader(password))).toEqual({ creation: "closed", join: null, signInAgain: false });
      expect(await memberships("typed@company.example")).toEqual([]);
      await google(mixed, identity("typed@company.example"));
      expect(await memberships("typed@company.example")).toEqual(["member"]);
    });

    it("respects the member limit and suspension, and keeps the person signed in", async () => {
      await companyOwner();
      access.memberLimit = 1;
      const full = await google(company, identity("late@company.example"));
      expect(full.error).toBeNull();
      expect(full.cookie).not.toBe("");
      expect(await errorCode(await post(company, "/api/v1/onboarding/join", full.cookie))).toBe("LIMIT_REACHED");
      access.memberLimit = Number.POSITIVE_INFINITY;
      access.suspended = true;
      expect(await errorCode(await post(company, "/api/v1/onboarding/join", full.cookie))).toBe("ACCESS_SUSPENDED");
      await google(company, identity("late@company.example"));
      expect(await memberships("late@company.example")).toEqual([]);
      access.suspended = false;
      await google(company, identity("late@company.example"));
      expect(await memberships("late@company.example")).toEqual(["member"]);
    });

    it("fills only the last seat when two people arrive at once", async () => {
      await companyOwner();
      access.memberLimit = 2;
      await Promise.all([
        google(company, identity("p1@company.example")),
        google(second, identity("p2@company.example")),
      ]);
      expect(await prisma.member.count()).toBe(2);
    });

    it("consumes a matching pending invitation", async () => {
      const owner = await companyOwner();
      const token = await invite(owner, "invited@company.example");
      // The invitation already holds the last seat.
      access.memberLimit = 2;
      await google(company, identity("invited@company.example"));
      expect(await memberships("invited@company.example")).toEqual(["member"]);
      const row = await prisma.invitation.findFirstOrThrow({ where: { email: "invited@company.example" } });
      expect(row).toMatchObject({ status: "accepted", tokenHash: null });
      expect((await post(company, "/api/v1/invitations/preview", "", { token })).status).toBe(404);
    });

    it("does not rejoin a removed person until they accept a new invitation", async () => {
      const owner = await companyOwner();
      const member = await google(company, identity("gone@company.example"));
      expect(await memberships("gone@company.example")).toEqual(["member"]);
      await remove(owner, "gone@company.example");
      expect(await prisma.organizationJoinBlock.count()).toBe(1);
      expect(await onboarding(company, member.cookie)).toEqual({ creation: "closed", join: null, signInAgain: false });
      const back = await google(company, identity("gone@company.example"));
      expect(await memberships("gone@company.example")).toEqual([]);
      expect(await errorCode(await createOrganization(company, back.cookie))).toBe("ORGANIZATION_CREATION_CLOSED");

      const token = await invite(owner, "gone@company.example");
      // A pending invitation does not lift the block by itself.
      const invited = await google(company, identity("gone@company.example"));
      expect(await memberships("gone@company.example")).toEqual([]);
      expect((await post(company, "/api/v1/invitations/accept", invited.cookie, { token })).status).toBe(200);
      expect(await memberships("gone@company.example")).toEqual(["member"]);
      expect(await prisma.organizationJoinBlock.count()).toBe(0);
    });

    it("records a removal with the settings off, and drops it with the account", async () => {
      const owner = await companyOwner(open);
      const person = await passwordSignUp(open, "former@company.example");
      const response = await post(open, "/api/v1/organization/invitations", owner, { email: "former@company.example" });
      expect(response.status).toBe(201);
      const token = inviteTokens.get("former@company.example") ?? "";
      expect((await post(open, "/api/v1/invitations/accept", person, { token })).status).toBe(200);
      await remove(owner, "former@company.example");
      await google(company, identity("former@company.example"));
      expect(await memberships("former@company.example")).toEqual([]);
      await prisma.user.delete({ where: { email: "former@company.example" } });
      expect(await prisma.organizationJoinBlock.count()).toBe(0);
    });

    it("backfills blocks from removals made before the migration", async () => {
      await companyOwner();
      await google(company, identity("stayed@company.example"));
      await google(open, identity("left@company.example"));
      const organization = await prisma.organization.findFirstOrThrow({ where: { id: { not: "local-org" } } });
      const users = await prisma.user.findMany({ where: { email: { in: ["left@company.example", "stayed@company.example"] } } });
      for (const removed of [...users.map((user) => user.id), "deleted-user"]) {
        await prisma.memberRemovalAudit.create({
          data: {
            id: randomUUID(),
            organizationId: organization.id,
            actorUserId: "actor",
            actorMemberId: "actor-member",
            removedUserId: removed,
            removedMemberId: "old-member",
            action: "delete",
            artifactIds: [],
            artifactCount: 0,
          },
        });
      }
      const migration = readFileSync(`${apiRoot}/prisma/migrations/20270102000000_self_host_access/migration.sql`, "utf8");
      await prisma.invitation.create({
        data: {
          id: "old-invitation",
          organizationId: organization.id,
          email: "left@company.example",
          role: "member",
          status: "expired",
          expiresAt: new Date(Date.now() - 1_000),
          createdAt: new Date(Date.now() - 60_000),
          inviterId: users[0]?.id ?? "",
        },
      });
      // Resent after the removal, so the owner meant to bring the person back.
      await prisma.invitation.create({
        data: {
          id: "resent-invitation",
          organizationId: organization.id,
          email: "left@company.example",
          role: "member",
          status: "expired",
          expiresAt: new Date(Date.now() - 1_000),
          createdAt: new Date(Date.now() - 60_000),
          lastSentAt: new Date(Date.now() + 60_000),
          inviterId: users[0]?.id ?? "",
        },
      });
      await prisma.member.deleteMany({ where: { user: { email: "left@company.example" } } });
      const backfill = migration.slice(migration.indexOf('INSERT INTO "organization_join_block"'));
      for (const statement of backfill.split(";").filter((part) => part.trim())) {
        await prisma.$executeRawUnsafe(statement);
      }
      expect((await prisma.invitation.findUniqueOrThrow({ where: { id: "old-invitation" } })).status).toBe("canceled");
      expect((await prisma.invitation.findUniqueOrThrow({ where: { id: "resent-invitation" } })).status).toBe("expired");
      const blocks = await prisma.organizationJoinBlock.findMany({ include: { user: true } });
      expect(blocks.map((block) => block.user.email)).toEqual(["left@company.example"]);
    });
  });

  describe("an automatic join ends other ways into the account", () => {
    const victim = "victim@company.example";

    // Someone else registers the address first. Its owner then confirms the emailed link.
    async function preRegistered(): Promise<string> {
      const outsider = await passwordSignUp(mixed, victim, false);
      await prisma.user.update({ where: { email: victim }, data: { emailVerified: true } });
      await post(mixed, "/api/auth/request-password-reset", "", { email: victim });
      expect(await prisma.verification.count()).toBe(1);
      // Signed in, with no organization yet.
      expect((await get(mixed, "/api/v1/context", outsider)).status).toBe(403);
      return outsider;
    }

    async function expectShutOut(outsider: string, googleCookie: string) {
      expect(await memberships(victim)).toEqual(["member"]);
      expect((await get(mixed, "/api/v1/context", outsider)).status).toBe(401);
      const refused = await post(mixed, "/api/auth/api-key/create", outsider, { name: "agent" });
      expect([400, 401]).toContain(refused.status);
      expect(await refused.text()).not.toContain('"key"');
      const signIn = await post(mixed, "/api/auth/sign-in/email", "", { email: victim, password: PASSWORD });
      expect(signIn.status).toBe(401);
      expect(await prisma.account.count({ where: { providerId: "credential", user: { email: victim } } })).toBe(0);
      expect(await prisma.session.count({ where: { user: { email: victim } } })).toBe(1);
      expect(await prisma.verification.count()).toBe(0);
      expect(await prisma.apikey.count()).toBe(0);
      expect((await get(mixed, "/api/v1/context", googleCookie)).status).toBe(200);
      expect((await post(mixed, "/api/auth/api-key/create", googleCookie, { name: "mine" })).status).toBe(200);
    }

    it("at the Google callback", async () => {
      await companyOwner();
      const outsider = await preRegistered();
      const owner = await google(mixed, identity(victim));
      await expectShutOut(outsider, owner.cookie);
    });

    it("from onboarding", async () => {
      const outsider = await preRegistered();
      const owner = await google(mixed, identity(victim));
      await companyOwner();
      expect((await get(mixed, "/api/v1/context", outsider)).status).toBe(403);
      expect((await post(mixed, "/api/v1/onboarding/join", owner.cookie)).status).toBe(201);
      await expectShutOut(outsider, owner.cookie);
    });

    it("refuses a password sign-in that was already being checked", async () => {
      await companyOwner();
      const outsider = await preRegistered();
      const repository = mixed.app.get(OrganizationsRepository);
      const remove = repository.removeEarlierAccess.bind(repository);
      let racing: Promise<Response> | undefined;
      const spy = vi.spyOn(repository, "removeEarlierAccess").mockImplementation(async (...args) => {
        await remove(...args);
        // Not committed yet: the sign-in still reads the password, and its session insert waits.
        racing = post(mixed, "/api/auth/sign-in/email", "", { email: victim, password: PASSWORD });
        await waitForLockWaiter();
      });
      const owner = await google(mixed, identity(victim));
      spy.mockRestore();
      const response = await (racing as Promise<Response>);
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("INVALID_EMAIL_OR_PASSWORD");
      await expectShutOut(outsider, owner.cookie);
    });

    it("leaves a password that forgot password sets afterwards, and invitation accept alone", async () => {
      const ownerCookie = await companyOwner();
      const session = await passwordSignUp(mixed, "invitee@company.example");
      const token = await invite(ownerCookie, "invitee@company.example");
      expect((await post(mixed, "/api/v1/invitations/accept", session, { token })).status).toBe(200);
      const signIn = await post(mixed, "/api/auth/sign-in/email", "", { email: "invitee@company.example", password: PASSWORD });
      expect(signIn.status).toBe(200);
      expect((await get(mixed, "/api/v1/context", session)).status).toBe(200);
    });
  });

  describe("invitations and removal", () => {
    it("does not resend to a member, and cancels what a removal leaves behind", async () => {
      const owner = await companyOwner();
      const token = await invite(owner, "again@company.example");
      const row = await prisma.invitation.findFirstOrThrow({ where: { email: "again@company.example" } });
      await prisma.invitation.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });
      await google(company, identity("again@company.example"));
      const resend = () => post(company, `/api/v1/organization/invitations/${row.id}/resend`, owner);
      const member = await resend();
      expect(member.status).toBe(409);
      expect(await errorCode(member)).toBe("ALREADY_MEMBER");
      await remove(owner, "again@company.example");
      expect(await prisma.invitation.findUniqueOrThrow({ where: { id: row.id } }))
        .toMatchObject({ status: "canceled", tokenHash: null });
      expect(await errorCode(await resend())).toBe("INVITATION_CLOSED");
      expect((await post(company, "/api/v1/invitations/preview", "", { token })).status).toBe(404);
    });

    it("does not rejoin a person whose sign-in races their removal", async () => {
      const owner = await companyOwner();
      await google(company, identity("racer@company.example"));
      const repository = company.app.get(OrganizationsRepository);
      const block = repository.blockJoin.bind(repository);
      let racing: ReturnType<typeof google> | undefined;
      const spy = vi.spyOn(repository, "blockJoin").mockImplementation(async (...args) => {
        await block(...args);
        racing = google(second, identity("racer@company.example"));
        await waitForLockWaiter();
      });
      await remove(owner, "racer@company.example");
      spy.mockRestore();
      expect((await (racing as ReturnType<typeof google>)).error).toBeNull();
      expect(await memberships("racer@company.example")).toEqual([]);
    });
  });

  it("asks for a new Google sign-in once the old one is a day old", async () => {
    const early = await google(company, identity("slow@company.example"));
    await companyOwner();
    await prisma.$executeRawUnsafe(`UPDATE google_sign_in SET created_at = now() - interval '25 hours'`);
    expect(await onboarding(company, early.cookie)).toEqual({ creation: "closed", join: null, signInAgain: true });
    for (const response of [
      await post(company, "/api/v1/onboarding/join", early.cookie),
      await createOrganization(company, early.cookie),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("Continue with Google again to join.");
    }
    expect(await memberships("slow@company.example")).toEqual([]);
    await google(company, identity("slow@company.example"));
    expect(await memberships("slow@company.example")).toEqual(["member"]);
  });

  it("does not log an expected refusal to join", async () => {
    await companyOwner();
    access.memberLimit = 1;
    const errors = vi.spyOn(Logger.prototype, "error");
    await google(company, identity("full@company.example"));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("runs the documented administrator SQL", async () => {
    const guide = readFileSync(`${apiRoot}/../../docs/self-host/configuration.mdx`, "utf8");
    const sql = /```sql\n([\s\S]*?)```/.exec(guide)?.[1] ?? "";
    const email = "person@example.com";
    const session = await passwordSignUp(open, email);
    expect((await createOrganization(open, session)).status).toBe(201);
    expect((await post(open, "/api/auth/api-key/create", session, { name: "theirs" })).status).toBe(200);
    await prisma.user.update({ where: { email }, data: { emailVerified: false } });
    await post(open, "/api/auth/request-password-reset", "", { email });
    const statements = sql.split(";").map((part) => part.trim()).filter(Boolean);
    expect(statements.at(0)).toBe("begin");
    expect(statements.at(-1)).toBe("commit");
    await prisma.$transaction(async (tx) => {
      for (const statement of statements.slice(1, -1)) {
        await tx.$executeRawUnsafe(statement);
      }
    });
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).emailVerified).toBe(true);
    expect([
      await prisma.apikey.count(),
      await prisma.session.count(),
      await prisma.account.count(),
      await prisma.verification.count(),
    ]).toEqual([0, 0, 0, 0]);
  });

  async function waitForLockWaiter(): Promise<void> {
    await vi.waitFor(async () => {
      const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      expect(rows[0]?.waiting).toBeGreaterThan(0);
    }, { timeout: 3_000, interval: 25 });
  }

  it("claims local artifacts for a Google-only account", async () => {
    await companyOwner();
    await prisma.artifact.create({
      data: {
        id: randomUUID(),
        creatorUserId: localUserFixture.id,
        organizationId: "local-org",
        mimeType: "text/html",
        sizeBytes: 1,
        objectKey: "k",
      },
    });
    await expect(claimLocalArtifacts(prisma, "admin@company.example")).resolves.toMatchObject({ artifactsClaimed: 1 });
  });

  async function mountedApi(app: INestApplication): Promise<object> {
    return (app.get(AuthService) as unknown as { auth(): { api: object } }).auth().api;
  }
});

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
      throw new Error("Blob store is unused by the self-host access test");
    },
    async delete() {},
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register({ entitlements: TestEntitlements })] })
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
