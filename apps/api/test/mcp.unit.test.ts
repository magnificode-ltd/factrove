import { describe, expect, it } from "vitest";
import { DESTRUCTIVE_FACTROVE_TOOLS, FACTROVE_TOOL_ANNOTATIONS, FACTROVE_TOOL_NAMES } from "../src/mcp/mcp-annotations.js";
import { sliceUtf8, UNTRUSTED_CONTENT_NOTICE } from "../src/mcp/mcp-content.js";
import { mapToolError } from "../src/mcp/mcp-errors.js";
import { MCP_JSON_BODY_MAX_BYTES } from "../src/mcp/mcp-http.js";
import { mcpOriginError } from "../src/mcp/mcp-origin.js";
import { getInputSchema, uploadInputSchema } from "../src/mcp/mcp-schemas.js";
import { MAX_UPLOAD_BYTES } from "../src/rendering/html-policy.js";
import { readMcpEnabled } from "../src/services/api-config.js";
import { ApiErrorException } from "../src/services/api-error.js";

const allowed = ["http://localhost:3000"];

describe("MCP configuration", () => {
  it("enables only the exact true flag", () => {
    expect(readMcpEnabled(undefined)).toBe(false);
    expect(readMcpEnabled("")).toBe(false);
    expect(readMcpEnabled("false")).toBe(false);
    expect(readMcpEnabled("1")).toBe(false);
    expect(readMcpEnabled(" true ")).toBe(true);
    expect(readMcpEnabled("TRUE")).toBe(true);
  });

  it("sizes the JSON body for one max upload plus JSON encoding", () => {
    expect(MCP_JSON_BODY_MAX_BYTES).toBeGreaterThan(MAX_UPLOAD_BYTES);
    expect(MCP_JSON_BODY_MAX_BYTES).toBe(MAX_UPLOAD_BYTES * 2 + 64 * 1024);
  });
});

describe("MCP origin", () => {
  it("allows a missing origin and the instance web origin", () => {
    expect(mcpOriginError({}, allowed)).toBeNull();
    expect(mcpOriginError({ origin: "http://localhost:3000" }, allowed)).toBeNull();
  });

  it("rejects other browser origins, null, and repeated origins", () => {
    expect(mcpOriginError({ origin: "https://evil.example" }, allowed)).toMatch(/not allowed/);
    expect(mcpOriginError({ origin: "null" }, allowed)).toMatch(/not allowed/);
    expect(mcpOriginError({ origin: "" }, allowed)).toMatch(/not allowed/);
    expect(mcpOriginError({ origin: ["http://localhost:3000", "https://evil.example"] }, allowed)).toMatch(/not allowed/);
  });
});

describe("MCP content window", () => {
  it("pages on character boundaries and keeps the notice text free of the bytes", () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const first = sliceUtf8(bytes, 0, 4);
    const second = sliceUtf8(bytes, first.nextOffset ?? 0, 4);
    const third = sliceUtf8(bytes, second.nextOffset ?? 0, 4);
    expect(first.text + second.text + third.text).toBe("abcdefghij");
    expect(third.nextOffset).toBeNull();
    expect(UNTRUSTED_CONTENT_NOTICE).not.toContain("abcdefghij");
  });

  it("does not split a multibyte character", () => {
    const bytes = new TextEncoder().encode("éé");
    const first = sliceUtf8(bytes, 0, 3);
    expect(first.text).toBe("é");
    expect(first.nextOffset).toBe(2);
    expect(() => sliceUtf8(bytes, 1, 4)).toThrow(/UTF-8/);
  });
});

describe("MCP tool contracts", () => {
  it("rejects unknown properties", () => {
    expect(uploadInputSchema.safeParse({ content: "<p>a</p>", format: "html", path: "/tmp/a.html" }).success).toBe(false);
    expect(getInputSchema.safeParse({ id: "not-a-uuid" }).success).toBe(false);
    expect(uploadInputSchema.safeParse({ content: "<p>a</p>", format: "html" }).success).toBe(true);
  });

  it("marks replace, revoke, password removal, and delete as destructive", () => {
    expect(DESTRUCTIVE_FACTROVE_TOOLS).toEqual([
      "factrove_replace_content",
      "factrove_revoke_share",
      "factrove_remove_share_password",
      "factrove_delete",
    ]);
    for (const name of FACTROVE_TOOL_NAMES) {
      expect(FACTROVE_TOOL_ANNOTATIONS[name as keyof typeof FACTROVE_TOOL_ANNOTATIONS].openWorldHint).toBe(false);
    }
    expect(FACTROVE_TOOL_ANNOTATIONS.factrove_get.readOnlyHint).toBe(true);
    expect(FACTROVE_TOOL_ANNOTATIONS.factrove_get_current_auth_context.readOnlyHint).toBe(true);
  });

  it("does not echo a secret from an unexpected error", () => {
    const mapped = mapToolError(new Error("rejected bearer ftrv_secret"));
    expect(mapped).toEqual({ code: "INTERNAL_ERROR", message: "An unexpected error occurred." });
    expect(JSON.stringify(mapped)).not.toContain("ftrv_");
    expect(mapToolError(new ApiErrorException(404, "ARTIFACT_NOT_FOUND", "Artifact was not found."))).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });
  });
});
