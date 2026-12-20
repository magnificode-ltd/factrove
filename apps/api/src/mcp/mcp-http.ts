import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Logger, type INestApplication } from "@nestjs/common";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { json } from "express";
import { ActorService, type HeaderSource } from "../auth/actor.service.js";
import { rememberApiKeyRoute, scrubLoggedError } from "../auth/api-key-request-log.js";
import { MAX_UPLOAD_BYTES } from "../rendering/html-policy.js";
import { API_CONFIG, type ApiConfig } from "../services/api-config.js";
import { ApiErrorException } from "../services/api-error.js";
import { ArtifactsService } from "../services/artifacts.service.js";
import { browserOrigins } from "../sharing/public-origin.js";
import { requestPath } from "../sharing/public-api-path.js";
import { FACTROVE_TOOL_NAMES } from "./mcp-annotations.js";
import { mcpOriginError } from "./mcp-origin.js";
import { createFactroveMcpServer } from "./mcp-server.js";
import { mcpTransportErrorCode } from "./mcp-transport-log.js";

// The content rides inside a JSON-RPC message. A 10 MiB upload of quotes or
// backslashes is about twice that once encoded, plus the envelope.
export const MCP_JSON_BODY_MAX_BYTES = MAX_UPLOAD_BYTES * 2 + 64 * 1024;

const mcpLogger = new Logger("Mcp");

type McpServices = {
  config: ApiConfig;
  actors: ActorService;
  artifacts: ArtifactsService;
};

type JsonRequest = IncomingMessage & {
  body?: unknown;
};

export function mountMcp(app: INestApplication): void {
  const services: McpServices = {
    config: app.get<ApiConfig>(API_CONFIG),
    actors: app.get(ActorService),
    artifacts: app.get(ArtifactsService),
  };
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (!isMcpPath(requestPath(request))) {
      next();
      return;
    }
    void handleMcp(request, response, services).catch((error: unknown) => {
      mcpLogger.error(scrubLoggedError(error));
      if (!response.headersSent) {
        writeApiError(response, 500, "INTERNAL_ERROR", "An unexpected error occurred.");
      }
    });
  });
}

export function isMcpPath(path: string): boolean {
  return path.toLowerCase() === "/mcp";
}

async function handleMcp(request: IncomingMessage, response: ServerResponse, services: McpServices): Promise<void> {
  if (!services.config.mcpEnabled) {
    writeApiError(response, 404, "INVALID_REQUEST", "Not found.");
    request.resume();
    return;
  }
  const originError = mcpOriginError(
    request.headers,
    browserOrigins(services.config.webOrigin, services.config.publicBaseUrl),
  );
  if (originError) {
    writeApiError(response, 403, "FORBIDDEN", originError);
    request.resume();
    return;
  }
  const headers = apiKeyHeaders(request.headers);
  if (!hasBearerAuthorization(headers)) {
    writeApiError(response, 401, "UNAUTHENTICATED", "Sign in to continue.");
    request.resume();
    return;
  }
  const source: HeaderSource = { headers, logRequest: request };
  try {
    await services.actors.requireCurrentOrganization(source);
  } catch (error) {
    if (error instanceof ApiErrorException) {
      writeApiError(response, error.status, error.code, error.message, error.retryAfterSeconds);
    } else {
      mcpLogger.error(scrubLoggedError(error));
      writeApiError(response, 500, "INTERNAL_ERROR", "An unexpected error occurred.");
    }
    request.resume();
    return;
  }
  const lengthError = contentLengthError(request.headers);
  if (lengthError === "invalid") {
    writeApiError(response, 400, "INVALID_REQUEST", "The request is invalid.");
    request.resume();
    return;
  }
  if (lengthError === "too-large") {
    writeApiError(response, 413, "FILE_TOO_LARGE", "The request is too large.");
    request.resume();
    return;
  }
  const method = (request.method ?? "GET").toUpperCase();
  if (method !== "POST") {
    writeMethodNotAllowed(response);
    request.resume();
    return;
  }
  if (!isJsonContentType(headerString(request.headers, "content-type"))) {
    writeJsonRpcError(response, 415, -32000, "Unsupported Media Type: Content-Type must be application/json");
    request.resume();
    return;
  }
  let parsed: unknown;
  try {
    parsed = await readJsonBody(request, response);
  } catch (error) {
    const status = clientStatus(error);
    if (status === 413) {
      writeApiError(response, 413, "FILE_TOO_LARGE", "The request is too large.");
      return;
    }
    writeApiError(response, 400, "INVALID_REQUEST", "The request is invalid.");
    return;
  }
  rememberApiKeyRoute(request, mcpRequestRoute(parsed));
  const count = mcpMessageCount(parsed);
  if (count > services.config.apiKeyRateLimitPerMinute) {
    writeApiError(response, 400, "INVALID_REQUEST", mcpBatchTooLargeMessage(services.config.apiKeyRateLimitPerMinute));
    return;
  }
  try {
    services.actors.chargeApiKeyRemainder(source, count - 1);
  } catch (error) {
    if (error instanceof ApiErrorException) {
      writeApiError(response, error.status, error.code, error.message, error.retryAfterSeconds);
      return;
    }
    throw error;
  }
  const server = createFactroveMcpServer({
    artifacts: services.artifacts,
    actors: services.actors,
    config: services.config,
    request: source,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  response.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    // The error text can include a header value or the body. Log a code.
    transport.onerror = (error) => {
      mcpLogger.error(mcpTransportErrorCode(error));
    };
    await transport.handleRequest(request, response, parsed);
  } catch (error) {
    mcpLogger.error(mcpTransportErrorCode(error));
    if (!response.headersSent) {
      writeJsonRpcError(response, 500, -32603, "Internal server error");
    }
  }
}

const MCP_LOGGED_MESSAGES = 32;

const KNOWN_MCP_METHODS = new Set([
  "initialize",
  "ping",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/message",
  "notifications/roots/list_changed",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "logging/setLevel",
  "completion/complete",
]);

const KNOWN_TOOL_NAMES = new Set<string>(FACTROVE_TOOL_NAMES);

export function mcpBatchTooLargeMessage(limit: number): string {
  return `A JSON-RPC batch cannot contain more than ${limit} messages.`;
}

export function mcpMessageCount(body: unknown): number {
  return Array.isArray(body) ? body.length : 1;
}

export function mcpRequestRoute(body: unknown): string {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return "POST /mcp";
    }
    const shown = body.slice(0, MCP_LOGGED_MESSAGES).map((message) => mcpSingleRoute(message));
    if (body.length > shown.length) {
      return `${shown.join(",")},+${body.length - shown.length}`;
    }
    return shown.join(",");
  }
  return mcpSingleRoute(body);
}

