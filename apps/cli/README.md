# factrove

Share HTML artifacts with humans. Reuse artifact context for future agents.

Command-line client for [Factrove](https://github.com/magnificode-ltd/factrove). `factrove` and `ftrv` are the same program. The CLI uploads HTML and Markdown files, lists artifacts, prints content, exports PDFs with `factrove artifact export <id> --pdf`, and manages public links. Markdown uploads need factrove 0.1.2 or later. An upload can set `--type tech_spec`. The default type is `general`. `tech_spec` is for specs, design docs, and plans a coding agent should read as context. `general` usually should not be fetched for that. `list` prints the type and can filter with `--type`. A coding agent should use `list --type tech_spec`. `update <id> --type <type>` changes the type of an existing artifact. It talks to an HTTP API. It does not open a database or object storage itself.

## Install

Node.js must be at least 24.7.0 and below 25.

```sh
npm i -g factrove
factrove configure
factrove upload ./file.html
factrove upload ./file.md
```

`ftrv` runs the same program. `factrove --version` and `factrove -v` print the version of this package. Without a global install, use `npx factrove`.

## API origin

With no profile and no API URL, the CLI calls `https://api.factrove.app`. That origin is [Factrove Cloud](https://app.factrove.app), the hosted service.

These override that origin, in order:

1. `--api-url` or `--endpoint-url`
2. `FACTROVE_API_URL`
3. `FACTROVE_ENDPOINT_URL`
4. `api_url` in the selected profile, or `endpoint_url` when `api_url` is absent

`factrove configure` saves an API key and an API URL for a profile. A self-hosted API needs its own origin:

```sh
factrove configure --api-url http://localhost:3001
factrove upload ./plan.html
```

Create the key in the web app at `/account/api-keys`. A new key expires in 90 days unless you choose 30 days, 365 days, or no expiry. An organization owner can [limit key lifetime](https://docs.factrove.app/concepts#api-key-lifetime-limit), which also shortens existing keys that last longer. The secret is shown once. A request past the per-key limit is `429` with `Retry-After`. The default is 600 requests per minute. On a terminal, omit `--api-key` so the command prompts and the key stays out of shell history. When stdin is not a terminal, `factrove configure` does not prompt. Pass `--api-key` for a headless shell, a script, or an agent. The success line prints the API origin only. A URL with a username, a password, or a credential query parameter is rejected and is not saved.

Commands and config precedence are in the [CLI guide](https://docs.factrove.app/guides/cli). From a checkout of this repository, `pnpm factrove` runs the CLI in that checkout. See [CONTRIBUTING.md](https://github.com/magnificode-ltd/factrove/blob/main/CONTRIBUTING.md).

## Contributing

Factrove is not accepting outside pull requests yet. Issues, bug reports, and ideas are welcome. The [contributor license agreement](https://github.com/magnificode-ltd/factrove/blob/main/CLA.md) will apply once contributions open. See [CONTRIBUTING.md](https://github.com/magnificode-ltd/factrove/blob/main/CONTRIBUTING.md).

## License

Copyright (C) 2026 Magnificode LTD. Released under the GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`). See [LICENSE](LICENSE). The copyright line is in the How to Apply These Terms appendix.

The bundled common-password list is MIT, from SecLists. The published package includes `common-passwords.NOTICE.md` beside this file. The same notice is in the repository at [packages/contracts/src/common-passwords.NOTICE.md](https://github.com/magnificode-ltd/factrove/blob/main/packages/contracts/src/common-passwords.NOTICE.md).
