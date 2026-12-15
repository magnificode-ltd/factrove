# `ee/`

Cloud-only code lives here under the commercial license in `ee/LICENSE`. It is not AGPL. The rest of the repository is AGPL-3.0-or-later.

`ee/` ships in the published images and runs only with `FACTROVE_EE=true`. Self-hosted installs leave it unset and get no billing and no usage limits.

Core never imports `ee/`. `ee/` imports core.

This directory is not a pnpm workspace package. `pnpm-workspace.yaml` lists `apps/*` and `packages/*` only. `ee/web` is a private package manifest with no dependencies yet. `ee/api` is a private package with a committed `pnpm-lock.yaml` and no dependencies yet. Install `ee/api` on its own, when it has dependencies, with:

```sh
pnpm --dir ee/api install --ignore-workspace --frozen-lockfile
```

`--ignore-workspace` keeps that install out of the root lockfile.

## How the API image builds `ee/api`

The `api` target in the root `Dockerfile` copies `ee/api` into the deployed API tree, so it lands at `/app/ee/api` next to the core API at `/app`. The build stage installs it with the command above plus `--prod`, links `@factrove/api` to the API root, and compiles `src/` with TypeScript. `docker/api-entrypoint.sh` runs `/app/ee/api/dist/main.js` when `FACTROVE_EE=true`.

`ee/api/package.json` lists only ee-only packages. Packages the core API already depends on, such as `@nestjs/common`, `@nestjs/core`, `@prisma/client`, `zod` and `reflect-metadata`, are not listed. They resolve from `/app/node_modules`, so core and ee load one copy of each. The build fails if ee and core would resolve different copies, through either `require` or `import`. `scripts/ee-boundary.test.mjs` treats a package that a core manifest also declares as shared, and every other ee dependency as ee-only, which core may not import.

`src/main.ts` starts the core API through `startApi` from `@factrove/api/dist/create-app.js` and passes the ee module. `scripts/api-image-smoke.sh` boots a built image with `FACTROVE_EE` unset and with `FACTROVE_EE=true` against a throwaway PostgreSQL. Pull request CI builds the API image, which runs the shared-copy check.


## What `ee/api` adds

`src/main.ts` starts the core API with `billingApiOptions` from `src/billing/billing.module.ts`. That adds `BillingModule` and binds core's `ENTITLEMENTS` token to `PlanEntitlements` through the `entitlements` option of `startApi`.

- `src/billing/plans.ts`: plan keys, included seats, features, trial length and the deletion delay. Never change what an existing plan key includes; add a new key instead. Prices are not in code.
- `src/billing/plan-entitlements.ts`: works out each organization's state (trial, paying, grant, expired) from its `subscription` row and creation date, returns it in the core entitlements shape, and checks seats (members plus pending invitations that have not expired by the database clock) inside the caller's transaction.
- `src/billing/clock.ts`: the `CLOCK` token, so dates can be tested with a fixed clock.
- `src/billing/alerts.ts`: operational alerts by email through core's `EMAIL_SENDER`. One alert per condition and subject per 24 hours in each process. Alerts carry ids and counts only.

## Settings

`ee/api/.env.example` lists every setting, all empty:

- `BILLING_ALERT_EMAIL`: where alerts go. When it is empty, alerts are logged and not sent.

## Tests

`pnpm test` runs `node scripts/ee-api-test.mjs`. The script links the packages `ee/api` shares with the core API into `ee/api/node_modules` (the same layout as the image), builds the core API, type-checks `ee/api`, and runs `ee/api/test` with Vitest. Tests import core through the same `@factrove/api/dist/*.js` paths; `ee/api/vitest.config.ts` points them at the core sources. Integration tests use `DATABASE_URL` like the core API tests. The image build leaves `test/` out.
