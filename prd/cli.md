# CLI

## Purpose

The CLI is a standalone NestJS program that calls the HTTP API. It has no listener, no local artifact index, and no database or storage credentials. The published package is `factrove`. The `ftrv` bin runs the same program. `pnpm factrove` is the checkout command. User setup is [docs/guides/cli.mdx](../docs/guides/cli.mdx).

## Current behavior

The commands are `upload`, `list`, `get`, `share`, `rename`, `update`, `delete`, `project`, and `configure`.

```sh
factrove configure
factrove upload ./report.html
factrove upload ./report.html --name "X launch calendar" --access org_shared --type tech_spec --json
factrove upload ./report.html --project "Acme backend"
factrove upload ./report.html --no-project
factrove upload ./report.html --artifactId <artifact-id>
factrove get <artifact-id> --format markdown
factrove share <artifact-id> --password
factrove share <artifact-id> --revoke
factrove list --view org --type tech_spec --json
factrove list --project "Acme backend"
factrove list --all
factrove rename <artifact-id> --name "X launch calendar"
factrove update <artifact-id> --type tech_spec
factrove delete <artifact-id> --yes
factrove project list
factrove project init
```

`upload <file>` creates an artifact. Plain success prints the id and a newline. `--json` prints the `{ artifact }` envelope on one line, including `viewerUrl` and `type`. `--access private|org_shared` applies only when creating. The default is `private`. `--type tech_spec|general` sets the artifact type on create and on replace. A new artifact defaults to `general` when `--type` is omitted outside a linked repository. Omit `--type` on replace and the current type stays. `tech_spec` is for specs, design docs, and implementation plans a coding agent should retrieve as context. `general` usually should not be fetched for that, such as a document for a QA or marketing person. `update <id> --type <type>` changes the type without a new HTML file. Plain success prints `Updated the type for {id}.` `--artifactId` replaces that artifact's content, prints the same id, and rejects `--access`. `--name` sets the library name on create, replace, or `rename`. Omit it on create and the name is the file stem, under the rules in [artifacts.md](artifacts.md). Omit it on replace and the current name stays. `rename` requires `--name`. There is no flag to clear a name. Plain rename success prints `Renamed {id}.`

`--project <name|id>` links a new artifact to a project in the caller's active organization. A project reference is a UUID or an exact project name (case-insensitive), and a missing or ambiguous name is `INVALID_INPUT` telling the caller to use the project id. `--project` cannot be combined with `--artifactId`; use `factrove project link` to change an existing artifact's project. `--no-project` skips `factrove.json` and uploads unlinked; `--no-project` cannot be combined with `--project` or `--artifactId`, and removing a project link uses `factrove project unlink <artifact-id>`.

Inside a git repository with `factrove.json` at the repository root, a new upload attaches that project automatically and defaults `--type` to `tech_spec` when `--type` is omitted. `--project` overrides `factrove.json` and does not apply the `tech_spec` default. If `factrove.json` is missing inside a git repository, the upload runs unlinked and prints `Hint: run \`factrove project init\` to link this repository to a project.` to stderr, including with `--json`; stdout stays clean. An invalid or unreadable `factrove.json` fails with `INVALID_INPUT` and its path. If the file names a project the caller cannot access, upload fails with the API's permission error and, on a terminal without `--json`, asks `Upload without a project? [y/N]`; `y` uploads unlinked. With `--json` or non-terminal stdin it fails and points to `--no-project`.

`get` writes the content bytes to stdout and does not add a newline. Omitted `--format` returns the stored bytes. `--format html|markdown` selects that representation. JSON get prints `{ format, mediaType, content }`. `list` prints `{id}  {type}  {html|markdown}  {access}  {name}` per line. factrove 0.1.1 omitted the stored format. A null name uses `{id}.html` or `{id}.md`. An empty list prints nothing. `--view mine|org` defaults to `mine` and is valid only for `list`. `--type tech_spec|general` filters that list. Omit `--type` to list every type. A coding agent that needs context should run `list --type tech_spec`. JSON list prints `{ items }`.

`--project <name|id>` limits `list` to artifacts linked to that project and intersects with `--view` and `--type`. Inside a git repository with `factrove.json` at the repository root, `list` defaults to that repository's project, filters out artifacts not linked to it, and prints `Project: NAME (from factrove.json); use --all to search across projects` and `Non-project artifacts were filtered out.` to stderr, even with no results. `--json` keeps stdout clean and applies the same selection rules without the stderr notice. `--project` overrides `factrove.json`; `--all` ignores it and lists across all projects without changing access; `--all` and `--project` cannot be combined. Outside a git repository, `list` stays unscoped. If the project named by `factrove.json` is inaccessible, `list` fails with `PROJECT_NOT_FOUND` or `FORBIDDEN` and suggests `--all`. `--all` removes only the project restriction and never expands access.

