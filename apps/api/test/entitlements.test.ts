import "reflect-metadata";
import { EntitlementsController } from "../src/controllers/entitlements.controller.js";
import type { ActorService } from "../src/auth/actor.service.js";
import { Injectable } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  apiErrorCatalog,
  entitlementsSchema,
  isSameOriginPath,
  type EntitlementsResponse,
} from "@factrove/contracts";
import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { RAW_BODY_PATHS } from "../src/auth/auth.middleware.js";
import { AppModule } from "../src/app.module.js";
import { ENTITLEMENTS, type Entitlements } from "../src/entitlements/entitlements.js";
import { UnlimitedEntitlements, unlimitedEntitlementsResponse } from "../src/entitlements/unlimited-entitlements.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "../src/storage/blob-store.js";
import { TEST_AUTH_SECRET } from "./auth-session.js";

const unlimited = {
  status: "active",
  limits: {},
  banner: null,
  billing: { enabled: false },
} as const;

const config: ApiConfig = {
  host: "127.0.0.1",
  port: 3001,
  webOrigin: "http://localhost:3000",
  apiPublicOrigin: "http://localhost:3001",
  publicBaseUrl: "http://localhost:3000",
  authSecret: TEST_AUTH_SECRET,
  authCookieDomain: null,
  trustedProxies: [],
  shareTokenKey: null,
  turnstileSecret: null,
  google: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "support@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: false,
};

const store: BlobStore = {
  async put() {},
  async get() {
    throw new Error("unused");
  },
  async delete() {},
};

@Injectable()
class SuspendedEntitlements implements Entitlements {
  get(organizationId: string): Promise<EntitlementsResponse> {
    return Promise.resolve(entitlementsSchema.parse({
      status: "suspended",
      limits: { members: 1 },
      features: { "share.password": false },
      suspension: { redirectTo: "/account", shareNotice: "This link isn't available right now." },
      banner: { text: `Paused for ${organizationId}`, href: "/account" },
      billing: { enabled: true },
    }));
  }

  assert(): Promise<void> {
    return Promise.resolve();
  }
}

describe("entitlement response", () => {
  it("accepts the unlimited shape and an omitted billing field", () => {
    expect(entitlementsSchema.parse(unlimited)).toEqual(unlimited);
    expect(entitlementsSchema.parse({ status: "active", limits: {}, banner: null })).toEqual({
      status: "active",
      limits: {},
      banner: null,
    });
    expect(entitlementsSchema.parse({ status: "active", limits: {} })).toEqual({
      status: "active",
      limits: {},
    });
    expect(entitlementsSchema.parse({
      status: "active",
      limits: { members: null },
      banner: null,
      billing: { enabled: false, extra: "dropped" },
      plan: "dropped",
    })).toEqual({
      status: "active",
      limits: { members: null },
      banner: null,
      billing: { enabled: false },
    });
  });

  it("accepts a same-origin path and rejects an open redirect", () => {
    expect(isSameOriginPath("/account")).toBe(true);
    expect(isSameOriginPath("/")).toBe(true);
    expect(entitlementsSchema.parse({
      status: "suspended",
      limits: { members: 2 },
      suspension: { redirectTo: "/account", shareNotice: "Unavailable." },
      banner: { text: "Heads up", href: "/account" },
      billing: { enabled: true },
    }).suspension?.redirectTo).toBe("/account");

    for (const path of [
      "//evil.example",
      "/\\evil",
      "https://example.com/account",
      "account",
      "/%2F%2Fevil.example",
      "/account%2Fsecret",
      "/account%2fsecret",
      "/account%5Csecret",
      "/account%5csecret",
      "/account%252Fsecret",
    ]) {
      expect(isSameOriginPath(path)).toBe(false);
      expect(entitlementsSchema.safeParse({
        status: "suspended",
        limits: {},
        suspension: { redirectTo: path, shareNotice: "Unavailable." },
        banner: null,
      }).success).toBe(false);
    }
    expect(entitlementsSchema.safeParse({
      status: "active",
      limits: {},
      banner: { text: "Hello", href: "//evil.example" },
    }).success).toBe(false);
    expect(entitlementsSchema.safeParse({
      status: "active",
      limits: {},
      banner: { text: "Hello\nthere" },
    }).success).toBe(false);
    for (const text of ["Hello\u0000", "Hello\u001F", "Hello\u007F", "Hello\u0085", "Hello\u009F"]) {
      expect(entitlementsSchema.safeParse({
        status: "active",
        limits: {},
        banner: { text },
      }).success).toBe(false);
      expect(entitlementsSchema.safeParse({
        status: "suspended",
        limits: {},
        suspension: { redirectTo: "/account", shareNotice: text },
        banner: null,
      }).success).toBe(false);
    }
    expect(entitlementsSchema.safeParse({
      status: "active",
      limits: {},
      banner: { text: "Hello \u00A0" },
    }).success).toBe(true);
  });

  it("names the access and limit codes in the catalog", () => {
    const codes = apiErrorCatalog.map((entry) => entry.code);
    expect(codes).toContain("ACCESS_SUSPENDED");
    expect(codes).toContain("LIMIT_REACHED");
  });
});

