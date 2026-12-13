# Entitlements

## Purpose

The API can ask whether an organization may take an action, and a caller can read that organization's access. The server in this repository allows every action and reports no caps. Another module can replace that answer without changing the routes.

## Current behavior

`startApi` in `apps/api/src/create-app.ts` loads the API environment, creates the Nest application, and listens. `createApiApp` creates the application and does not listen. `apps/api/src/main.ts` calls `startApi` with no options. Both use `AppModule.register`.

`AppModule.register` accepts three options:

- `imports` adds Nest modules to the application.
- `entitlements` is the class bound to the `ENTITLEMENTS` token. When it is omitted, the token is `UnlimitedEntitlements`.
- `rawBodyPaths` is a list of request paths. Each entry is an absolute path with one leading slash and no query. Those paths skip JSON and URL-encoded parsing and keep the exact request bytes, up to 1,048,576 bytes. A larger body is `413 FILE_TOO_LARGE`. Every other path is unchanged: JSON and URL-encoded bodies are parsed, and a JSON body larger than 102,400 bytes is `413 FILE_TOO_LARGE`. `/api/auth/*` and `/mcp` still skip this parser. This server passes no raw paths.

`Entitlements` has two methods. `get(organizationId)` returns the access document. `assert(organizationId, action, tx?)` resolves when the action is allowed. `tx` is the caller's database transaction. `UnlimitedEntitlements` does not read the database. `assert` resolves for `members.invite` and `share.password`. `get` returns `status: "active"`, `limits: {}`, `banner: null`, no `suspension`, and `billing: { enabled: false }`.

`GET /api/v1/entitlements` requires a session or an API key and the caller's current organization, the same way as `GET /api/v1/context`. The response is parsed with the shared schema before it is sent. Unknown fields are dropped. `banner.href` and `suspension.redirectTo` must be same-origin paths: one leading slash, no scheme, no backslash, and the same rule after percent-decoding. `banner.text` and `suspension.shareNotice` are plain text with a length limit. An omitted limit, or null, means there is no cap. An omitted `features` value means this response does not restrict that capability. An omitted `billing` field means billing is not enabled, the same as `billing.enabled: false`.

The actions are `members.invite` and `share.password`. The feature is `share.password`. The limit is `members`. Storage is not a limit.

`403 ACCESS_SUSPENDED` and `403 LIMIT_REACHED` are in the error catalog. No route returns them.

The database has `subscription`, `billing_event`, `billing_notice`, and `billing_grant_run`, plus the `billing_interval` and `subscription_status` enums. `Organization` has back-relations for the first three tables. `apps/api` does not read or write these tables. A migration on a fresh database and on a database that already has organizations and artifacts leaves the new tables empty and leaves existing rows in place. `pnpm db:generate-schema` keeps the relations on `Organization`.

`deleteStoredArtifact` removes the current object, then the row, only while the creator, revision, and object key still match. A missing object still allows the row delete. A storage error leaves the row. A replace that keeps winning for eight attempts leaves the row. Owner delete uses this function. An API key still requires the artifact's organization.

`purgeOrganizationContent(organizationId)` lists that organization's artifacts and calls the same function. It is idempotent. A row whose object delete fails stays, and the others are removed. A row that leaves the organization during the delete is left alone. The artifact row stores only the current object key, and the blob store has no prefix listing, so an earlier object left behind by a failed replace is not removed. Nothing outside tests calls the purge.

## Decisions

The default binding is explicit. Module order does not choose it.

`billing.enabled` is false on this server. The schema also allows the field to be omitted.

Raw body paths are a parser option. They are not tied to a route in this repository.

## Constraints

Do not put a provider name or a price in `apps/`, `packages/`, or these tables' comments. Do not read or write the access tables from `apps/api`. Do not return `ACCESS_SUSPENDED` or `LIMIT_REACHED` until a caller enforces them. A new raw body path belongs in the caller's `rawBodyPaths` list, not in the default parser.
