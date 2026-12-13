# `ee/`

Cloud-only code lives here under the commercial license in `ee/LICENSE`. It is not AGPL. The rest of the repository is AGPL-3.0-or-later.

`ee/` ships in the published images and runs only with `FACTROVE_EE=true`. Self-hosted installs leave it unset and get no billing and no usage limits.

Core never imports `ee/`. `ee/` imports core.

This directory is not a pnpm workspace package. `pnpm-workspace.yaml` lists `apps/*` and `packages/*` only. `ee/api` and `ee/web` are private package manifests with no dependencies yet. Install `ee/api` on its own, when it has dependencies, with:

```sh
pnpm --dir ee/api install --ignore-workspace --frozen-lockfile
```

`--ignore-workspace` keeps that install out of the root lockfile.
