# Factrove

Share HTML artifacts with humans. Reuse artifact context for future agents.

Coding agents produce HTML reports, plans, and previews. The people who need them often do not use the same agent, and a later agent has no copy of that work. Factrove stores the HTML, gives you a link a person can open, and lets an agent fetch the artifact again when it needs the context.

## Quickstart

### Factrove Cloud

[Factrove Cloud](https://app.factrove.app) is the hosted service.

### Self-host with Docker

From a clone of this repository, the commands below copy the example env file, replace the five placeholder secrets, and start the published images. Secrets, HTTPS, upgrades, and backups are in the [self-hosting guide](https://docs.factrove.app/self-host/deploy). The [self-host quickstart](https://docs.factrove.app/self-host/quickstart) creates the first user and an API key.

```sh
git clone https://github.com/magnificode-ltd/factrove.git
cd factrove
cp .env.docker.example .env.docker
# Replace the five placeholder secrets before the first start.
# Each value is the 64 hex characters from `openssl rand -hex 32`.
# The example GARAGE_RPC_SECRET is not a valid secret, and Garage will not start.
for key in POSTGRES_PASSWORD BETTER_AUTH_SECRET GARAGE_RPC_SECRET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
  secret=$(openssl rand -hex 32)
  sed -i.bak "s|^${key}=.*|${key}=${secret}|" .env.docker
done
rm -f .env.docker.bak
docker compose --env-file .env.docker -f docker-compose.yml -f docker-compose.published.yml up
```

`FACTROVE_IMAGE_TAG` pins those images and defaults to `latest`. To build the API and web images from this checkout instead, run `docker compose --env-file .env.docker -f docker-compose.yml up --build`.

### CLI

Node.js must be at least 24.7.0 and below 25.

```sh
npm i -g factrove
factrove configure
factrove upload ./file.html
```

`ftrv` runs the same program. `factrove --version` and `factrove -v` print the CLI version. With no profile and no API URL, the CLI calls `https://api.factrove.app`. `factrove configure`, `--api-url`, and `FACTROVE_API_URL` point it at a server you run.

## How it works

- An upload stores one HTML or Markdown file and returns an artifact id. The type is `general` unless the upload sets `tech_spec`. `tech_spec` is for specs, design docs, and plans a coding agent should read. `general` is usually not that context.
- The web app lists artifacts and opens HTML, or rendered Markdown, in a viewer.
- `factrove share` prints a public link. Anyone with the link can open it without an account.
- A later agent can `factrove get` the artifact, including as Markdown, and reuse that context.
- Private artifacts stay with their owner. Organization-shared artifacts are visible to members of that organization.
- An opt-in MCP endpoint at `/mcp` exposes the same library to an API-key client. It is off until `FACTROVE_MCP_ENABLED=true`. See the [MCP server guide](https://docs.factrove.app/guides/mcp).

## Docs

- [Documentation](https://docs.factrove.app)
- [CLI reference](https://docs.factrove.app/cli-reference/overview)
- [Self-hosting guide](https://docs.factrove.app/self-host/deploy)

## Contributing

Factrove is not accepting outside pull requests yet. Issues, bug reports, and ideas are welcome. The [contributor license agreement](CLA.md) will apply once contributions open. Signing steps are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (C) 2026 Magnificode LTD. Factrove is released under the [GNU Affero General Public License v3.0](LICENSE) or any later version (`AGPL-3.0-or-later`). Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
