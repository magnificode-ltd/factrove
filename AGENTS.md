# Codebase orientation

Factrove is a TypeScript pnpm monorepo for a self-hostable artifact library.

## Applications and packages

- `apps/web`: Next.js App Router frontend.
- `apps/api`: NestJS HTTP API; controllers, services, PostgreSQL/Prisma persistence, and object storage live here.
- `apps/cli`: standalone NestJS CLI that calls the API.
- `packages/contracts`: shared runtime schemas and TypeScript API types.
- `packages/api-client`: framework-neutral HTTP client consumed by web and CLI.
- `ee/`: Cloud-only code. Not a workspace package. Separate license in `ee/LICENSE`. Off unless `FACTROVE_EE` is set. `pnpm test` type-checks and tests `ee/api` through `scripts/ee-api-test.mjs`. Core's API, data, and messages stay neutral, while the billing pages in `apps/web` may show billing only when the API enables it.

The backend owns database and storage access. Its database module is global within NestJS. Shared packages are linked through pnpm workspaces and expose compiled exports.

User and Organization are Better Auth identity models (core and organization plugin). Artifact is Factrove's custom domain model and references those identities. Runtime sign-in uses email and password sessions, plus optional Google sign-in when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set ([prd/auth.md](prd/auth.md)). API keys use the `@better-auth/api-key` plugin at the same Better Auth version, and the plugin stores only a hash. Organization HTTP routes are mounted, and every `/organization/*` path is rejected. Owners invite through `/api/v1/organization/invitations`. `GET /api/v1/organization/members` lists members for any member, and pending invitations for an owner. An owner removes a member with `DELETE /api/v1/organization/members/{id}`, and chooses whether that member's artifacts are transferred or deleted. The web app shows that list at `/account/members`. An invitation link opens `/invites/accept`. `POST /api/v1/invitations/accept` is allowed for a session that has no organization yet. Every organization plugin path stays closed, so those requests do not change the stored active organization. `GET /api/auth/api-key/get` and `POST /api/auth/api-key/update` are rejected. Create, list, and delete stay available. Signup still creates no membership. Three optional API settings, `AUTH_ALLOWED_METHODS`, `GOOGLE_ALLOWED_DOMAINS`, and `SINGLE_ORGANIZATION`, can turn passwords off, limit Google hosted domains, close organization creation after the first, and join allowed Google users to it ([prd/organizations.md](prd/organizations.md)). Three optional API settings, `AUTH_ALLOWED_METHODS`, `GOOGLE_ALLOWED_DOMAINS`, and `SINGLE_ORGANIZATION`, can turn passwords off, limit Google hosted domains, close organization creation after the first, and join allowed Google users to it ([prd/organizations.md](prd/organizations.md)). Organization settings are columns on `organization`, served by `/api/v1/organization/settings`; the one setting limits API key lifetime. API keys belong to the caller's active organization. `apikey.referenceId` is that organization, metadata records the creating user and that user's membership id, and a key-authenticated request acts in the key's organization. The upgrade migration deletes every existing key. A later migration stores the membership id only on keys that do not have one and still match one member, and invalidates a key whose stored membership id no longer matches. A new membership does not revive an old key. A key that arrives with only the creating user is bound on use to that user's single current membership in the key's organization. A signed-in user names their first organization with `POST /api/v1/onboarding/organization`. Until then, product routes return `403 ORGANIZATION_SETUP_REQUIRED` and the web app sends the user to `/onboarding`. A user who already has an organization is unaffected, and `/onboarding` sends them home. Membership is read from the `member` table. Requirements are in [prd/organizations.md](prd/organizations.md) and [prd/api-keys.md](prd/api-keys.md).

## Documentation map

Documentation follows these roles: README.md is the user landing page. CONTRIBUTING.md is the maintainer guide for repository layout, architecture, and local development. `prd/` holds one document per feature, covering current behavior and the constraints a change has to keep. AGENTS.md provides general orientation. Feature-specific constraints belong in the relevant PRD.

