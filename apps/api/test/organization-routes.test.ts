import type { PrismaClient } from "@prisma/client";
import { memoryAdapter } from "better-auth/adapters/memory";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/create-auth.js";
import {
  ORGANIZATION_ACTION_UNAVAILABLE,
  rejectClosedOrganizationAction,
} from "../src/auth/organization-plugin.js";
import { TEST_AUTH_SECRET } from "./auth-session.js";
import { isClosedMountedRoute, listMountedAuthRoutes, mountedRouteRequest } from "./mounted-auth-routes.js";

describe("closed organization routes", () => {
  it("allows no organization plugin path and rejects unused api key routes", () => {
    expect(() => rejectClosedOrganizationAction("/organization/create")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("organization/update-member-role")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/set-active")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/get-organization?organizationSlug=outsider")).toThrow(
      ORGANIZATION_ACTION_UNAVAILABLE,
    );
    expect(() => rejectClosedOrganizationAction("/organization/get-full-organization")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/check-slug")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/list")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/list-invitations")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/get-invitation")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/list-user-invitations")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/list-members")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/get-active-member")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/get-active-member-role")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/organization/has-permission")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/api/auth/organization/list")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/api-key/get")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/api-key/update")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/api/auth/api-key/get?id=key-1")).toThrow(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(() => rejectClosedOrganizationAction("/sign-up/email")).not.toThrow();
    expect(() => rejectClosedOrganizationAction("/api-key/create")).not.toThrow();
    expect(() => rejectClosedOrganizationAction("/api-key/list")).not.toThrow();
    expect(() => rejectClosedOrganizationAction("/api-key/delete")).not.toThrow();
    expect(() => rejectClosedOrganizationAction("/get-session")).not.toThrow();
    expect(() => rejectClosedOrganizationAction(undefined)).not.toThrow();
  });

  it("signs up without an organization and rejects the mounted management routes", async () => {
    const auth = createAuth({
      prisma: {} as PrismaClient,
      database: memoryAdapter({
        user: [],
        session: [],
        account: [],
        verification: [],
        apikey: [],
        organization: [],
        member: [],
        invitation: [],
      }),
      baseURL: "http://localhost:3001",
      secret: TEST_AUTH_SECRET,
      trustedOrigins: ["http://localhost:3000"],
      cookieDomain: null,
      webOrigin: "http://localhost:3000",
      onUserCreated: async () => {},
      sendPasswordResetEmail: async () => {},
      sendVerificationEmail: async () => {},
    });

    const created = await auth.handler(signUpRequest("org-lock@example.invalid"));
    expect(created.status).toBe(200);
    const cookie = cookieHeader(created);

    const listed = await auth.handler(new Request("http://localhost:3001/api/auth/organization/list", {
      headers: { cookie, origin: "http://localhost:3000" },
    }));
    expect(listed.status).toBe(403);
    expect(await listed.text()).toContain(ORGANIZATION_ACTION_UNAVAILABLE);

    const closed: Array<{ path: string; body: unknown }> = [
      { path: "/organization/create", body: { name: "Ada Org", slug: "ada-org" } },
      { path: "/organization/update", body: { data: { name: "Renamed", slug: "renamed" } } },
      { path: "/organization/delete", body: { organizationId: "org-1" } },
      { path: "/organization/invite-member", body: { email: "member@example.invalid", role: "member" } },
      { path: "/organization/cancel-invitation", body: { invitationId: "invite-1" } },
      { path: "/organization/accept-invitation", body: { invitationId: "invite-1" } },
      { path: "/organization/reject-invitation", body: { invitationId: "invite-1" } },
      { path: "/organization/remove-member", body: { memberIdOrEmail: "member@example.invalid" } },
      { path: "/organization/update-member-role", body: { memberId: "member-1", role: "admin" } },
      { path: "/organization/leave", body: { organizationId: "org-1" } },
      { path: "/organization/set-active", body: { organizationId: null } },
      { path: "/organization/set-active", body: { organizationSlug: null } },
      { path: "/organization/set-active", body: { organizationId: "org-1" } },
      { path: "/organization/set-active", body: {} },
    ];
    for (const route of closed) {
      const response = await auth.handler(jsonRequest(route.path, cookie, route.body));
      const text = await response.text();
      expect(response.status, `${route.path} ${text}`).toBe(403);
      expect(text).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
    }

    const slug = await auth.handler(jsonRequest("/organization/check-slug", cookie, { slug: "ada-org" }));
    const slugText = await slug.text();
    expect(slug.status, slugText).toBe(403);
    expect(slugText).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
    const stillClosed = await auth.handler(new Request("http://localhost:3001/api/auth/organization/list", {
      headers: { cookie, origin: "http://localhost:3000" },
    }));
    expect(stillClosed.status).toBe(403);
  });

  it("leaves the stored active organization unchanged when set-active and organization reads are rejected", async () => {
    const db: Record<string, Array<Record<string, unknown>>> = {
      user: [],
      session: [],
      account: [],
      verification: [],
      apikey: [],
      organization: [],
      member: [],
      invitation: [],
    };
    const auth = createAuth({
      prisma: {} as PrismaClient,
      database: memoryAdapter(db),
      baseURL: "http://localhost:3001",
      secret: TEST_AUTH_SECRET,
      trustedOrigins: ["http://localhost:3000"],
      cookieDomain: null,
      webOrigin: "http://localhost:3000",
      onUserCreated: async () => {},
      sendPasswordResetEmail: async () => {},
      sendVerificationEmail: async () => {},
    });
    const created = await auth.handler(signUpRequest("org-active@example.invalid"));
    expect(created.status).toBe(200);
    const cookie = cookieHeader(created);
    const session = db.session[0];
    expect(session?.userId).toEqual(expect.any(String));
    const userId = session?.userId;
    const now = new Date();
    db.organization.push(
      { id: "home-org", name: "Home", slug: "home", createdAt: now },
      { id: "other-org", name: "Other", slug: "other", createdAt: now },
      { id: "outsider-org", name: "Outsider", slug: "outsider", createdAt: now },
    );
    db.member.push(
      { id: "member-home", organizationId: "home-org", userId, role: "owner", createdAt: now },
      { id: "member-other", organizationId: "other-org", userId, role: "member", createdAt: now },
    );
    session.activeOrganizationId = "home-org";

    const posts: unknown[] = [
      { organizationId: "other-org" },
      { organizationSlug: "other" },
      {},
      { organizationId: "outsider-org" },
      { organizationSlug: "outsider" },
    ];
    for (const body of posts) {
      const response = await auth.handler(jsonRequest("/organization/set-active", cookie, body));
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(text).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
      expect(storedActiveOrganizationId(db, userId)).toBe("home-org");
    }

    const reads = [
      "/organization/get-organization?organizationId=outsider-org",
      "/organization/get-organization?organizationSlug=outsider",
      "/organization/get-full-organization?organizationId=outsider-org",
      "/organization/get-full-organization?organizationSlug=outsider",
      "/organization/get-organization",
      "/organization/get-full-organization",
    ];
    for (const path of reads) {
      const response = await auth.handler(new Request(`http://localhost:3001/api/auth${path}`, {
        headers: { cookie },
      }));
      const text = await response.text();
      expect(response.status, `${path} ${text}`).toBe(403);
      expect(text).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
      expect(storedActiveOrganizationId(db, userId)).toBe("home-org");
    }
  });
});

