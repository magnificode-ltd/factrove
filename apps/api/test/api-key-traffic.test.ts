import {
  API_KEY_DEFAULT_EXPIRES_IN_SECONDS,
  API_KEY_EXPIRES_IN_30_DAYS,
  API_KEY_EXPIRES_IN_365_DAYS,
  API_KEY_EXPIRES_IN_90_DAYS,
} from "@factrove/contracts";
import { describe, expect, it } from "vitest";
import { API_KEY_EXPIRES_IN_MESSAGE, apiKeyExpiresIn } from "../src/auth/api-key-scope.js";
import { ApiKeyTokenBucket } from "../src/auth/api-key-rate-limit.js";
import { safeAuthLogText } from "../src/auth/auth-log.js";
import { apiKeyRequestLogLine, matchedHttpRoute, scrubLoggedError, storedKeyStart } from "../src/auth/api-key-request-log.js";
import { mcpBatchTooLargeMessage, mcpMessageCount, mcpRequestRoute } from "../src/mcp/mcp-http.js";
import { mcpTransportErrorCode } from "../src/mcp/mcp-transport-log.js";

describe("API key expiry choices", () => {
  it("uses 90 days when expiresIn is omitted and accepts the listed choices", () => {
    expect(apiKeyExpiresIn({ name: "cli" })).toBe(API_KEY_DEFAULT_EXPIRES_IN_SECONDS);
    expect(apiKeyExpiresIn({})).toBe(API_KEY_EXPIRES_IN_90_DAYS);
    expect(apiKeyExpiresIn({ expiresIn: null })).toBeNull();
    expect(apiKeyExpiresIn({ expiresIn: API_KEY_EXPIRES_IN_30_DAYS })).toBe(API_KEY_EXPIRES_IN_30_DAYS);
    expect(apiKeyExpiresIn({ expiresIn: API_KEY_EXPIRES_IN_365_DAYS })).toBe(API_KEY_EXPIRES_IN_365_DAYS);
  });

  it("rejects a lifetime that is not one of the choices", () => {
    expect(() => apiKeyExpiresIn({ expiresIn: 60 * 60 * 24 })).toThrow(API_KEY_EXPIRES_IN_MESSAGE);
    expect(() => apiKeyExpiresIn({ expiresIn: "7776000" })).toThrow(API_KEY_EXPIRES_IN_MESSAGE);
    expect(() => apiKeyExpiresIn({ expiresIn: 0 })).toThrow(API_KEY_EXPIRES_IN_MESSAGE);
  });
});

describe("API key lifetime limit", () => {
  it("defaults to the shorter of 90 days and the limit", () => {
    expect(apiKeyExpiresIn({}, API_KEY_EXPIRES_IN_30_DAYS)).toBe(API_KEY_EXPIRES_IN_30_DAYS);
    expect(apiKeyExpiresIn({}, API_KEY_EXPIRES_IN_365_DAYS)).toBe(API_KEY_EXPIRES_IN_90_DAYS);
  });

  it("rejects null and any choice over the limit", () => {
    const over = /limits API keys to 90 days/;
    expect(() => apiKeyExpiresIn({ expiresIn: null }, API_KEY_EXPIRES_IN_90_DAYS)).toThrow(over);
    expect(() => apiKeyExpiresIn({ expiresIn: API_KEY_EXPIRES_IN_365_DAYS }, API_KEY_EXPIRES_IN_90_DAYS)).toThrow(over);
    expect(apiKeyExpiresIn({ expiresIn: API_KEY_EXPIRES_IN_90_DAYS }, API_KEY_EXPIRES_IN_90_DAYS)).toBe(API_KEY_EXPIRES_IN_90_DAYS);
  });
});

describe("API key token bucket", () => {
  it("allows the configured burst and then reports how long to wait", () => {
    let now = 1_000;
    const bucket = new ApiKeyTokenBucket(2, () => now);
    expect(bucket.take("key-a")).toEqual({ allowed: true });
    expect(bucket.take("key-a")).toEqual({ allowed: true });
    const denied = bucket.take("key-a");
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
    expect(bucket.take("key-b")).toEqual({ allowed: true });
    now += 30_000;
    expect(bucket.take("key-a")).toEqual({ allowed: true });
  });

  it("refuses a batch larger than the remaining tokens without spending them", () => {
    const bucket = new ApiKeyTokenBucket(2, () => 0);
    const denied = bucket.take("key-a", 3);
    expect(denied.allowed).toBe(false);
    expect(bucket.take("key-a", 2)).toEqual({ allowed: true });
    expect(bucket.take("key-a", 1).allowed).toBe(false);
  });
});