function mcpSingleRoute(body: unknown): string {
  if (!isRecord(body)) {
    return "other";
  }
  const method = typeof body.method === "string" ? body.method : "";
  if (method === "tools/call") {
    const params = isRecord(body.params) ? body.params : undefined;
    const name = params && typeof params.name === "string" ? params.name : "";
    return KNOWN_TOOL_NAMES.has(name) ? name : "other";
  }
  return KNOWN_MCP_METHODS.has(method) ? method : "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function apiKeyHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const copy: IncomingHttpHeaders = { ...headers };
  delete copy.cookie;
  delete copy.Cookie;
  return copy;
}

function hasBearerAuthorization(headers: IncomingHttpHeaders): boolean {
  const header = headerString(headers, "authorization");
  if (!header) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const token = match?.[1];
  return token !== undefined && token.length > 0 && token.length <= 512;
}

function contentLengthError(headers: IncomingHttpHeaders): "invalid" | "too-large" | null {
  const raw = headers["content-length"];
  if (Array.isArray(raw)) {
    return "invalid";
  }
  if (raw === undefined || !/^[0-9]+$/.test(raw)) {
    return null;
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) {
    return "invalid";
  }
  return length > MCP_JSON_BODY_MAX_BYTES ? "too-large" : null;
}

function isJsonContentType(value: string | undefined): boolean {
  const media = value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return media === "application/json";
}

function readJsonBody(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
  return new Promise((resolve, reject) => {
    json({ limit: MCP_JSON_BODY_MAX_BYTES })(request, response, (error?: unknown) => {
      if (error) {
        reject(error);
        return;
      }
      resolve((request as JsonRequest).body);
    });
  });
}

function headerString(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value[0];
  }
  return undefined;
}

function clientStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { status?: unknown; statusCode?: unknown };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  return typeof status === "number" ? status : undefined;
}

function writeApiError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): void {
  if (response.headersSent) {
    return;
  }
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  if (retryAfterSeconds !== undefined) {
    response.setHeader("Retry-After", String(retryAfterSeconds));
  }
  response.end(JSON.stringify({ error: { code, message } }));
}

function writeMethodNotAllowed(response: ServerResponse): void {
  if (response.headersSent) {
    return;
  }
  response.statusCode = 405;
  response.setHeader("Allow", "POST");
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  }));
}

function writeJsonRpcError(response: ServerResponse, status: number, code: number, message: string): void {
  if (response.headersSent) {
    return;
  }
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  }));
}
