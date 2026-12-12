export type MountedAuthRoute = {
  method: string;
  path: string;
};

type AuthWithRoutes = {
  api: object;
};

export function listMountedAuthRoutes(auth: AuthWithRoutes): MountedAuthRoute[] {
  const routes: MountedAuthRoute[] = [];
  const api = auth.api as Record<string, { path?: unknown; options?: { method?: unknown } }>;
  for (const endpoint of Object.values(api)) {
    if (typeof endpoint?.path !== "string" || endpoint.path.length === 0) {
      continue;
    }
    const method = endpoint.options?.method;
    const methods = Array.isArray(method) ? method : [method];
    for (const value of methods) {
      if (typeof value !== "string" || value.length === 0 || value === "*") {
        continue;
      }
      routes.push({ method: value.toUpperCase(), path: endpoint.path });
    }
  }
  routes.sort((left, right) => left.path.localeCompare(right.path) || left.method.localeCompare(right.method));
  return routes;
}

export function isClosedMountedRoute(route: MountedAuthRoute): boolean {
  return route.path.includes("/organization/")
    || route.path.endsWith("/api-key/get")
    || route.path.endsWith("/api-key/update");
}

export function mountedRouteRequest(
  route: MountedAuthRoute,
  cookie: string,
  options?: {
    baseUrl?: string;
    query?: Record<string, string>;
    body?: unknown;
  },
): Request {
  const headers = new Headers({
    origin: "http://localhost:3000",
    cookie,
  });
  const url = new URL(`/api/auth${route.path}`, options?.baseUrl ?? "http://localhost:3001");
  for (const [key, value] of Object.entries(options?.query ?? {})) {
    url.searchParams.set(key, value);
  }
  if (route.method === "GET" || route.method === "HEAD") {
    return new Request(url, {
      method: route.method,
      headers,
    });
  }
  headers.set("content-type", "application/json");
  return new Request(url, {
    method: route.method,
    headers,
    body: JSON.stringify(options?.body ?? {}),
  });
}