- [README.md](README.md) is the short user landing page.
- [CONTRIBUTING.md](CONTRIBUTING.md) explains the repository, architecture, and development commands. Its [backend directory structure](CONTRIBUTING.md#backend-directory-structure) is the canonical layout.
- [docs/](docs/introduction.mdx) is the user-facing documentation: an overview that separates self-hosting from Factrove Cloud, a quickstart for each, shared guides, and the generated CLI and API references.
- [RELEASING.md](RELEASING.md) is the maintainer process for publishing the CLI. It is not part of the docs site.
- [prd/README.md](prd/README.md) indexes the feature documents.

## Factrove Cloud billing

The billing plan for Factrove Cloud is not in this repository. It is a private `tech_spec` artifact on Factrove Cloud named "Factrove billing architecture", id `a513ce61-ec36-4442-a249-e4fff547c72c`. Read it before working on plans, limits, trials, entitlements, or Cloud-only code:

```sh
factrove get a513ce61-ec36-4442-a249-e4fff547c72c --format markdown
```

That command needs a CLI profile whose API key belongs to the maintainers' Factrove Cloud organization. Core (`apps/`, `packages/`) keeps to generic extension points and imports nothing from `ee/`. Cloud-only code lives in `ee/` under `ee/LICENSE`, ships in the same images, and runs only when `FACTROVE_EE` is set. Prices live in the payment provider, not in code.

## CLI

Commands are `upload`, `list`, `get`, `share`, `rename`, `update`, `delete`, and `configure`. Flags, config precedence, and the deliberate differences from `aws s3` are described in [prd/cli.md](prd/cli.md) and [docs/guides/cli.mdx](docs/guides/cli.mdx). Checkout commands are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Tooling

Node and pnpm pins live in `.nvmrc`, `.node-version`, and `package.json`. `pnpm-workspace.yaml` sets `engineStrict` so those `engines` ranges apply to the running Node. Common checks are `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. Pull requests and pushes to `main` run `pnpm lint`, `pnpm typecheck`, and `pnpm test`, after `pnpm infra:up` for the tests. See [Checks](CONTRIBUTING.md#checks). PostgreSQL schema and data changes use committed Prisma SQL migrations.

## UI

For any UI or visual work in `apps/web`, or for docs styling, load and follow [`.agents/skills/frontend-design/SKILL.md`](.agents/skills/frontend-design/SKILL.md). Keep the existing brand (indigo and lilac, light theme) and Factrove's rule of no decorative motion in the signed-in app.

## Rules

The current HTML object key and its content revision are stored on the artifact row together with the size. The API generates the key. Clients never send it, and HTTP responses do not include it. The public filename stays `{artifactId}.html`. New writes use `{artifactId}/{contentId}.html` and commit only when the stored revision still matches the revision the replace read. Older rows keep `{artifactId}.html`. Do not store a bucket name, a filesystem path, or a client-supplied location.

When adding an environment variable, add that key to the committed example for the process that reads it. Application settings for the API and the web app belong in `apps/api/.env.example`. CLI settings belong in `apps/cli/.env.example`. Do not commit real secrets.

The project is licensed under AGPL-3.0-or-later. New packages must set `"license": "AGPL-3.0-or-later"` in package.json. Packages under `ee/` do not use AGPL. They follow `ee/LICENSE`.

Every new CLI feature, and every change to CLI commands, flags, or output, ships in the same PR as the matching docs. Update the CLI guide pages under `docs/` (Mintlify reads that folder), regenerate the CLI reference with `pnpm docs:cli`, and update the CLI examples in those docs when they are affected. The [README.md](README.md) quickstart is `npm i -g factrove`, `factrove configure`, and `factrove upload ./file.html`; update it when those commands change. When the API changes, regenerate the OpenAPI reference with `pnpm docs:openapi`. A PR that adds a CLI feature without those docs is incomplete. See [DOCUMENTATION.md](DOCUMENTATION.md).

Factrove is open-source and self-hostable. A hosted offering called Factrove Cloud is available. Runtime code, config defaults, env examples, and docker-compose must not hardcode Factrove Cloud values such as `https://factrove.app`, server-side `api.factrove.app`, or `support@factrove.app`. Instance URLs come from config (`WEB_ORIGIN`, `PUBLIC_BASE_URL`, `API_PUBLIC_ORIGIN`). Sender addresses come from `EMAIL_FROM_ADDRESS` with no Cloud default. These values always come from environment variables. Docs may use `factrove.app` as the hosted Cloud example, and the published CLI may default to `https://api.factrove.app`. Tests use `example.com` or localhost-style values unless they test Cloud config.