const memberRouteDb: Record<string, Array<Record<string, unknown>>> = {
  user: [],
  session: [],
  account: [],
  verification: [],
  apikey: [],
  organization: [],
  member: [],
  invitation: [],
};
const memberRouteAuth = createRouteAuth(memberRouteDb);
const mountedAuthRoutes = listMountedAuthRoutes(memberRouteAuth);
const closedAuthRoutes = mountedAuthRoutes.filter((route) => isClosedMountedRoute(route));

describe("member session on mounted auth routes", () => {
  let cookie = "";

  beforeAll(async () => {
    const created = await memberRouteAuth.handler(signUpRequest("member-routes@example.invalid"));
    expect(created.status).toBe(200);
    cookie = cookieHeader(created);
    const session = memberRouteDb.session[0];
    if (!session || typeof session.userId !== "string") {
      throw new Error("sign-up did not store a session");
    }
    const now = new Date();
    memberRouteDb.organization.push({
      id: "member-org",
      name: "Member Org",
      slug: "member-org",
      createdAt: now,
    });
    memberRouteDb.member.push({
      id: "member-row",
      organizationId: "member-org",
      userId: session.userId,
      role: "member",
      createdAt: now,
    });
    session.activeOrganizationId = "member-org";
  });

  it("gives a member session 403 on each organization route", async () => {
    const organizationRoutes = mountedAuthRoutes.filter((route) => route.path.includes("/organization/"));
    expect(organizationRoutes.length).toBeGreaterThan(0);
    expect(memberRouteDb.member[0]?.role).toBe("member");
    for (const route of organizationRoutes) {
      const response = await memberRouteAuth.handler(mountedRouteRequest(route, cookie));
      const text = await response.text();
      expect(response.status, `${route.method} ${route.path} ${text}`).toBe(403);
      expect(text).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
      expect(memberRouteDb.session[0]?.activeOrganizationId).toBe("member-org");
    }
  });

  it("walks mounted routes that must stay closed", () => {
    expect(closedAuthRoutes.map((route) => `${route.method} ${route.path}`)).toEqual(expect.arrayContaining([
      "GET /organization/list",
      "GET /organization/list-invitations",
      "GET /organization/get-invitation",
      "GET /organization/list-user-invitations",
      "GET /organization/list-members",
      "GET /organization/get-active-member",
      "GET /organization/get-active-member-role",
      "POST /organization/has-permission",
      "POST /organization/check-slug",
      "GET /api-key/get",
      "POST /api-key/update",
    ]));
    expect(mountedAuthRoutes.some((route) => route.path === "/get-session")).toBe(true);
    expect(closedAuthRoutes.some((route) => route.path === "/api-key/create" || route.path === "/api-key/list" || route.path === "/api-key/delete")).toBe(false);
  });

  it.each(closedAuthRoutes)("$method $path is not reachable", async (route) => {
    const response = await memberRouteAuth.handler(mountedRouteRequest(route, cookie));
    const text = await response.text();
    expect(response.status, text).toBe(403);
    expect(text).toContain(ORGANIZATION_ACTION_UNAVAILABLE);
    expect(text).not.toContain("tokenHash");
  });
});

function storedActiveOrganizationId(db: Record<string, Array<Record<string, unknown>>>, userId: unknown): unknown {
  return db.session.find((row) => row.userId === userId)?.activeOrganizationId;
}

function signUpRequest(email: string): Request {
  return jsonRequest("/sign-up/email", undefined, {
    name: "Org Lock",
    email,
    password: "local-invite-check-1",
  });
}

function jsonRequest(path: string, cookie: string | undefined, body: unknown): Request {
  const headers = new Headers({
    "content-type": "application/json",
    origin: "http://localhost:3000",
  });
  if (cookie) {
    headers.set("cookie", cookie);
  }
  return new Request(`http://localhost:3001/api/auth${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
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

function createRouteAuth(db: Record<string, Array<Record<string, unknown>>>) {
  return createAuth({
    prisma: {} as PrismaClient,
    database: memoryAdapter(db),
    baseURL: "http://localhost:3001",
    secret: TEST_AUTH_SECRET,
    trustedOrigins: ["http://localhost:3000"],
    cookieDomain: null,
    webOrigin: "http://localhost:3000",
    onUserCreated: async () => {},
    sendPasswordResetEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
}