`share` prints the public URL, whether the link is password protected, and a recovery note when it is. `--revoke` prints `Revoked the public link for {id}.` and does not print the token. `--remove-password` prints `Removed the password for {id}.` JSON share prints `{ share: { shared, shareUrl, passwordProtected } }`. `--password` takes no value: it prompts twice on a terminal without echoing, and fails when stdin is not a terminal. `--password-stdin` reads stdin and removes one trailing newline. A password given as an argument is rejected. Password rules are in [sharing.md](sharing.md). `--revoke`, `--password`, `--password-stdin`, and `--remove-password` are valid only for `share`, and only one of them at a time. The CLI does not add a `presign` command.

`delete` asks for confirmation on a terminal and accepts `--yes` or `--force` to skip it. They mean the same thing on delete. `--force` on upload skips the check that file content matches the extension, and on project init overwrites an existing `factrove.json`. `--yes` on project init skips prompts and uses defaults. Without one of them, a non-interactive delete fails. Cancelling the prompt exits 1. Plain success prints `Deleted {id}.` JSON delete prints `{"deleted":true,"id":"…"}` because the HTTP response is empty.

`--output json|text` selects the format. `--json` is `--output json`. `--json` together with `--output text` is an error in either order. `--quiet` is accepted on every command except `configure`, is omitted from help, and does not hide output. `--profile` is accepted on every command and is listed on `configure --help`. `-v` and `--version` print the version field from the CLI package's own package.json and a newline, then exit 0. They do not read credentials or call the API. Top-level help lists them. `--help` still wins when both flags are present. Success exits 0. Failure exits 1. Errors go to stderr. In JSON mode the common error envelope goes to stderr. Local codes are `FILE_NOT_FOUND`, `INVALID_INPUT`, and `NETWORK_ERROR`. API errors pass through, including `Retry-After` on a throttled unlock. The process prints no framework startup log on stdout and closes the Nest application context.

`configure` writes the API key and the API URL for a profile. `--api-key` prompts when omitted. The command does not print the key. It writes `~/.factrove/credentials` and `~/.factrove/config` through a mode 0600 temporary file in the same directory and renames that file into place. When the destination is a symlink, the write follows the link and leaves the symlink in place. A symlink loop is `INVALID_INPUT`. Directories Factrove creates for those files are mode 0700. An existing parent directory keeps its mode. `FACTROVE_CONFIG_DIR`, `FACTROVE_SHARED_CREDENTIALS_FILE`, and `FACTROVE_CONFIG_FILE` override the paths. The success line and the terminal URL prompt print the API origin only. A URL with a username, a password, or a credential query parameter is rejected and is not saved.

There are no automatic upload retries. `get` calls the content endpoint once. `upload --artifactId` calls the replace endpoint once.

## Projects

`project list` prints `{id}  {name}` per project, followed by `  {repositoryProviderDomain}/{repositoryId}` when set, or `{ items }` in JSON. `project create <name> [--repo-domain <domain> --repo-id <slug>]` prints only the new id, or `{ project }` in JSON. `--repo-domain` and `--repo-id` must be supplied together; a duplicate repository pair in the organization is `409 PROJECT_CONFLICT`. `project rename <name|id> --name <new>` prints `Renamed {id}.`. `project set-repo <name|id> --repo-domain <domain> --repo-id <slug>` prints `Updated the repository for {id}.`, and `--clear-repo` clears both fields and prints `Cleared the repository for {id}.`. `project delete <name|id>` deletes the project and prints `Deleted {id}.` (`{"deleted":true,"id":"…"}` in JSON). The project's artifacts are kept but unlinked. A terminal asks `Delete project {name|id}?` and continues only for `y` or `yes`; anything else cancels. When stdin is not a terminal or `--json` is used, pass `--yes`. `project link <artifact-id> --project <name|id>` prints `Linked {artifact-id} to {project-id}.`; `project unlink <artifact-id>` prints `Unlinked {artifact-id}.`. Both print the updated `{ artifact }` in JSON. Project commands act in the caller's active organization.

