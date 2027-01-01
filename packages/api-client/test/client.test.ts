import { describe, expect, it, vi } from "vitest";
import { createFactroveClient, FactroveApiError } from "../src/index.js";
import type { BillingChangeRequest } from "@factrove/contracts";

const artifact = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  creatorUserId: "local-user",
  organizationId: "local-org",
  accessType: "private",
  type: "general",
  filename: "hello.html",
  name: null,
  mimeType: "text/html",
  sizeBytes: 13,
  createdAt: "2026-10-11T10:00:00.000Z",
  updatedAt: "2026-10-11T10:00:00.000Z",
  uploadedAt: "2026-10-11T10:00:00.000Z",
  viewerUrl: "http://localhost:3000/artifacts/123e4567-e89b-42d3-a456-426614174000",
  contentUrl: "http://localhost:3001/api/v1/artifacts/123e4567-e89b-42d3-a456-426614174000/content",
  shared: false,
  passwordProtected: false
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Factrove API client", () => {
  it("posts an organization name for the signed-in user", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchStub = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return jsonResponse({ organization: { id: "org-1", name: "Ada Lab" } }, 201);
    });
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      cookie: "session=1",
      fetch: fetchStub as typeof fetch
    });
    await expect(client.createOrganization("Ada Lab")).resolves.toEqual({
      organization: { id: "org-1", name: "Ada Lab" }
    });
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe(JSON.stringify({ name: "Ada Lab" }));
    expect(new Headers(capturedInit?.headers).get("cookie")).toBe("session=1");
  });

  it("posts the documented multipart fields and leaves boundary headers to fetch", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({ artifact });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001/", fetch: fetchStub as typeof fetch });

    await client.uploadArtifact({ file: new Blob(["<h1>Hello</h1>"]), filename: "hello.html", accessType: "org_shared" });

    expect(capturedUrl).toBe("http://localhost:3001/api/v1/artifacts");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.headers).toBeUndefined();
    const form = capturedInit?.body as FormData;
    expect(form.get("accessType")).toBe("org_shared");
    expect(form.get("file")).toBeInstanceOf(File);
    const uploadedFile = form.get("file") as File;
    expect(uploadedFile.name).toBe("hello.html");
    expect(await uploadedFile.text()).toBe("<h1>Hello</h1>");
  });

  it("puts replacement HTML on the artifact content route", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({ artifact });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });

    await client.replaceArtifactContent(artifact.id, { file: new Blob(["<p>next</p>"]), filename: "next.html" });

    expect(capturedUrl).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}/content`);
    expect(capturedInit?.method).toBe("PUT");
    const form = capturedInit?.body as FormData;
    expect(form.get("accessType")).toBeNull();
    const uploadedFile = form.get("file") as File;
    expect(uploadedFile.name).toBe("next.html");
    expect(await uploadedFile.text()).toBe("<p>next</p>");
  });

  it("patches accessType org_shared on the artifact route", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const shared = { ...artifact, accessType: "org_shared", organizationId: "local-org" };
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({ artifact: shared });
    });
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      apiKey: "ftrv_test",
      fetch: fetchStub as typeof fetch
    });

    await expect(client.shareArtifactWithOrganization(artifact.id, "local-org")).resolves.toEqual({ artifact: shared });

    expect(capturedUrl).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}`);
    expect(capturedInit?.method).toBe("PATCH");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBe("Bearer ftrv_test");
    expect(capturedInit?.body).toBe(JSON.stringify({ accessType: "org_shared", organizationId: "local-org" }));
  });

  it("makes an artifact private with a PATCH that names no organization", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      apiKey: "ftrv_test",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse({ artifact });
      }) as typeof fetch
    });

    await expect(client.makeArtifactPrivate(artifact.id)).resolves.toEqual({ artifact });

    expect(calls[0]?.url).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}`);
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ accessType: "private" }));
  });

  it("patches a library name and deletes an artifact with an empty success response", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const renamed = { ...artifact, name: "Launch notes" };
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ artifact: renamed });
    });
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      apiKey: "ftrv_test",
      fetch: fetchStub as typeof fetch
    });

    await expect(client.renameArtifact(artifact.id, "Launch notes")).resolves.toEqual({ artifact: renamed });
    await expect(client.deleteArtifact(artifact.id)).resolves.toBeUndefined();

    expect(calls[0]?.url).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}/name`);
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer ftrv_test");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ name: "Launch notes" }));
    expect(calls[1]?.url).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}`);
    expect(calls[1]?.init?.method).toBe("DELETE");

    await expect(client.updateArtifactType(artifact.id, "tech_spec")).resolves.toEqual({ artifact: renamed });
    expect(calls[2]?.url).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}/type`);
    expect(calls[2]?.init?.method).toBe("PATCH");
    expect(calls[2]?.init?.body).toBe(JSON.stringify({ type: "tech_spec" }));
  });

  it("reads a delete error envelope", async () => {
    const fetchStub = vi.fn(async () =>
      jsonResponse({ error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." } }, 404)
    );
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });
    await expect(client.deleteArtifact(artifact.id)).rejects.toMatchObject({
      status: 404,
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found."
    });
  });

  it("appends /api/v1 once when the origin already includes the prefix", async () => {
    const fetchStub = vi.fn(async () => jsonResponse({ items: [artifact] }));
    const client = createFactroveClient({ baseUrl: "http://localhost:3001/api/v1/", fetch: fetchStub as typeof fetch });
    await client.listArtifacts({ view: "org" });
    await client.listArtifacts({ view: "org", type: "tech_spec" });
    expect(fetchStub).toHaveBeenNthCalledWith(
      1,
      "http://localhost:3001/api/v1/artifacts?view=org",
      { method: "GET" }
    );
    expect(fetchStub).toHaveBeenNthCalledWith(
      2,
      "http://localhost:3001/api/v1/artifacts?view=org&type=tech_spec",
      { method: "GET" }
    );
  });

  it("parses context and artifact response envelopes", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/context")
        ? jsonResponse({ user: { id: "local-user", name: "Local User" }, organization: null })
        : jsonResponse({ artifact })
    );
    const client = createFactroveClient({ baseUrl: "https://api.example.test", fetch: fetchStub as typeof fetch });
    expect(await client.getContext()).toEqual({ user: { id: "local-user", name: "Local User" }, organization: null });
    expect((await client.getArtifact(artifact.id)).artifact.id).toBe(artifact.id);
  });

  it("reads access for the current organization", async () => {
    let capturedUrl = "";
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return jsonResponse({
        status: "active",
        limits: {},
        banner: null,
        billing: { enabled: false }
      });
    });
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      apiKey: "test-key",
      fetch: fetchStub as typeof fetch
    });
    await expect(client.getEntitlements()).resolves.toEqual({
      status: "active",
      limits: {},
      banner: null,
      billing: { enabled: false }
    });
    expect(capturedUrl).toBe("http://localhost:3001/api/v1/entitlements");
    expect(fetchStub.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      headers: expect.any(Headers)
    });
    const init = fetchStub.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-key");
  });

  it("maps documented API error envelopes", async () => {
    const fetchStub = vi.fn(async () => jsonResponse({ error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact not found" } }, 404));
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });
    await expect(client.getArtifact("missing")).rejects.toMatchObject({
      name: "FactroveApiError", status: 404, code: "ARTIFACT_NOT_FOUND", message: "Artifact not found"
    });
  });

  it("reads Retry-After on throttled unlock errors", async () => {
    const fetchStub = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many password attempts. Try again later." } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "17" }
      })
    );
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });
    await expect(client.unlockPublicArtifact(artifact.id, "a".repeat(43), "open sesame 42")).rejects.toMatchObject({
      name: "FactroveApiError",
      status: 429,
      code: "RATE_LIMITED",
      retryAfterSeconds: 17
    });
  });

  it("reports malformed error and success payloads as invalid responses", async () => {
    const errorClient = createFactroveClient({
      baseUrl: "http://localhost:3001",
      fetch: vi.fn(async () => new Response("not json", { status: 502 })) as typeof fetch
    });
    await expect(errorClient.listArtifacts()).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 502 });

    const successClient = createFactroveClient({
      baseUrl: "http://localhost:3001",
      fetch: vi.fn(async () => jsonResponse({ items: "not an array" })) as typeof fetch
    });
    await expect(successClient.listArtifacts()).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 200 });
  });

  it("reads stored HTML by default and Markdown when format is requested", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      const markdown = String(input).includes("format=markdown");
      return new Response(markdown ? "# Hello\n" : "<h1>Hello</h1>", {
        status: 200,
        headers: { "content-type": markdown ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8" }
      });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });

    await expect(client.getArtifactContent(artifact.id)).resolves.toEqual({
      format: "html",
      mediaType: "text/html",
      content: "<h1>Hello</h1>"
    });
    await expect(client.getArtifactContent(artifact.id, { format: "html" })).resolves.toEqual({
      format: "html",
      mediaType: "text/html",
      content: "<h1>Hello</h1>"
    });
    await expect(client.getArtifactContent(artifact.id, { format: "markdown" })).resolves.toEqual({
      format: "markdown",
      mediaType: "text/markdown",
      content: "# Hello\n"
    });

    expect(calls.map((call) => call.url)).toEqual([
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content`,
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content?format=html`,
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content?format=markdown`
    ]);
    expect(calls.every((call) => call.init?.method === "GET")).toBe(true);
  });

  it("encodes the artifact id and maps content errors", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("missing")) {
        return jsonResponse({ error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." } }, 404);
      }
      return new Response("plain", { status: 200, headers: { "content-type": "text/plain" } });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001/api/v1", fetch: fetchStub as typeof fetch });

    await expect(client.getArtifactContent("missing id", { format: "markdown" })).rejects.toMatchObject({
      name: "FactroveApiError",
      status: 404,
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found."
    });
    expect(fetchStub).toHaveBeenCalledWith(
      "http://localhost:3001/api/v1/artifacts/missing%20id/content?format=markdown",
      { method: "GET" }
    );

    await expect(client.getArtifactContent(artifact.id)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      status: 200,
      message: "The API returned an unexpected content type"
    });
  });

  it("requests rendered HTML for a markdown artifact and leaves HTML artifacts as HTML", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/content?format=html")) {
        return new Response("<p>Rendered</p>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" }
        });
      }
      if (url.endsWith("/content")) {
        return new Response("# Notes\n", {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" }
        });
      }
      return new Response("unexpected", { status: 500, headers: { "content-type": "text/plain" } });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });

    await expect(client.getArtifactContent(artifact.id)).resolves.toEqual({
      format: "markdown",
      mediaType: "text/markdown",
      content: "# Notes\n"
    });
    await expect(client.getArtifactContent(artifact.id, { format: "html" })).resolves.toEqual({
      format: "html",
      mediaType: "text/html",
      content: "<p>Rendered</p>"
    });
    expect(fetchStub).toHaveBeenNthCalledWith(
      2,
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content?format=html`,
      { method: "GET" }
    );

    const htmlStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url.endsWith("/content") || url.endsWith("/content?format=html")).toBe(true);
      return new Response("<h1>Hello</h1>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      });
    });
    const htmlClient = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: htmlStub as typeof fetch });
    await expect(htmlClient.getArtifactContent(artifact.id)).resolves.toMatchObject({
      format: "html",
      mediaType: "text/html",
      content: "<h1>Hello</h1>"
    });
    await expect(htmlClient.getArtifactContent(artifact.id, { format: "html" })).resolves.toMatchObject({
      format: "html",
      mediaType: "text/html",
      content: "<h1>Hello</h1>"
    });
    expect(htmlStub).toHaveBeenNthCalledWith(
      1,
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content`,
      { method: "GET" }
    );
    expect(htmlStub).toHaveBeenNthCalledWith(
      2,
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content?format=html`,
      { method: "GET" }
    );
  });

  it("accepts stored markdown when format is omitted", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`http://localhost:3001/api/v1/artifacts/${artifact.id}/content`);
      return new Response("# Notes\n", {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" }
      });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });
    await expect(client.getArtifactContent(artifact.id)).resolves.toEqual({
      format: "markdown",
      mediaType: "text/markdown",
      content: "# Notes\n"
    });
  });

  it("keeps a leading byte order mark in HTML content", async () => {
    const content = "\uFEFF<h1>Hello</h1>";
    const fetchStub = vi.fn(async () => new Response(content, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" }
    }));
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });
    await expect(client.getArtifactContent(artifact.id)).resolves.toEqual({
      format: "html",
      mediaType: "text/html",
      content
    });
  });

  it("creates, reads, and revokes a share without sending the token to a different path", async () => {
    const token = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const share = {
      share: {
        shared: true,
        shareUrl: `https://library.example.com/share/${artifact.id}/${token}`,
        passwordProtected: false
      }
    };
    const calls: Array<{ url: string; method: string | undefined }> = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      if (init?.method === "DELETE") {
        return jsonResponse({ share: { shared: false, shareUrl: null, passwordProtected: false } });
      }
      if (String(input).includes("/public/")) {
        return jsonResponse({
          artifact: {
            id: artifact.id,
            filename: `${artifact.id}.html`,
            name: null,
            mimeType: "text/html",
            sizeBytes: 13,
            uploadedAt: artifact.uploadedAt,
            contentUrl: `http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}/content`,
            passwordProtected: false
          }
        });
      }
      return jsonResponse(share);
    });
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      apiKey: "ftrv_test_key",
      fetch: fetchStub as typeof fetch
    });
    await expect(client.createArtifactShare(artifact.id)).resolves.toEqual(share);
    await expect(client.getArtifactShare(artifact.id)).resolves.toEqual(share);
    await expect(client.revokeArtifactShare(artifact.id)).resolves.toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });
    const opened = await client.getPublicArtifact(artifact.id, token);
    expect(opened.artifact.id).toBe(artifact.id);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST http://localhost:3001/api/v1/artifacts/${artifact.id}/share`,
      `GET http://localhost:3001/api/v1/artifacts/${artifact.id}/share`,
      `DELETE http://localhost:3001/api/v1/artifacts/${artifact.id}/share`,
      `GET http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}`
    ]);
    const authorization = (fetchStub.mock.calls[0]?.[1] as RequestInit | undefined)?.headers;
    expect(new Headers(authorization).get("authorization")).toBe("Bearer ftrv_test_key");
  });

  it("sends share passwords and unlock grants in the body and a header, never in the URL", async () => {
    const token = "c".repeat(43);
    const password = "correct horse battery";
    const grant = "g1.abc.signature";
    const calls: Array<{ url: string; method: string | undefined; headers: Headers; body: unknown }> = [];
    const protectedShare = {
      share: { shared: true, shareUrl: `https://library.example.com/share/${artifact.id}/${token}`, passwordProtected: true }
    };
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method, headers: new Headers(init?.headers), body: init?.body });
      const url = String(input);
      if (url.endsWith("/unlock")) {
        return jsonResponse({ grant: { token: grant, expiresAt: "2026-10-21T10:15:00.000Z" } });
      }
      if (url.includes("/public/")) {
        return jsonResponse({
          artifact: {
            id: artifact.id,
            filename: `${artifact.id}.html`,
            name: null,
            mimeType: "text/html",
            sizeBytes: 13,
            uploadedAt: artifact.uploadedAt,
            contentUrl: `http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}/content?ticket=t1.x`,
            passwordProtected: true
          }
        });
      }
      if (url.endsWith("/share/password")) {
        return jsonResponse({ share: { ...protectedShare.share, passwordProtected: false } });
      }
      return jsonResponse(protectedShare);
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", fetch: fetchStub as typeof fetch });

    await expect(client.createArtifactShare(artifact.id, { password })).resolves.toEqual(protectedShare);
    await client.removeArtifactSharePassword(artifact.id);
    await expect(client.unlockPublicArtifact(artifact.id, token, password)).resolves.toEqual({
      grant: { token: grant, expiresAt: "2026-10-21T10:15:00.000Z" }
    });
    await client.getPublicArtifact(artifact.id, token, { grant });
    await client.getPublicArtifact(artifact.id, token);

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST http://localhost:3001/api/v1/artifacts/${artifact.id}/share`,
      `DELETE http://localhost:3001/api/v1/artifacts/${artifact.id}/share/password`,
      `POST http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}/unlock`,
      `GET http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}`,
      `GET http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}`
    ]);
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ password });
    expect(JSON.parse(String(calls[2]?.body))).toEqual({ password });
    expect(calls[3]?.headers.get("x-factrove-share-grant")).toBe(grant);
    expect(calls[4]?.headers.has("x-factrove-share-grant")).toBe(false);
    for (const call of calls) {
      expect(call.url).not.toContain(password);
      expect(call.url).not.toContain(grant);
    }
  });

  it("sends the artifact choice when an owner removes a member", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), init };
      return jsonResponse({
        removed: true,
        artifacts: { action: "delete", count: 2, failedToDelete: 0, supportEmail: "library@example.com" }
      });
    });
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      cookie: "session=1",
      fetch: fetchStub as typeof fetch
    });
    await expect(client.removeOrganizationMember("member-bea", { artifacts: "delete", version: "a".repeat(64) })).resolves.toEqual({
      removed: true,
      artifacts: { action: "delete", count: 2, failedToDelete: 0, supportEmail: "library@example.com" }
    });
    expect(captured?.url).toBe("http://localhost:3001/api/v1/organization/members/member-bea");
    expect(captured?.init?.method).toBe("DELETE");
    expect(JSON.parse(String(captured?.init?.body))).toEqual({ artifacts: "delete", version: "a".repeat(64) });
  });

  it("reads, previews, and changes organization settings", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      cookie: "session=1",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url.includes("/preview")) {
          return jsonResponse({ apiKeyMaxExpiresIn: 2592000, count: 0, expiresAt: "2027-01-31T00:00:00.000Z", apiKeys: [] });
        }
        if (init?.method === "PATCH") {
          return jsonResponse({ settings: { apiKeyMaxExpiresIn: null }, shortenedApiKeys: 0 });
        }
        return jsonResponse({ apiKeyMaxExpiresIn: 7776000 });
      }) as typeof fetch
    });
    await expect(client.getOrganizationSettings()).resolves.toEqual({ apiKeyMaxExpiresIn: 7776000 });
    await expect(client.previewOrganizationSettings({ apiKeyMaxExpiresIn: 2592000 })).resolves.toMatchObject({ count: 0 });
    await expect(client.updateOrganizationSettings({ apiKeyMaxExpiresIn: null })).resolves.toMatchObject({ shortenedApiKeys: 0 });
    expect(calls).toEqual([
      { url: "http://localhost:3001/api/v1/organization/settings", method: "GET", body: undefined },
      { url: "http://localhost:3001/api/v1/organization/settings/preview?apiKeyMaxExpiresIn=2592000", method: "GET", body: undefined },
      { url: "http://localhost:3001/api/v1/organization/settings", method: "PATCH", body: { apiKeyMaxExpiresIn: null } }
    ]);
  });

  it("cancels the open checkout with an empty success response", async () => {
    let captured: { url: string; method?: string } | undefined;
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = { url: String(input), method: init?.method };
        return new Response(null, { status: 204 });
      }) as typeof fetch
    });

    await expect(client.cancelCheckoutSession()).resolves.toBeUndefined();

    expect(captured).toEqual({ url: "http://localhost:3001/api/v1/billing/checkout-sessions", method: "DELETE" });
  });

  it("cancels one checkout transaction through the transaction query parameter", async () => {
    let captured: { url: string; method?: string } | undefined;
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = { url: String(input), method: init?.method };
        return new Response(null, { status: 204 });
      }) as typeof fetch
    });

    await expect(client.cancelCheckoutSession(transactionId)).resolves.toBeUndefined();

    expect(captured).toEqual({
      url: `http://localhost:3001/api/v1/billing/checkout-sessions?transactionId=${transactionId}`,
      method: "DELETE"
    });
  });

  it("reads the billing subscription and offered plans", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (new URL(String(input)).pathname.endsWith("/billing/plans")) {
        return jsonResponse({
          plans: [
            {
              key: "team_v2",
              interval: "month",
              description: "Fixture tagline alpha",
              features: ["Fixture capability one", "Fixture capability two"],
              includedSeats: 5,
              allowsExtraSeats: true,
              price: { amount: 2000, currency: "USD" },
              extraSeatPrice: { amount: 500, currency: "USD" }
            }
          ]
        });
      }
      return jsonResponse({
        subscription: null,
        canManage: true,
        openCheckout: true,
        openCheckoutTransactionId: transactionId
      });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    await expect(client.getBillingSubscription()).resolves.toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId
    });
    await expect(client.listOfferedPlans()).resolves.toEqual({
      plans: [
        {
          key: "team_v2",
          interval: "month",
          description: "Fixture tagline alpha",
          features: ["Fixture capability one", "Fixture capability two"],
          includedSeats: 5,
          allowsExtraSeats: true,
          price: { amount: 2000, currency: "USD" },
          extraSeatPrice: { amount: 500, currency: "USD" }
        }
      ]
    });

    expect(calls.map((call) => `${call.init?.method} ${call.url}`)).toEqual([
      "GET http://localhost:3001/api/v1/billing/subscription?extensions=v2",
      "GET http://localhost:3001/api/v1/billing/plans?display=1"
    ]);
  });

  it("accepts offered plans without display fields", async () => {
    let capturedUrl = "";
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return jsonResponse({
        plans: [
          {
            key: "team_v2",
            interval: "month",
            includedSeats: 5,
            allowsExtraSeats: true,
            price: { amount: 2000, currency: "USD" },
            extraSeatPrice: null
          }
        ]
      });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    await expect(client.listOfferedPlans()).resolves.toEqual({
      plans: [
        {
          key: "team_v2",
          interval: "month",
          includedSeats: 5,
          allowsExtraSeats: true,
          price: { amount: 2000, currency: "USD" },
          extraSeatPrice: null
        }
      ]
    });
    expect(capturedUrl).toBe("http://localhost:3001/api/v1/billing/plans?display=1");
  });

  it("rejects invalid offered plan display fields", async () => {
    const plan = {
      key: "team_v2",
      interval: "month",
      includedSeats: 5,
      allowsExtraSeats: true,
      price: { amount: 2000, currency: "USD" },
      extraSeatPrice: null
    };
    const invalidPlans = [
      { ...plan, description: "a".repeat(121) },
      { ...plan, description: "Line one\nLine two" },
      { ...plan, description: 42 },
      { ...plan, features: Array.from({ length: 21 }, () => "Feature") },
      { ...plan, features: ["a".repeat(121)] },
      { ...plan, features: ["Feature\u0007text"] },
      { ...plan, features: "Feature" },
      { ...plan, features: [42] }
    ];

    for (const invalidPlan of invalidPlans) {
      const fetchStub = vi.fn(async () => jsonResponse({ plans: [invalidPlan] }));
      const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });
      await expect(client.listOfferedPlans()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it("reads the checkout configuration", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), init };
      return jsonResponse({ environment: "sandbox", clientToken: "pk_test_1" });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    await expect(client.getCheckoutConfig()).resolves.toEqual({ environment: "sandbox", clientToken: "pk_test_1" });
    expect(captured?.url).toBe("http://localhost:3001/api/v1/billing/checkout-config");
    expect(captured?.init?.method).toBe("GET");
  });

  it("classifies and registers payment recovery through the pay transaction route", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), init };
      return jsonResponse({ kind: "recovery", confirmed: true });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    await expect(client.getPayTransaction(transactionId)).resolves.toEqual({ kind: "recovery", confirmed: true });
    expect(captured?.url).toBe(`http://localhost:3001/api/v1/billing/pay-transactions/${transactionId}?extensions=v2`);
    expect(captured?.init?.method).toBe("POST");
  });

  it("checks checkout returns through the dedicated confirmation route", async () => {
    let captured = "";
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      captured = String(input);
      return jsonResponse({ kind: "purchase", confirmed: true, settled: true });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });
    await expect(client.getCheckoutConfirmation("txn_0123456789abcdefghjkmnpqrs")).resolves.toEqual({ kind: "purchase", confirmed: true, settled: true });
    expect(captured).toBe("http://localhost:3001/api/v1/billing/checkout-confirmations/txn_0123456789abcdefghjkmnpqrs");
  });

  it("sends the plan change body for checkout, preview, and change", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      const url = String(input);
      if (url.includes("/billing/plan-change-previews?extensions=v3")) {
        return jsonResponse({ amountDueNow: 1200, nextRecurringTotal: 2178, creditToBalance: 0, currency: "USD", nextBilledAt: "2027-01-16T00:00:00.000Z" });
      }
      if (url.includes("/billing/subscription")) {
        return jsonResponse({ status: "pending" }, 202);
      }
      return jsonResponse({ url: "https://checkout.example.com/session/1" }, 201);
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });
    const body = { plan: "team_v2", interval: "month", extraSeats: 3 } satisfies BillingChangeRequest;

    await expect(client.createCheckoutSession(body)).resolves.toEqual({ url: "https://checkout.example.com/session/1" });
    await expect(client.previewPlanChange(body)).resolves.toEqual({
      amountDueNow: 1200,
      nextRecurringTotal: 2178,
      creditToBalance: 0,
      currency: "USD",
      nextBilledAt: "2027-01-16T00:00:00.000Z"
    });
    await expect(client.changeSubscription(body)).resolves.toEqual({ status: "pending" });

    expect(calls.map((call) => `${call.init?.method} ${call.url}`)).toEqual([
      "POST http://localhost:3001/api/v1/billing/checkout-sessions",
      "POST http://localhost:3001/api/v1/billing/plan-change-previews?extensions=v3",
      "PUT http://localhost:3001/api/v1/billing/subscription"
    ]);
    for (const call of calls) {
      expect(call.init?.headers).toBeInstanceOf(Headers);
      expect(new Headers(call.init?.headers).get("content-type")).toBe("application/json");
      expect(JSON.parse(String(call.init?.body))).toEqual(body);
    }
  });

  it("creates a portal session without a body", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), init };
      return jsonResponse({ url: "https://portal.example.com/session/1" }, 201);
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    await expect(client.createPortalSession()).resolves.toEqual({ url: "https://portal.example.com/session/1" });
    expect(captured?.url).toBe("http://localhost:3001/api/v1/billing/portal-sessions");
    expect(captured?.init?.method).toBe("POST");
    expect(captured?.init?.body).toBeUndefined();
  });

  it("rejects billing responses with unknown fields or a bad shape", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/billing/subscription")) {
        return jsonResponse({ subscription: null, secret: "extra" });
      }
      if (new URL(url).pathname.endsWith("/billing/plans")) {
        return jsonResponse({ plans: [{ key: "team_v2", interval: "decade" }] });
      }
      return jsonResponse({ url: "not-a-url" });
    });
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    for (const call of [client.getBillingSubscription(), client.listOfferedPlans(), client.createPortalSession()]) {
      try {
        await call;
        throw new Error("expected request to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(FactroveApiError);
        expect(error).toMatchObject({ code: "INVALID_RESPONSE" });
      }
    }
  });

  it("rejects a billing redirect URL with a non-http scheme", async () => {
    const fetchStub = vi.fn(async () => jsonResponse({ url: "mailto:billing@example.com" }, 201));
    const client = createFactroveClient({ baseUrl: "http://localhost:3001", cookie: "session=1", fetch: fetchStub as typeof fetch });

    try {
      await client.createPortalSession();
      throw new Error("expected request to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(FactroveApiError);
      expect(error).toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it("maps fetch/network failures without inventing an HTTP status", async () => {
    const client = createFactroveClient({
      baseUrl: "http://localhost:3001",
      fetch: vi.fn(async () => { throw new TypeError("connection refused"); }) as typeof fetch
    });
    try {
      await client.listArtifacts();
      throw new Error("expected request to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(FactroveApiError);
      expect(error).toMatchObject({ status: null, code: "NETWORK_ERROR", message: "connection refused" });
    }
  });
});
