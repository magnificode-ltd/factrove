import { describe, expect, it } from "vitest";
import { type FactroveClient } from "@factrove/api-client";
import { suspendedRedirectPath } from "./access";

describe("suspendedRedirectPath", () => {
  const fakeClient = (getEntitlements: () => Promise<unknown>) =>
    ({ getEntitlements }) as unknown as FactroveClient;

  it("returns redirectTo for a suspended response with a same-origin path", async () => {
    const client = fakeClient(async () => ({
      status: "suspended",
      suspension: { redirectTo: "/settings", shareNotice: "Notice" },
    }));
    await expect(suspendedRedirectPath(client, "/artifacts")).resolves.toBe("/settings");
  });

  it("returns null for an open redirect", async () => {
    for (const redirectTo of ["//evil.example", "https://evil.example", "/%2F%2Fevil"]) {
      const client = fakeClient(async () => ({
        status: "suspended",
        suspension: { redirectTo, shareNotice: "Notice" },
      }));
      await expect(suspendedRedirectPath(client, "/artifacts")).resolves.toBeNull();
    }
  });

  it("returns null for an active response", async () => {
    const client = fakeClient(async () => ({ status: "active" }));
    await expect(suspendedRedirectPath(client, "/artifacts")).resolves.toBeNull();
  });

  it("returns null when the path equals currentPath", async () => {
    const client = fakeClient(async () => ({
      status: "suspended",
      suspension: { redirectTo: "/settings", shareNotice: "Notice" },
    }));
    await expect(suspendedRedirectPath(client, "/settings")).resolves.toBeNull();
  });

  it("returns null when getEntitlements throws", async () => {
    const client = fakeClient(async () => {
      throw new Error("boom");
    });
    await expect(suspendedRedirectPath(client, "/artifacts")).resolves.toBeNull();
  });

  it("returns null when the suspension redirect is missing", async () => {
    const client = fakeClient(async () => ({ status: "suspended" }));
    await expect(suspendedRedirectPath(client, "/artifacts")).resolves.toBeNull();
  });
});
