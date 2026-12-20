# MCP endpoint

## Purpose

An opt-in Streamable HTTP endpoint lets an MCP client use the library with an organization API key. The endpoint is off unless the operator turns it on. It does not add a second authorization model.

## Current behavior

`FACTROVE_MCP_ENABLED=true` (trimmed, case-insensitive) serves `POST /mcp`. Any other value, including unset, answers every method with `404` and `{ "error": { "code": "INVALID_REQUEST", "message": "Not found." } }` before auth and without reading the body. The path is exact and case-insensitive. `/mcp/foo` is not the endpoint.

The transport is stateless JSON (`sessionIdGenerator` unset, `enableJsonResponse`). Each request builds a new server and transport. `GET` and `DELETE` are `405` with `Allow: POST` after the key is accepted. There is no SSE session and no OAuth.

Auth is `Authorization: Bearer` with the same API-key path `/api/v1` uses (`ActorService.requireCurrentOrganization`). The cookie is removed before that call. A missing, invalid, disabled, revoked, or expired key is `401 UNAUTHENTICATED`. A cookie without a bearer token is the same `401`, including from an allowed browser origin. `x-api-key` is not accepted. The secret is not logged and is not copied into error text. Each accepted request writes one line with the key id, the stored prefix, the organization id, the known tool or method name for each JSON-RPC message (`other` for any other value), the status code, and the duration. A transport or tool error is logged after the secret and the body are removed.

A missing `Origin` is allowed. A present `Origin` must be one of `browserOrigins(WEB_ORIGIN, PUBLIC_BASE_URL)`. `null`, empty, repeated values, and any other origin are `403 FORBIDDEN`.

The 100 KiB JSON parser used by other routes skips `/mcp`. The MCP parser allows `MAX_UPLOAD_BYTES * 2 + 64 KiB` so one max-size upload still fits after JSON escaping. A larger `Content-Length`, or a body over that cap, is `413 FILE_TOO_LARGE` with the same message as an oversized JSON body. Decoded artifact text still goes through `rejectArtifactUpload` (10 MiB, empty, NUL, UTF-8, extension). `/mcp` and `/api/v1` share the per-key request limit. The default is 600 per minute on each API process. `API_KEY_RATE_LIMIT_PER_MINUTE` sets it. `/api/v1` counts one per HTTP request. `/mcp` counts one as soon as the key is accepted, before the body is read, and one more for each further message in a JSON-RPC array. The extra messages are charged together: if the bucket cannot cover them, the response is `429 RATE_LIMITED` with `Retry-After` and those extra messages are not charged. A batch with more messages than the per-minute limit is `400 INVALID_REQUEST` and has no `Retry-After`. The log line names each message's known method or tool, and uses `other` for any other value. A transport error is logged as a fixed category and does not include request headers or the body. A product route is logged as its pattern, such as `PUT /api/v1/artifacts/:id/content`, not the request path. The API-key plugin rate limit stays off.

Tools call `ArtifactsService` and `ActorService` with the key's headers. They do not call this API over HTTP. Names start with `factrove_`. Inputs are strict objects, so an unknown property is rejected before the tool runs. The SDK reports that rejection as an `isError` tool result. Each tool has an output schema, `structuredContent`, and annotations. `openWorldHint` is false. Destructive tools are `factrove_replace_content`, `factrove_revoke_share`, `factrove_remove_share_password`, and `factrove_delete`. Their descriptions tell the client to confirm with the user first.

`factrove_upload` takes inline `content` plus `format` (`html` or `markdown`). `type` defaults to `general`. `access` defaults to `private`. The synthetic filename is `.html` or `.md`, so an omitted name stays null. `factrove_get` reads through `openContent` and does not convert in the MCP layer. The window defaults to 65,536 bytes, is sliced on UTF-8 character boundaries, and returns `content`, `total_bytes`, `sha256` of the full content, and `next_offset_bytes`. Content is marked untrusted. `factrove_share` calls `createShare` with an empty body, so an existing password is preserved. Setting a password is not a tool. `factrove_get_current_auth_context` returns the configured `apiPublicOrigin` and `publicBaseUrl`, not the request Host.

Tool failures are results with `isError: true` and `{ code, message }`. `ARTIFACT_NOT_FOUND` stays the same concealment as `/api/v1`. Unexpected errors and storage failures do not include the exception text. Messages that contain a key or an Authorization value are replaced.

Resources are `factrove://help/cli` and `factrove://help/configuration`. No prompts are registered.

## Decisions

The endpoint stays off by default so a server that did not opt in does not grow a new client surface. Cookies are not a credential on `/mcp`, so a browser page cannot drive the library with the session. Share passwords stay on the CLI so a model does not see or set them. Origin checking follows the Streamable HTTP guidance without a Host allowlist, which would reject normal localhost and reverse-proxy hosts.
