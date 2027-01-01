# Entitlements

## Purpose

The API can ask whether an organization may take an action, and a caller can read that organization's access. The server in this repository allows every action and reports no caps. Another module can replace that answer without changing the routes.

## Current behavior

`startApi` in `apps/api/src/create-app.ts` loads the API environment, creates the Nest application, and listens. `createApiApp` creates the application and does not listen. `apps/api/src/main.ts` calls `startApi` with no options. Both use `AppModule.register`.

`AppModule.register` accepts three options:

- `imports` adds Nest modules to the application.
- `entitlements` is the class bound to the `ENTITLEMENTS` token. When it is omitted, the token is `UnlimitedEntitlements`.
- `rawBodyPaths` is a list of request paths. Each entry is an absolute path with one leading slash and no query. Matching ignores case and one trailing slash. The path is the pathname from the same parser Express uses, so an absolute-form request contributes only that path and dot segments stay unresolved. Those paths skip JSON and URL-encoded parsing and keep the exact request bytes, up to 1,048,576 bytes. They are not decompressed. `Content-Encoding` other than `identity` is `415 UNSUPPORTED_FILE_TYPE`. A larger body is `413 FILE_TOO_LARGE`. Every other path is unchanged: JSON and URL-encoded bodies are parsed, and a JSON body larger than 102,400 bytes is `413 FILE_TOO_LARGE`. `/api/auth/*` and `/mcp` still skip this parser. This server passes no raw paths.

`Entitlements` has two methods. `get(organizationId)` returns the access document. `assert(organizationId, action, tx?)` resolves when the action is allowed. `tx` is the caller's database transaction. `UnlimitedEntitlements` does not read the database. `assert` resolves for `members.invite` and `share.password`. `get` returns `status: "active"`, `limits: {}`, `banner: null`, no `suspension`, and `billing: { enabled: false }`.

`GET /api/v1/entitlements` requires a session or an API key and the caller's current organization, the same way as `GET /api/v1/context`. The response is parsed with the shared schema before it is sent. Unknown fields are dropped. `banner` may be omitted or null. When `banner.memberText` is set, a caller who is not an owner receives only that text, with no `href`; an owner receives `text` and `href`. `memberText` itself is never sent. `banner.href` and `suspension.redirectTo` must be same-origin paths: one leading slash, no scheme, no backslash, and no percent-encoded slash or backslash anywhere in the path. `banner.text` and `suspension.shareNotice` are plain text with a length limit and no C0 or C1 control character. An omitted limit, or null, means there is no cap. An omitted `features` value means this response does not restrict that capability. An omitted `billing` field means billing is not enabled, the same as `billing.enabled: false`.

The actions are `members.invite` and `share.password`. The feature is `share.password`. The limit is `members`. Storage is not a limit.

`403 ACCESS_SUSPENDED` and `403 LIMIT_REACHED` are in the error catalog.

Every organization-scoped API route checks the organization's access through the `Entitlements` interface. The default binding is unlimited and always active. When the organization is suspended the route answers `403 ACCESS_SUSPENDED` with `Access to this organization is suspended.` When the access lookup fails the route answers `503 ACCESS_CHECK_UNAVAILABLE` with `Organization access could not be checked. Try again.` The route fails closed: a lookup that throws or does not parse is a refusal. The check covers API keys and `POST /mcp`, an artifact or content read that carries a content grant, and API key creation (`POST /api/auth/api-key/create` answers `403 ACCESS_SUSPENDED`). Listing and deleting API keys, `GET /api/v1/entitlements`, health, `GET /api/v1/onboarding`, `POST /api/v1/onboarding/organization`, and `POST /api/v1/invitations/preview` stay open. `POST /api/v1/onboarding/join` checks the access of the organization being joined.

Routes that must stay reachable while access is suspended use `requireOrganizationActor` instead of `requireCurrentOrganization`; exemption is opt-in.

Public share links of a suspended organization answer `403 ACCESS_SUSPENDED` with the organization's share notice, or `This link isn't available right now.`, and no artifact data. That happens before any password prompt. Unknown links are still `404`.

Accepting an invitation to a suspended organization answers `403 ACCESS_SUSPENDED`.

Limits use `assert`. Creating, resending, and accepting an invitation, and an automatic join, call `assert("members.invite")`. Setting a share password calls `assert("share.password")`. A blocked action answers `403 LIMIT_REACHED` with a message.

The database has `subscription`, `billing_event`, `billing_notice`, and `billing_grant_run`, plus the `billing_interval` and `subscription_status` enums. `subscription_status` is `trialing`, `active`, `past_due`, `paused`, or `canceled`. `subscription` stores `plan`, `interval`, `status`, `extra_seats`, `current_period_end`, `cancel_at_period_end`, `provider`, `provider_customer_id`, `provider_subscription_id`, `provider_updated_at`, and `deletes_at`. `provider` and `provider_subscription_id` are unique together. `billing_event` stores `provider`, `provider_event_id`, `type`, `payload`, `received_at`, and `processed_at`. `provider` and `provider_event_id` are unique together. It has no organization column. `billing_notice` stores `kind`, `period_ends_at`, and `sent_at`, is unique on organization, kind, and period end, and is removed when the organization is removed. `Organization` has `subscription` and `billingNotices`. Ids are generated by the client. Timestamps are `timestamptz(3)`, the same as `artifact`. `apps/api` does not read or write these tables. A migration on a fresh database and on a database that already has organizations and artifacts leaves the new tables empty and leaves existing rows in place. `pnpm db:generate-schema` keeps the relations on `Organization`.

`purgeOrganizationContent(organizationId)` claims every artifact row in the organization in one statement (a final deletion claim: the row becomes private, its share data is cleared, and it cannot be moved or replaced), then deletes each claimed row's object and then the row, using the same deletion path as an owner delete. A failed storage delete keeps the claimed row and a later call resumes it. It is idempotent. An artifact that already left the organization is untouched. The artifact row stores only the current object key and the blob store has no prefix listing, so an earlier object left behind by a failed replace is not removed. Nothing outside tests calls the purge.

## Decisions

The default binding is explicit. Module order does not choose it.

`billing.enabled` is false on this server. The schema also allows the field to be omitted.

A failed access lookup is `503 ACCESS_CHECK_UNAVAILABLE`, never an access grant. Record checks happen only after authorization, so a caller the gate refuses still sees `404` for a hidden record.

Raw body paths are a parser option. They are not tied to a route in this repository.

## Constraints

Do not put a provider name or a price in `apps/`, `packages/`, or these tables' comments. Do not read or write the access tables from `apps/api`. Do not return `ACCESS_SUSPENDED` or `LIMIT_REACHED` until a caller enforces them. A new raw body path belongs in the caller's `rawBodyPaths` list, not in the default parser.
