import type { IncomingHttpHeaders } from "node:http";

// A missing Origin is a non-browser client. A present Origin must be one of the
// instance's own web origins. `null` is the opaque origin and is not allowed.
export function mcpOriginError(headers: IncomingHttpHeaders, allowedOrigins: readonly string[]): string | null {
  const presented = headers.origin ?? headers.Origin;
  if (presented === undefined) {
    return null;
  }
  if (Array.isArray(presented)) {
    return "This request origin is not allowed.";
  }
  if (typeof presented !== "string") {
    return "This request origin is not allowed.";
  }
  const origin = presented.trim();
  if (origin.length === 0 || origin === "null" || !allowedOrigins.includes(origin)) {
    return "This request origin is not allowed.";
  }
  return null;
}