describe("API key request log", () => {
  it("records the key id and prefix and leaves the secret out", () => {
    const secret = "ftrv_full_secret_value_not_for_logs";
    const line = apiKeyRequestLogLine({
      keyId: "key-1",
      keyStart: storedKeyStart(secret.slice(0, 12)),
      organizationId: "org-1",
      route: `POST /mcp?token=${secret}`,
      statusCode: 200,
      durationMs: 12,
    });
    expect(line).toContain("key-1");
    expect(line).toContain(secret.slice(0, 12));
    expect(line).not.toContain(secret);
    expect(line).not.toContain("authorization");
    const parsed = JSON.parse(line) as { route: string; keyStart: string };
    expect(parsed.route).toBe("POST /mcp?token=[redacted]");
    expect(parsed.keyStart).toBe(secret.slice(0, 12));
    expect(storedKeyStart(secret)).toBe("");
  });

  it("names an MCP tool and scrubs an error that contains a key", () => {
    expect(mcpRequestRoute({
      method: "tools/call",
      params: { name: "factrove_list", arguments: { secret: "ftrv_hidden" } },
    })).toBe("factrove_list");
    expect(mcpRequestRoute({ method: "tools/list" })).toBe("tools/list");
    expect(mcpRequestRoute([
      { method: "tools/call", params: { name: "factrove_list" } },
      { method: "tools/call", params: { name: "factrove_get_current_auth_context" } },
    ])).toBe("factrove_list,factrove_get_current_auth_context");
    const planted = "planted-method-value-not-a-tool";
    expect(mcpRequestRoute({ method: planted })).toBe("other");
    expect(mcpRequestRoute({ method: "tools/call", params: { name: planted } })).toBe("other");
    expect(mcpRequestRoute({ method: planted })).not.toContain(planted);
    expect(mcpBatchTooLargeMessage(600)).toBe("A JSON-RPC batch cannot contain more than 600 messages.");
    expect(matchedHttpRoute({
      method: "PUT",
      baseUrl: "/api/v1/artifacts",
      route: { path: "/:id/content" },
    })).toBe("PUT /api/v1/artifacts/:id/content");
    expect(matchedHttpRoute({
      method: "PUT",
      route: { path: "/api/v1/artifacts/:id/content" },
    })).toBe("PUT /api/v1/artifacts/:id/content");
    const rawId = "ada@example.com";
    expect(matchedHttpRoute({
      method: "PUT",
      route: { path: `/api/v1/artifacts/${rawId}/content` },
    })).toBe("PUT unmatched");
    expect(matchedHttpRoute({
      method: "PUT",
      route: { path: `/api/v1/artifacts/${rawId}/content` },
    })).not.toContain(rawId);
    expect(mcpMessageCount([{}, {}, {}])).toBe(3);
    expect(mcpMessageCount({ method: "tools/list" })).toBe(1);
    expect(scrubLoggedError(new Error("Bearer ftrv_hidden failed"))).toBe("Request failed.");
    expect(scrubLoggedError(new Error("The upstream timed out."))).toBe("The upstream timed out.");
  });

  it("logs a fixed category for a transport error", () => {
    const planted = "sk_test_secretvalue.ada@example.com";
    const protocol = mcpTransportErrorCode(new Error(
      `Bad Request: Unsupported protocol version: ${planted} (supported versions: 2025-11-25)`,
    ));
    const host = mcpTransportErrorCode(new Error(`Invalid Host header: ${planted}`));
    const origin = mcpTransportErrorCode(new Error(`Invalid Origin header: https://example.invalid/${planted}`));
    expect(protocol).toBe("mcp_unsupported_protocol_version");
    expect(host).toBe("mcp_invalid_host");
    expect(origin).toBe("mcp_invalid_origin");
    expect(mcpTransportErrorCode(new Error(`request failed ${planted}`))).toBe("mcp_transport_error");
    expect(mcpTransportErrorCode(planted)).toBe("mcp_transport_error");
    for (const code of [protocol, host, origin]) {
      expect(code).not.toContain(planted);
      expect(code).not.toContain("ada@example.com");
    }
  });
});

describe("auth rejection log", () => {
  it("logs a fixed reason for a rejected URL", () => {
    const planted = "https://example.invalid/reset?token=sk_test_secretvalue&user=ada@example.com";
    expect(safeAuthLogText(`Invalid origin: ${planted}`)).toBe("Rejected origin");
    expect(safeAuthLogText(`Invalid callbackURL: ${planted}`)).toBe("Rejected callback URL");
    expect(safeAuthLogText(`Invalid redirectURL: ${planted}`)).toBe("Rejected redirect URL");
    expect(safeAuthLogText(`If it's a valid URL, please add ${planted} to trustedOrigins`)).toBe("Rejected URL");
    expect(safeAuthLogText("User not found")).toBe("User not found");
    expect(safeAuthLogText(`Invalid callbackURL: ${planted}`)).not.toContain("sk_test_secretvalue");
    expect(safeAuthLogText(`Invalid callbackURL: ${planted}`)).not.toContain("ada@example.com");
  });
});
