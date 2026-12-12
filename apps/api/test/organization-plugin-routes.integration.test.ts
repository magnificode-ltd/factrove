import "reflect-metadata";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/create-auth.js";
import { ORGANIZATION_ACTION_UNAVAILABLE } from "../src/auth/organization-plugin.js";
import { TEST_AUTH_SECRET } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";
import { isClosedMountedRoute, listMountedAuthRoutes, mountedRouteRequest } from "./mounted-auth-routes.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));
const baseUrl = "http://localhost:3001";
const tokenHash = createHash("sha256").update("closed-auth-route-fixture").digest("hex");

describe("auth responses omit invitation token hashes", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let prisma: PrismaClient;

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

  it("keeps tokenHash out of every auth response for a member session", async () => {
    const email = "member-closed-routes@example.com";
    const auth = createAuth({
      prisma,
      baseURL: baseUrl,
      secret: TEST_AUTH_SECRET,
      trustedOrigins: ["http://localhost:3000"],
      cookieDomain: null,
      webOrigin: "http://localhost:3000",
      onUserCreated: async () => {},
      sendPasswordResetEmail: async () => {},
      sendVerificationEmail: async () => {},
    });
    const created = await auth.handler(signUpRequest(email));
    const createdText = await created.text();
    expect(created.status, createdText).toBe(200);
    expect(createdText).not.toContain("tokenHash");
    const userId = (JSON.parse(createdText) as { user?: { id?: string } }).user?.id;
    if (!userId) {
      throw new Error("sign-up did not return a user");
    }
    const cookie = cookieHeader(created);

    const organizationId = randomUUID();
    const invitationId = randomUUID();
    const now = new Date();
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Member Org", slug: `member-${organizationId.slice(0, 8)}`, createdAt: now },
    });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId,
        role: "member",
        createdAt: now,
      },
    });
    await prisma.session.updateMany({
      where: { userId },
      data: { activeOrganizationId: organizationId },
    });
    await prisma.invitation.create({
      data: {
        id: invitationId,
        organizationId,
        email,
        role: "member",
        status: "pending",
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
        inviterId: userId,
        tokenHash,
      },
    });
    expect(await prisma.member.findFirstOrThrow({ where: { userId, organizationId } })).toMatchObject({ role: "member" });

    const closed = listMountedAuthRoutes(auth).filter((route) => isClosedMountedRoute(route));
    expect(closed.some((route) => route.path === "/organization/list-invitations")).toBe(true);
    const scope = {
      query: { organizationId, id: invitationId, invitationId },
      body: {
        organizationId,
        invitationId,
        id: invitationId,
        keyId: "missing-key",
        slug: "member-org",
        email,
        role: "member",
      },
    };
    const responses: string[] = [];
    for (const route of closed) {
      const response = await auth.handler(mountedRouteRequest(route, cookie, { baseUrl, ...scope }));
      const text = await response.text();
      expect(response.status, `${route.method} ${route.path} ${text}`).toBe(403);
      expect(text).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
      responses.push(text);
    }

    const session = await auth.handler(new Request(`${baseUrl}/api/auth/get-session`, {
      headers: { cookie, origin: "http://localhost:3000" },
    }));
    const sessionText = await session.text();
    expect(session.status, sessionText).toBe(200);
    responses.push(sessionText);

    for (const text of responses) {
      expect(text).not.toContain("tokenHash");
      expect(text).not.toContain(tokenHash);
    }
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: invitationId } })).tokenHash).toBe(tokenHash);
  });
});

function signUpRequest(email: string): Request {
  return new Request(`${baseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
    },
    body: JSON.stringify({
      name: "Member Routes",
      email,
      password: "local-invite-check-1",
    }),
  });
}

function cookieHeader(response: Response): string {
  const pairs = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const parts = pairs.map((value) => value.split(";", 1)[0]?.trim()).filter((value): value is string => Boolean(value));
  if (parts.length > 0) {
    return parts.join("; ");
  }
  const single = response.headers.get("set-cookie");
  const first = single?.split(";", 1)[0]?.trim();
  if (!first) {
    throw new Error("sign-up did not set a session cookie");
  }
  return first;
}
