# Factrove

HTML and Markdown artifacts, stored and rendered.

Share HTML artifacts with humans. Reuse artifact context for future agents.

Upload one `.html`, `.htm`, `.md`, or `.markdown` file. A person opens the link. An agent can fetch the file again. The library, the signed-in viewer, and a ready public share label each artifact HTML or Markdown. The viewer opens HTML, or rendered Markdown.

## Hand off context between agents

Switching from Claude Code to Codex mid-task? Have the agent push its plan and progress notes to Factrove as Markdown with one CLI command. The next agent pulls the latest one via the CLI or MCP and picks up where the last one stopped.

That is one use. The same library also holds reports, previews, and other files for people.

```sh
factrove upload ./handoff.md --type tech_spec
factrove list --type tech_spec
```

`.md` is stored as Markdown. `--type tech_spec` marks a plan the next agent should read. The next agent needs an API key for the same user. `factrove list --type tech_spec` prints that user's artifacts in the key's organization, most recently created first.

Set artifact_id to the id at the start of the first line of the list output.

```sh
factrove get "$artifact_id"
```

The same pull is two MCP tools. `factrove_list` takes `type`. `factrove_get` takes `id` and returns the stored Markdown when `format` is omitted. The default window is 65,536 bytes.

```text
factrove_list {"type":"tech_spec"}
factrove_get {"id":"<artifact-id>"}
```

If you self-host, enable MCP by setting FACTROVE_MCP_ENABLED=true on your API server and restarting it.

## Link a repository

Inside a git repository, run `factrove project init` once. It links the repository to a project in your active organization and writes `factrove.json` at the repository root. `factrove.json` holds IDs only and has no secrets. Commit it and open a PR so teammates and agents share the project link; an agent running this setup should offer to commit the file and open a PR rather than leaving it untracked or pushing without asking.

Inside a linked repository, uploads attach that project automatically and default `--type` to `tech_spec`, and `factrove list` defaults to the repository's project. For stable automation, scripts and agents should pass explicit `--project` or `--all` flags on `list` (and `--project` or `--no-project` on `upload`). See the [CLI guide](https://docs.factrove.app/guides/cli#projects).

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
factrove upload ./notes.md
```

`ftrv` runs the same program. `factrove --version` and `factrove -v` print the CLI version. With no profile and no API URL, the CLI calls `https://api.factrove.app`. `factrove configure`, `--api-url`, and `FACTROVE_API_URL` point it at a server you run.

## How it works

- An upload stores one HTML or Markdown file and returns an artifact id. The type is `general` unless the upload sets `tech_spec` or runs inside a linked repository, where it defaults to `tech_spec`. `tech_spec` is for specs, design docs, and plans a coding agent should read. `general` is usually not that context.
- The web app lists artifacts and opens HTML, or rendered Markdown, in a viewer. The library, the viewer header, and a ready public share show an HTML or Markdown badge.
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

Copyright (C) 2026 Magnificode LTD. Factrove is released under the [GNU Affero General Public License v3.0](LICENSE) or any later version (`AGPL-3.0-or-later`). The exception is the `ee/` directory, which holds Factrove Cloud code under the commercial license in [ee/LICENSE](ee/LICENSE). It ships in the published images and stays off unless `FACTROVE_EE` is set. Self-hosted installs do not need it. Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
