const accesses = new WeakMap<object, ApiKeyAccess>();
const routes = new WeakMap<object, string>();

export type ApiKeyAccess = {
  keyId: string;
  keyStart: string;
  organizationId: string;
};

export function rememberApiKeyAccess(request: object, access: ApiKeyAccess): void {
  if (!accesses.has(request)) {
    accesses.set(request, access);
  }
}

export function rememberApiKeyRoute(request: object, route: string): void {
  routes.set(request, route);
}

export function readApiKeyAccess(request: object): ApiKeyAccess | undefined {
  return accesses.get(request);
}

export function apiKeyRequestRoute(request: object, fallback: string): string {
  return routes.get(request) ?? fallback;
}

// The stored prefix is 12 characters. A longer value is not logged.
export function storedKeyStart(start: string | null | undefined): string {
  if (!start || start.length > 16 || /\s/.test(start)) {
    return "";
  }
  return start;
}

export function apiKeyRequestLogLine(input: {
  keyId: string;
  keyStart: string;
  organizationId: string;
  route: string;
  statusCode: number;
  durationMs: number;
}): string {
  return JSON.stringify({
    event: "api_key_request",
    keyId: input.keyId,
    keyStart: input.keyStart,
    organizationId: input.organizationId,
    route: scrubRoute(input.route, input.keyStart),
    statusCode: input.statusCode,
    durationMs: input.durationMs,
  });
}

export function scrubLoggedError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.length === 0 || /ftrv_|bearer\s+\S+|authorization/i.test(message)) {
    return "Request failed.";
  }
  const cleaned = message.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > 200) {
    return "Request failed.";
  }
  return cleaned;
}

function scrubRoute(route: string, keyStart: string): string {
  return route.replace(/ftrv_[A-Za-z0-9_-]*/g, (match) => {
    if (keyStart.length > 0 && match === keyStart) {
      return match;
    }
    return "[redacted]";
  });
}