describe("default entitlements", () => {
  const entitlements = new UnlimitedEntitlements();

  it("reports active access with no limits and billing disabled", async () => {
    await expect(entitlements.get("org-1")).resolves.toEqual(unlimitedEntitlementsResponse);
    expect(unlimitedEntitlementsResponse).toEqual(unlimited);
    expect(unlimitedEntitlementsResponse).not.toHaveProperty("suspension");
    expect(unlimitedEntitlementsResponse).not.toHaveProperty("features");
  });

  it("allows every action, including inside a caller transaction", async () => {
    await expect(entitlements.assert("org-1", "members.invite")).resolves.toBeUndefined();
    const tx = {} as Prisma.TransactionClient;
    await expect(entitlements.assert("org-1", "share.password", tx)).resolves.toBeUndefined();
  });
});

describe("entitlements binding", () => {
  it("uses the passed provider and raw body paths", async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register({ entitlements: SuspendedEntitlements, rawBodyPaths: ["/hooks/raw"] })],
    })
      .overrideProvider(API_CONFIG)
      .useValue(config)
      .overrideProvider(BLOB_STORE)
      .useValue(store)
      .compile();
    expect(moduleRef.get(ENTITLEMENTS)).toBeInstanceOf(SuspendedEntitlements);
    expect(moduleRef.get(RAW_BODY_PATHS)).toEqual(["/hooks/raw"]);
    await moduleRef.close();
  });

  it("binds unlimited access when no provider is passed", async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register()],
    })
      .overrideProvider(API_CONFIG)
      .useValue(config)
      .overrideProvider(BLOB_STORE)
      .useValue(store)
      .compile();
    expect(moduleRef.get(ENTITLEMENTS)).toBeInstanceOf(UnlimitedEntitlements);
    expect(moduleRef.get(RAW_BODY_PATHS)).toEqual([]);
    await moduleRef.close();
  });

  it("rejects a raw body path that is not an absolute path", () => {
    expect(() => AppModule.register({ rawBodyPaths: ["hooks/raw"] })).toThrow(/absolute request paths/);
    expect(() => AppModule.register({ rawBodyPaths: ["/hooks/raw?x=1"] })).toThrow(/absolute request paths/);
    expect(() => AppModule.register({ rawBodyPaths: ["//hooks/raw"] })).toThrow(/absolute request paths/);
  });
});

describe("EntitlementsController banner", () => {
  const banner = { text: "Ends soon. Change it.", href: "/account", memberText: "Ends soon." };

  async function bannerFor(owner: boolean) {
    const actors = {
      requireOrganizationActor: async () => ({ organization: { id: "org-1" }, membershipId: "member-1" }),
      organizationAccess: async () => ({ status: "active", limits: {}, banner }),
      isOwner: async () => owner
    } as unknown as ActorService;
    return (await new EntitlementsController(actors).getEntitlements({ headers: {} })).banner;
  }

  it("gives owners the text and link", async () => {
    await expect(bannerFor(true)).resolves.toEqual({ text: banner.text, href: banner.href });
  });

  it("gives members only the member text", async () => {
    await expect(bannerFor(false)).resolves.toEqual({ text: banner.memberText });
  });
});
