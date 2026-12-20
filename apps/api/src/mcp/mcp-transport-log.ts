const TRANSPORT_ERROR_CODES: ReadonlyArray<readonly [string, string]> = [
  ["Bad Request: Unsupported protocol version", "mcp_unsupported_protocol_version"],
  ["Invalid Host header", "mcp_invalid_host"],
  ["Invalid Origin header", "mcp_invalid_origin"],
  ["Not Acceptable", "mcp_not_acceptable"],
  ["Unsupported Media Type", "mcp_unsupported_media_type"],
  ["Method not allowed", "mcp_method_not_allowed"],
  ["Parse error", "mcp_parse_error"],
];

// The transport error text can include a header value or the body. Log a code.
export function mcpTransportErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  for (const [prefix, code] of TRANSPORT_ERROR_CODES) {
    if (message.startsWith(prefix)) {
      return code;
    }
  }
  return "mcp_transport_error";
}
