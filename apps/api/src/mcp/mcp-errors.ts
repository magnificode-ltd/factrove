import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiErrorException } from "../services/api-error.js";
import { BlobStoreUnavailableError } from "../storage/index.js";
import { ContentSliceError } from "./mcp-content.js";

const UNEXPECTED = "An unexpected error occurred.";

export function toolFailure(error: unknown): CallToolResult {
  const mapped = mapToolError(error);
  return {
    isError: true,
    content: [{ type: "text", text: `${mapped.code}: ${mapped.message}` }],
    structuredContent: { code: mapped.code, message: mapped.message },
  };
}

export function mapToolError(error: unknown): { code: string; message: string } {
  if (error instanceof ContentSliceError) {
    return { code: "INVALID_REQUEST", message: safeMessage(error.message) };
  }
  if (error instanceof ApiErrorException) {
    return { code: error.code, message: safeMessage(error.message) };
  }
  if (error instanceof BlobStoreUnavailableError) {
    return { code: "STORAGE_UNAVAILABLE", message: "Object storage is unavailable." };
  }
  return { code: "INTERNAL_ERROR", message: UNEXPECTED };
}

function safeMessage(message: string): string {
  if (/ftrv_|bearer\s+\S+|authorization/i.test(message)) {
    return UNEXPECTED;
  }
  return message;
}
