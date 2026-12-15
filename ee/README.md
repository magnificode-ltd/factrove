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