`project init [--force] [--json] [--yes] [--name <name>] [--link <name|id>]` links the current git repository to a project and writes `factrove.json` at the repository root. It refuses to run outside a git repository. It reads the `origin` remote, or the only remote when there is no origin, and infers `repositoryProviderDomain` and `repositoryId` from the remote URL, accepting https, ssh, git, and scp-like remotes. A missing remote, or multiple remotes without `origin`, is `INVALID_INPUT`. If a project in the organization already matches that repository pair, init links directly to it. Otherwise, init considers only unlinked projects created by the caller. On a terminal it lists projects without repository fields and offers to link one of them (updating its repository fields) or create a new project using the repository's last path segment as the default name, which the user may accept or change (`--name` sets that default). If the caller identity lookup fails on a terminal, init offers only creation and creates only after the user chooses it. In non-interactive mode, `--link <name|id>` links an eligible unlinked project; UUID references are matched case-insensitively. Without `--link`, when eligible unlinked projects exist, init exits non-zero with an error listing them and pointing to `--link` or `--yes`, with a JSON error object on stdout in `--json` mode. A failed caller identity lookup when eligibility matters (non-interactive mode without `--yes` or `--link`, or with `--link`) exits non-zero without creating or updating anything; text mode prints the error on stderr and `--json` prints a JSON error object on stdout. `--yes` authorizes creating a new project with the default or `--name` name and can proceed without a successful lookup. An existing `factrove.json` fails unless `--force` is passed.

`factrove.json` contains only `projectId`, `repositoryProviderDomain`, and `repositoryId`; it has no secrets. Init prints `Wrote factrove.json (IDs only, no secrets). Commit it and open a PR so teammates and agents share this project link.` and returns the same guidance as `nextStep` in JSON. If git ignores `factrove.json`, init warns on stderr. The CLI resolves the repository root with `git rev-parse --show-toplevel` and reads `<git-root>/factrove.json`, so running from any subdirectory works. Outside a git repository it skips `factrove.json` completely and never walks up past a repository root.

The auto-attach and list default scoping are deliberate behavior changes for scripts run inside a linked repository. Automation and agents should pass explicit flags: `--project` or `--all` for `list`, and `--project` or `--no-project` for `upload`.

## Config precedence

The API origin is the first value that is set:

1. `--api-url` or `--endpoint-url`. Both flags are the same option. Different values are an error. `configure` stores the origin as `api_url`.
2. `FACTROVE_API_URL`.
3. `FACTROVE_ENDPOINT_URL`, only when `FACTROVE_API_URL` is unset.
4. `api_url` in the selected profile.
5. `endpoint_url` in that profile, when `api_url` is absent.
6. A URL from the dev env file, only for `pnpm factrove`.
7. `https://api.factrove.app`.

The profile name is `--profile`, then `FACTROVE_PROFILE`, then `default`. The API key is `FACTROVE_API_KEY`, then `factrove_api_key` in the selected profile. An explicit `--profile` skips `FACTROVE_API_KEY` and uses that profile's key.

`pnpm factrove` reads `apps/cli/.env`. `FACTROVE_CLI_ENV_FILE` selects a different file, and that name comes from the process environment. The file may set `FACTROVE_API_URL` and `FACTROVE_PROFILE` when those variables are unset. It does not set an API key, `FACTROVE_ENDPOINT_URL`, or config-path overrides. A URL from the file is used only when the process environment and the selected profile have no URL. The example sets `FACTROVE_API_URL` to `http://localhost:3001`. `node apps/cli/dist/main.js` and the published `factrove` and `ftrv` commands do not read that file. Without a URL from a flag, the environment, a profile, or that dev file, the origin is `https://api.factrove.app`.

## Differences from `aws s3`

Factrove stores an artifact id, a library name, access, a share link, the stored MIME type, and the current object key with its size. HTTP responses and the CLI omit the object key. There is no etag and no caller-supplied object metadata. New objects use `{artifactId}/{contentId}.html` or `{artifactId}/{contentId}.md`. Older HTML rows keep `{artifactId}.html`. The public filename is `{artifactId}.html` or `{artifactId}.md`. The name is a separate field. Upload accepts `.html`, `.htm`, `.md`, and `.markdown`. Before the request, a Markdown file that looks like an HTML document, or an HTML file with no tags, is rejected unless `--force` is set.

`aws s3` commands such as `cp`, `ls`, `rm`, `mv`, `sync`, `mb`, and `rb` are not Factrove commands. Factrove uses `list`, `rename`, and `delete` for those jobs. `aws s3api` commands such as `put-object` and `get-object` take a caller-supplied object key. The CLI addresses an artifact by id and has no `s3api` surface. It uploads a local HTML file, lists artifacts, and prints or downloads one artifact. It does not copy between two remote locations, and it does not read an upload from stdin.

`share` is the public-link command. An `aws s3 presign` URL is a temporary signed GET and has no password. A Factrove share lasts until `--revoke` and can take a password. The password flags stay on `share`.

`--endpoint-url` is the API origin, the same option as `--api-url`. It is not an S3 endpoint. The API's `S3_ENDPOINT` is server configuration and is not a CLI flag.

## Decisions

The key belongs to the organization it was created for. Configure stores that key. It does not choose an organization. Keys created before organization ownership stopped working and are created again in the web app.

Client packages never receive database, storage, or auth-secret credentials.

The CLI keeps repository linking in a committed `factrove.json` containing IDs only, never a path, bucket, or secret. `project init` is the only command that writes it.
