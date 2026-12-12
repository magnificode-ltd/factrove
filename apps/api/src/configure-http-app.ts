import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Logger, type INestApplication } from "@nestjs/common";
import { toNodeHandler } from "better-auth/node";
import { AuthService } from "./auth/auth.service.js";
import { assignClientIp } from "./auth/client-ip.js";
import { rejectCookieAuthenticatedWrite } from "./auth/cookie-origin.js";
import { apiKeyRequestLogLine, apiKeyRequestRoute, readApiKeyAccess } from "./auth/api-key-request-log.js";
import { ApiExceptionFilter } from "./controllers/api-exception.filter.js";
import { isMcpPath, mountMcp } from "./mcp/mcp-http.js";
import { API_CONFIG, type ApiConfig } from "./services/api-config.js";
import { assignClientIpForPublicPath, isPublicApiPath, isPublicUnlockPath, requestPath } from "./sharing/public-api-path.js";
import { browserOrigins } from "./sharing/public-origin.js";

type HeaderResponse = {
  setHeader(name: string, value: string): void;
};

const apiKeyRequestLogger = new Logger("ApiKeyRequest");
const CREDENTIALED_METHODS = "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS";
const PUBLIC_METHODS = "GET,HEAD,OPTIONS";
// Only the password unlock route under /api/v1/public accepts a write, still without credentials.
const PUBLIC_UNLOCK_METHODS = "POST,OPTIONS";
const CREDENTIALED_HEADERS = "Content-Type,Accept,Authorization";
// Streamable HTTP sends MCP-Protocol-Version after initialize. Only /mcp needs it.
const MCP_CREDENTIALED_HEADERS = `${CREDENTIALED_HEADERS},MCP-Protocol-Version`;
const PUBLIC_HEADERS = "Content-Type,Accept,X-Factrove-Share-Grant";
const PUBLIC_EXPOSED_HEADERS = "Retry-After";

export function configureHttpApp(app: INestApplication): void {
  const config = app.get<ApiConfig>(API_CONFIG);
  const auth = app.get(AuthService);
  app.setGlobalPrefix("api/v1");
  // Replace any caller-supplied client IP before routing. Path classification
  // uses the URL pathname, and this assignment does not depend on it, so an
  // absolute-form target cannot keep a spoofed x-factrove-client-ip.
  app.use((request: IncomingMessage, _response: ServerResponse, next: () => void) => {
    assignClientIp(request, config.trustedProxies);
    next();
  });
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const started = performance.now();
    response.on("finish", () => {
      const access = readApiKeyAccess(request);
      if (!access) {
        return;
      }
      const method = (request.method ?? "GET").toUpperCase();
      apiKeyRequestLogger.log(apiKeyRequestLogLine({
        ...access,
        route: apiKeyRequestRoute(request, `${method} ${requestPath(request)}`),
        statusCode: response.statusCode,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
      }));
    });
    next();
  });
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (applyCors(request, response, browserOrigins(config.webOrigin, config.publicBaseUrl))) {
      return;
    }
    next();
  });
  // Session writes are accepted from the owner app and from PUBLIC_BASE_URL.
  // API-key calls send Authorization and skip this check. This runs before the body parser.
  // Public unlock is anonymous JSON and ignores a leftover session cookie, so a visitor
  // with a cookie from another origin is not blocked. Owner writes still need a matching origin.
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (isPublicUnlockPath(requestPath(request))) {
      next();
      return;
    }
    if (rejectCookieAuthenticatedWrite(request, response, browserOrigins(config.webOrigin, config.publicBaseUrl))) {
      return;
    }
    next();
  });
  // Replace any caller-supplied client IP, then mount Better Auth once.
  // The handler is resolved per request because Better Auth is created in onModuleInit.
  app.use("/api/auth", (request: IncomingMessage, _response: ServerResponse, next: () => void) => {
    assignClientIp(request, config.trustedProxies);
    next();
  });
  // Public views use the same client-IP header. Drop any caller-supplied value first.
  // The check is case-insensitive so a mixed-case path cannot keep a spoofed address.
  app.use((request: IncomingMessage, _response: ServerResponse, next: () => void) => {
    assignClientIpForPublicPath(request, config.trustedProxies);
    next();
  });
  // Mounted by path, like /api/auth, so an absolute-form request target still
  // matches. Strip a caller-supplied client IP and set it from the socket.
  app.use("/api/v1/onboarding", (request: IncomingMessage, _response: ServerResponse, next: () => void) => {
    assignClientIp(request, config.trustedProxies);
    next();
  });
  app.use("/api/auth", (request: IncomingMessage, response: ServerResponse) => {
    void toNodeHandler(auth.handler())(request, response);
  });
  app.useGlobalFilters(new ApiExceptionFilter());
  app.use((_request: unknown, response: HeaderResponse, next: () => void) => {
    response.setHeader("Cache-Control", "no-store");
    next();
  });
  // After CORS and the cookie-origin check. The handler ends /mcp itself.
  mountMcp(app);
}

function applyCors(request: IncomingMessage, response: ServerResponse, origins: readonly string[]): boolean {
  const publicApi = isPublicApiPath(requestPath(request));
  if (publicApi) {
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Robots-Tag", "noindex");
  }
  const origin = headerValue(request.headers, "origin");
  const allowed = origin !== undefined && origin !== "null" && origins.includes(origin);
  if (allowed && origin) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    if (!publicApi) {
      response.setHeader("Access-Control-Allow-Credentials", "true");
    } else {
      response.setHeader("Access-Control-Expose-Headers", PUBLIC_EXPOSED_HEADERS);
    }
  }
  if ((request.method ?? "GET").toUpperCase() !== "OPTIONS") {
    return false;
  }
  if (allowed) {
    response.setHeader("Access-Control-Allow-Methods", allowedMethods(publicApi, requestPath(request)));
    response.setHeader("Access-Control-Allow-Headers", allowedHeaders(publicApi, requestPath(request)));
  }
  response.statusCode = 204;
  response.end();
  return true;
}

function allowedHeaders(publicApi: boolean, path: string): string {
  if (publicApi) {
    return PUBLIC_HEADERS;
  }
  return isMcpPath(path) ? MCP_CREDENTIALED_HEADERS : CREDENTIALED_HEADERS;
}

function allowedMethods(publicApi: boolean, path: string): string {
  if (!publicApi) {
    return CREDENTIALED_METHODS;
  }
  return isPublicUnlockPath(path) ? PUBLIC_UNLOCK_METHODS : PUBLIC_METHODS;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value[0];
  }
  return undefined;
}
