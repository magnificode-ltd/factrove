export const ARTIFACT_ID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

export type HelpCommand = "upload" | "get" | "share" | "list" | "rename" | "update" | "delete" | "project" | "configure";

export type CliFlagKind = "boolean" | "string" | "enum";

export type CliFlagSpec = {
  id: string;
  names: readonly string[];
  kind: CliFlagKind;
  values?: readonly string[];
  store: string;
  documented: boolean;
  description: string;
  appliesTo: readonly string[] | "*";
};

export type CliPositionalSpec = {
  name: string;
  required: boolean;
  description: string;
};

export type CliCommandSpec = {
  name: HelpCommand;
  summary: string;
  description: string;
  positionals: readonly CliPositionalSpec[];
  flags: readonly string[];
  helpText: string;
  docsSlug: string;
};

export const TOP_LEVEL_HELP = `Usage: factrove <command> [options]

Commands:
  upload <file>                    Upload an HTML or Markdown file as a new artifact and print its id.
  upload <file> --artifactId <id>  Replace the content of an existing artifact.
  list                             List your artifacts. --view org lists organization-shared ones.
  get <id>                         Print an artifact's stored content (or --format html|markdown).
  share <id>                       Create a public link. Add --password, --remove-password or --revoke.
  rename <id> --name <name>        Change the name shown in the library.
  update <id> --type <type>        Change an artifact's type.
  delete <id>                      Delete an artifact. --yes skips the confirmation.
  project                          Manage projects and link artifacts. Run \`factrove project --help\`.
  configure                        Save your API key and API URL.

Global options:
  --api-url <origin>   API origin (alias: --endpoint-url)
  --json               Print one JSON line (alias: --output json)
  -h, --help           Show help. Run \`factrove <command> --help\` for details.
  -v, --version        Print the CLI version.

Examples:
  factrove upload ./hey.html
  factrove upload ./notes.md
  factrove upload ./hey.html --name "X launch calendar"
  factrove upload ./hey.html --type tech_spec
  factrove upload ./hey.html --artifactId <artifact-id>
  factrove upload ./hey.html --project "Acme backend"
  factrove upload ./hey.html --no-project
  factrove list --json
  factrove list --type tech_spec
  factrove list --project "Acme backend"
  factrove list --all
  factrove get <artifact-id> --format markdown
  factrove share <artifact-id> --password
  factrove rename <artifact-id> --name "X launch calendar"
  factrove update <artifact-id> --type tech_spec
  factrove delete <artifact-id> --yes
  factrove project list
  factrove configure
`;

export const UPLOAD_HELP = `Usage: factrove upload <file> [--name <name>] [--artifactId <id>] [--access private|org_shared] [--type tech_spec|general] [--project <name|id> | --no-project] [--force] [--json]

Uploads an HTML or Markdown file. Without --artifactId it creates a new artifact
and prints only its id. With --artifactId it replaces that artifact's content and prints the same id.
--name sets the name shown in the library. Omit it and the name is the file name
without .html, .htm, .md, or .markdown. On replace, omit --name to keep the current name.
--type sets the artifact type. A new artifact defaults to general.
On replace, omit --type to keep the current type.
tech_spec is for specs, design docs, and plans a coding agent should read.
general is the default and is usually not that context.
--project links a new artifact to a project in your organization. A project
reference is a UUID or an exact project name (case-insensitive). Use the project
id when a name is ambiguous. --project cannot be used with --artifactId.
Inside a git repository with factrove.json at the repository root, a new upload
attaches that project automatically and defaults --type to tech_spec when --type
is omitted. --project overrides factrove.json. --no-project ignores factrove.json
and uploads without a project; it cannot be combined with --project or
--artifactId. Replacing content keeps the artifact's project link; use
\`factrove project unlink <artifact-id>\` to remove it. When factrove.json is
missing, the upload has no project and prints a hint to run
\`factrove project init\` to stderr, including with --json. If factrove.json
names a project you cannot access, upload fails for lack of permissions and
asks on a terminal whether to upload without a project; pass --no-project in
scripts or with --json.
Before upload, a Markdown file that starts like an HTML document, or an HTML file
with no HTML tags, stops with an error. --force skips that check.

Options:
  --name <name>                  Name shown in the library. One line, up to 120 characters.
  --artifactId <id>              Replace this artifact instead of creating a new one.
  --access <private|org_shared>  Who can see a new artifact (default: private).
  --type <tech_spec|general>     Artifact type (default: general; tech_spec with factrove.json). On replace, sets the type.
  --project <name|id>            Link a new artifact to this project (overrides factrove.json).
  --no-project                   Ignore factrove.json and upload without a project. Cannot combine with --project or --artifactId.
  --force                        Upload even when the content does not match the extension.
  --json                         Print one JSON line.
`;

export const GET_HELP = `Usage: factrove get <id> [--format html|markdown] [--json]

Prints an artifact's content. With no --format, prints the stored bytes:
HTML for an HTML artifact, Markdown for a Markdown artifact.
--format html prints stored HTML, or HTML rendered from stored Markdown.
--format markdown prints stored Markdown, or Markdown converted from stored HTML.

Options:
  --format <html|markdown>  Content to print. Omit it for the stored bytes.
  --json                    Print one JSON line.
`;

export const SHARE_HELP = `Usage: factrove share <id> [--password | --password-stdin | --remove-password | --revoke] [--json]

Creates a public link, or prints the existing one.

Options:
  --password         Prompt twice for a link password. Needs a terminal.
  --password-stdin   Read the link password from a pipe.
  --remove-password  Keep the link and remove its password.
  --revoke           Remove the public link and its password.
  --json             Print one JSON line.
`;

export const LIST_HELP = `Usage: factrove list [--view mine|org] [--type tech_spec|general] [--project <name|id> | --all] [--json]

Lists artifacts. The default is the caller's own artifacts. --view org lists
organization-shared artifacts in the caller's current organization.
--type limits the list to one artifact type. Omit it to list every type.
--project limits the list to artifacts linked to that project. A project
reference is a UUID or an exact project name (case-insensitive). Use the project
id when a name is ambiguous. --project works with --view and --type.
Inside a git repository with factrove.json at the repository root, list defaults
to that repository's project and prints the project name to stderr. Non-project
artifacts are filtered out. --project overrides factrove.json. --all ignores
factrove.json and lists across all projects without changing access; it cannot
be combined with --project. Scripts should pass --project or --all explicitly.
tech_spec is for specs, design docs, and plans a coding agent should fetch
as context. general is for other files, such as a note for QA or marketing,
and a coding agent should usually leave it out. Use --type tech_spec for that context.

Options:
  --view <mine|org>           Which artifacts to list (default: mine).
  --type <tech_spec|general>  Only artifacts of this type (default: every type).
  --project <name|id>         Only artifacts linked to this project (overrides factrove.json).
  --all                       Ignore factrove.json and list across all projects.
  --json                      Print one JSON line.
`;

export const RENAME_HELP = `Usage: factrove rename <id> --name <name> [--json]

Changes the name shown in the library. The stored HTML is left as it is.
Quote a name that contains spaces.

Options:
  --name <name>  Name shown in the library. One line, up to 120 characters.
  --json         Print one JSON line.
`;

export const UPDATE_HELP = `Usage: factrove update <id> --type <tech_spec|general> [--json]

Changes an artifact's type. The stored HTML, name, access, and any public
link stay as they are. tech_spec is for specs, design docs, and plans a
coding agent should read as context. general is for other HTML, such as a
note for QA or marketing, and is usually not agent context.

Options:
  --type <tech_spec|general>  Type to store.
  --json                      Print one JSON line.
`;

export const DELETE_HELP = `Usage: factrove delete <id> [--yes | --force] [--json]

Deletes an artifact, its stored HTML, and any public link. A terminal asks
for confirmation. --yes and --force skip that prompt.

Options:
  --yes    Delete without a confirmation prompt.
  --force  Same as --yes.
  --json   Print one JSON line.
`;

export const CONFIGURE_HELP = `Usage: factrove configure [--api-key <key>] [--api-url <origin>] [--profile <name>]

Saves an API key and API URL for a profile. The key belongs to the
organization it was created for. Keys created before that change stopped
working and must be created again at /account/api-keys.

Options:
  --api-key <key>     API key. A prompt keeps it out of shell history.
  --api-url <origin>  API origin (alias: --endpoint-url).
  --profile <name>    Credentials profile (default: default).
`;

export const PROJECT_HELP = `Usage: factrove project <subcommand> [options]

Manage projects in your organization and link artifacts to them.
A project reference is a UUID or an exact project name (case-insensitive).
A <name|id> value that is a UUID is treated as a project id.
Use the project id when a name matches no project or more than one project.

Subcommands:
  list [--json]                                                   List projects.
  create <name> [--repo-domain <domain> --repo-id <slug>] [--json] Create a project.
  init [--force] [--json] [--yes] [--name <name>] [--link <name|id>]  Link this git repository to a project.
  rename <name|id> --name <new> [--json]                         Rename a project.
  set-repo <name|id> --repo-domain <domain> --repo-id <slug> [--json]  Set a project's repository.
  set-repo <name|id> --clear-repo [--json]                       Clear a project's repository.
  delete <name|id> [--yes] [--json]                              Delete a project.
  link <artifact-id> --project <name|id> [--json]                Link an artifact to a project.
  unlink <artifact-id> [--json]                                  Unlink an artifact from its project.

Options:
  --repo-domain <domain>  Git host domain, such as github.com.
  --repo-id <slug>        Slash-separated repository path, such as acme/backend.
  --clear-repo            Clear both repository fields on set-repo.
  --project <name|id>     Project for upload, list, or project link.
  --name <name>           Project name for rename or init.
  --link <name|id>        On init, link an existing unlinked project created by you.
  --force                 On init, overwrite an existing factrove.json.
  --yes                   On delete, skip the confirmation prompt. On init, skip prompts and authorize creating a new project.
  --json                  Print one JSON line.
`;

export const APPROVED_HELP = {
  top: TOP_LEVEL_HELP,
  upload: UPLOAD_HELP,
  get: GET_HELP,
  share: SHARE_HELP,
  list: LIST_HELP,
  rename: RENAME_HELP,
  update: UPDATE_HELP,
  delete: DELETE_HELP,
  project: PROJECT_HELP,
  configure: CONFIGURE_HELP,
} as const;

export const cliFlags: readonly CliFlagSpec[] = [
  {
    id: "name",
    names: ["--name"],
    kind: "string",
    store: "name",
    documented: true,
    description:
      "Name shown in the library, the new name on project rename, or the project name on project init. One line, up to 120 characters.",
    appliesTo: ["upload", "rename", "project"],
  },
  {
    id: "artifactId",
    names: ["--artifactId"],
    kind: "string",
    store: "artifactId",
    documented: true,
    description: "Replace this artifact instead of creating a new one.",
    appliesTo: ["upload"],
  },
  {
    id: "access",
    names: ["--access"],
    kind: "enum",
    values: ["private", "org_shared"],
    store: "access",
    documented: true,
    description: "Who can see a new artifact (default: private).",
    appliesTo: ["upload"],
  },
  {
    id: "type",
    names: ["--type"],
    kind: "enum",
    values: ["tech_spec", "general"],
    store: "type",
    documented: true,
    description:
      "Artifact type. On upload, sets it (default: general). On list, filters to that type (default: every type). On update, sets it.",
    appliesTo: ["upload", "list", "update"],
  },
  {
    id: "format",
    names: ["--format"],
    kind: "enum",
    values: ["html", "markdown"],
    store: "format",
    documented: true,
    description: "Content to print. Omit it for the stored bytes.",
    appliesTo: ["get"],
  },
  {
    id: "view",
    names: ["--view"],
    kind: "enum",
    values: ["mine", "org"],
    store: "view",
    documented: true,
    description: "Which artifacts to list (default: mine).",
    appliesTo: ["list"],
  },
  {
    id: "project",
    names: ["--project"],
    kind: "string",
    store: "project",
    documented: true,
    description:
      "Project UUID or exact project name. On upload, links a new artifact to that project and overrides factrove.json. On list, filters to that project and overrides factrove.json. On project link, links the artifact to that project.",
    appliesTo: ["upload", "list", "project"],
  },
  {
    id: "link",
    names: ["--link"],
    kind: "string",
    store: "link",
    documented: true,
    description:
      "On project init, link an existing unlinked project created by you instead of creating a new project. Accepts a project UUID or exact project name. Refuses projects that already have repository fields or were not created by the caller.",
    appliesTo: ["project"],
  },
  {
    id: "noProject",
    names: ["--no-project"],
    kind: "boolean",
    store: "noProject",
    documented: true,
    description: "On upload, ignore factrove.json and upload without a project. Cannot be combined with --project or --artifactId; use factrove project unlink <artifact-id> to remove the project link.",
    appliesTo: ["upload"],
  },
  {
    id: "all",
    names: ["--all"],
    kind: "boolean",
    store: "all",
    documented: true,
    description: "On list, ignore factrove.json and list artifacts across all projects without changing access. Cannot be combined with --project.",
    appliesTo: ["list"],
  },
  {
    id: "repoDomain",
    names: ["--repo-domain"],
    kind: "string",
    store: "repositoryProviderDomain",
    documented: true,
    description:
      "Git host domain, without a scheme or path, such as github.com. Use with --repo-id on project create and project set-repo.",
    appliesTo: ["project"],
  },
  {
    id: "repoId",
    names: ["--repo-id"],
    kind: "string",
    store: "repositoryId",
    documented: true,
    description:
      "Slash-separated repository path, such as acme/backend. Use with --repo-domain on project create and project set-repo.",
    appliesTo: ["project"],
  },
  {
    id: "clearRepo",
    names: ["--clear-repo"],
    kind: "boolean",
    store: "clearRepository",
    documented: true,
    description: "Clear both repository fields on project set-repo.",
    appliesTo: ["project"],
  },
  {
    id: "yes",
    names: ["--yes"],
    kind: "boolean",
    store: "yes",
    documented: true,
    description: "On delete and project delete, skip the confirmation prompt. On project init, skip prompts and authorize creating a new project.",
    appliesTo: ["delete", "project"],
  },
  {
    id: "force",
    names: ["--force"],
    kind: "boolean",
    store: "force",
    documented: true,
    description:
      "On delete, skip the confirmation prompt. On upload, skip the content-versus-extension check. On project init, overwrite an existing factrove.json.",
    appliesTo: ["delete", "upload", "project"],
  },
  {
    id: "password",
    names: ["--password"],
    kind: "boolean",
    store: "password",
    documented: true,
    description: "Prompt twice for a link password. Needs a terminal.",
    appliesTo: ["share"],
  },
  {
    id: "passwordStdin",
    names: ["--password-stdin"],
    kind: "boolean",
    store: "password",
    documented: true,
    description: "Read the link password from a pipe.",
    appliesTo: ["share"],
  },
  {
    id: "removePassword",
    names: ["--remove-password"],
    kind: "boolean",
    store: "removePassword",
    documented: true,
    description: "Keep the link and remove its password.",
    appliesTo: ["share"],
  },
  {
    id: "revoke",
    names: ["--revoke"],
    kind: "boolean",
    store: "revoke",
    documented: true,
    description: "Remove the public link and its password.",
    appliesTo: ["share"],
  },
  {
    id: "json",
    names: ["--json"],
    kind: "boolean",
    store: "json",
    documented: true,
    description: "Print one JSON line (alias: --output json).",
    appliesTo: ["upload", "get", "share", "list", "rename", "update", "delete", "project"],
  },
  {
    id: "output",
    names: ["--output"],
    kind: "enum",
    values: ["json", "text"],
    store: "output",
    documented: true,
    description: "Print one JSON line when the value is json. --output text is the plain output.",
    appliesTo: ["upload", "get", "share", "list", "rename", "update", "delete", "project"],
  },
  {
    id: "apiUrl",
    names: ["--api-url", "--endpoint-url"],
    kind: "string",
    store: "apiUrl",
    documented: true,
    description: "API origin (alias: --endpoint-url).",
    appliesTo: "*",
  },
  {
    id: "apiKey",
    names: ["--api-key"],
    kind: "string",
    store: "apiKey",
    documented: true,
    description: "API key. A prompt keeps it out of shell history.",
    appliesTo: ["configure"],
  },
  {
    id: "profile",
    names: ["--profile"],
    kind: "string",
    store: "profile",
    documented: true,
    description: "Credentials profile (default: default). Accepted on every command. Help lists it on configure.",
    appliesTo: "*",
  },
  {
    id: "quiet",
    names: ["--quiet"],
    kind: "boolean",
    store: "quiet",
    documented: false,
    description:
      "Accepted on upload, get, share, list, rename, update, delete, and project. It does not hide their output. Help does not list it. configure rejects it.",
    appliesTo: ["upload", "get", "share", "list", "rename", "update", "delete", "project"],
  },
  {
    id: "help",
    names: ["-h", "--help"],
    kind: "boolean",
    store: "help",
    documented: true,
    description: "Show help.",
    appliesTo: "*",
  },
  {
    id: "version",
    names: ["-v", "--version"],
    kind: "boolean",
    store: "version",
    documented: true,
    description: "Print the CLI version.",
    appliesTo: "*",
  },
];

export const cliCommands: readonly CliCommandSpec[] = [
  {
    name: "upload",
    summary: "Upload an HTML or Markdown file as a new artifact and print its id.",
    description:
      "Without --artifactId it creates a new artifact and prints only its id. With --artifactId it replaces that artifact's content and prints the same id. --name sets the name shown in the library. Omit it and the name is the file name without .html, .htm, .md, or .markdown. On replace, omit --name to keep the current name. --type sets the artifact type. A new artifact defaults to general. On replace, omit --type to keep the current type. tech_spec is for specs, design docs, and plans a coding agent should read. general is usually not that context. --project links a new artifact to a project by UUID or exact project name. Inside a git repository with factrove.json at the repository root, a new upload links to that project automatically and defaults --type to tech_spec when omitted. --project overrides factrove.json; --no-project ignores it. --force skips the check that file content matches the extension.",
    positionals: [{ name: "file", required: true, description: "Local .html, .htm, .md, or .markdown file." }],
    flags: ["name", "artifactId", "access", "type", "project", "noProject", "force", "json", "output", "apiUrl", "profile"],
    helpText: UPLOAD_HELP,
    docsSlug: "upload",
  },
  {
    name: "get",
    summary: "Print an artifact's stored content (or --format html|markdown).",
    description: "Prints an artifact's stored content when --format is omitted. --format html or markdown selects that representation.",
    positionals: [{ name: "id", required: true, description: "Artifact UUID." }],
    flags: ["format", "json", "output", "apiUrl", "profile"],
    helpText: GET_HELP,
    docsSlug: "get",
  },
  {
    name: "share",
    summary: "Create a public link. Add --password, --remove-password or --revoke.",
    description: "Creates a public link, or prints the existing one.",
    positionals: [{ name: "id", required: true, description: "Artifact UUID." }],
    flags: ["password", "passwordStdin", "removePassword", "revoke", "json", "output", "apiUrl", "profile"],
    helpText: SHARE_HELP,
    docsSlug: "share",
  },
  {
    name: "list",
    summary: "List your artifacts. --view org lists organization-shared ones.",
    description:
      "Lists artifacts. The default is the caller's own artifacts. --view org lists organization-shared artifacts in the caller's current organization. --type limits the list to one artifact type. Omit it to list every type. --project limits the list to artifacts linked to that project and works with --view and --type. Inside a git repository with factrove.json at the repository root, list defaults to that repository's project. --project overrides factrove.json and --all ignores it without changing access. tech_spec is for specs, design docs, and plans a coding agent should fetch as context. general is usually not that context. Use --type tech_spec for that context.",
    positionals: [],
    flags: ["view", "type", "project", "all", "json", "output", "apiUrl", "profile"],
    helpText: LIST_HELP,
    docsSlug: "list",
  },
  {
    name: "rename",
    summary: "Change the name shown in the library.",
    description: "Changes the name shown in the library. The stored HTML is left as it is. Quote a name that contains spaces.",
    positionals: [{ name: "id", required: true, description: "Artifact UUID." }],
    flags: ["name", "json", "output", "apiUrl", "profile"],
    helpText: RENAME_HELP,
    docsSlug: "rename",
  },
  {
    name: "update",
    summary: "Change an artifact's type.",
    description:
      "Changes an artifact's type. The stored HTML, name, access, and any public link stay as they are. tech_spec is for specs, design docs, and plans a coding agent should read as context. general is for other HTML, such as a note for QA or marketing, and is usually not agent context.",
    positionals: [{ name: "id", required: true, description: "Artifact UUID." }],
    flags: ["type", "json", "output", "apiUrl", "profile"],
    helpText: UPDATE_HELP,
    docsSlug: "update",
  },
  {
    name: "delete",
    summary: "Delete an artifact. --yes skips the confirmation.",
    description:
      "Deletes an artifact, its stored HTML, and any public link. A terminal asks for confirmation. --yes and --force skip that prompt.",
    positionals: [{ name: "id", required: true, description: "Artifact UUID." }],
    flags: ["yes", "force", "json", "output", "apiUrl", "profile"],
    helpText: DELETE_HELP,
    docsSlug: "delete",
  },
  {
    name: "project",
    summary: "Manage projects and link artifacts to them.",
    description:
      "Lists, creates, initializes, renames, sets a repository on, and deletes projects in the caller's active organization. Links artifacts to projects and unlinks them. Project init links the current git repository to a project and writes factrove.json at the repository root. A project reference is a UUID or an exact project name (case-insensitive); use the project id when a name matches no project or more than one project.",
    positionals: [{ name: "subcommand", required: true, description: "list, init, create, rename, set-repo, delete, link, or unlink." }],
    flags: ["name", "project", "link", "repoDomain", "repoId", "clearRepo", "yes", "force", "json", "output", "apiUrl", "profile"],
    helpText: PROJECT_HELP,
    docsSlug: "project",
  },
  {
    name: "configure",
    summary: "Save your API key and API URL.",
    description: "Saves an API key and API URL for a profile.",
    positionals: [],
    flags: ["apiKey", "apiUrl", "profile"],
    helpText: CONFIGURE_HELP,
    docsSlug: "configure",
  },
];

const artifactTypeVersionNote =
  "`--type` and `factrove update` require factrove 0.1.1 or later. factrove 0.1.0 has no `update` command and rejects `--type`. Check a global install with `npm list -g factrove`, then upgrade with `npm i -g factrove@latest`.";

const storedMarkdownVersionNote =
  "Stored Markdown requires factrove 0.1.2 or later. factrove 0.1.1 and earlier cannot upload `.md` or `.markdown` files, and they fail when a Markdown artifact is listed or fetched. Check a global install with `npm list -g factrove`, then upgrade with `npm i -g factrove@latest`.";

export const cliReferenceNotes: Record<string, string> = {
  help: [
    artifactTypeVersionNote,
    "",
    storedMarkdownVersionNote,
    "",
    "## Where to go",
    "",
    "Each command page repeats that command's help text, then lists every flag the command accepts. Help text omits `--api-url`, `--endpoint-url`, `--output`, and `--profile`.",
    "",
    "Install and build steps are in [CLI overview](/cli-reference/overview). Precedence and a copyable workflow are in [CLI](/guides/cli).",
  ].join("\n"),
  upload: [
    "## Behavior",
    "",
    artifactTypeVersionNote,
    "",
    storedMarkdownVersionNote,
    "",
    "Plain success prints only the new id. `--json` prints one `{ artifact }` line, including `type` and `storedFormat`.",
    "",
    "`--type tech_spec` or `--type general` sets the artifact type. A new artifact defaults to `general` when `--type` is omitted. `tech_spec` is for specs, design docs, and implementation plans a coding agent should retrieve as context. `general` is usually not that context, such as a document for a QA or marketing person. `--artifactId` replaces content and prints the same id. Pass `--type` with `--artifactId` to set the type in that replace. Omit `--type` and the current type stays. The API keeps the current access and any share token. `--access` with `--artifactId` is rejected before a request is sent. Only the owner can replace. Anyone else gets `404 ARTIFACT_NOT_FOUND`.",
    "",
    "`--project <name|id>` links a new artifact to a project in the caller's active organization. A project reference is a UUID or an exact project name (case-insensitive). Use the project id when a name matches no project or more than one project. `--project` cannot be combined with `--artifactId`; use `factrove project link` to change an existing artifact's project. `--no-project` cannot be combined with `--project` or `--artifactId`; use `factrove project unlink <artifact-id>` to remove an existing artifact's project link.",
    "",
    "Inside a git repository with `factrove.json` at the repository root, a new upload attaches that project automatically and defaults `--type` to `tech_spec` when `--type` is omitted. The CLI finds the file from any subdirectory by resolving the git root; outside a git repository it skips `factrove.json` completely. `--project` overrides `factrove.json` and does not apply the `tech_spec` default. `--no-project` ignores `factrove.json` and uploads without a project. When `factrove.json` is missing inside a git repository, upload runs unlinked and prints a hint to run `factrove project init` to stderr, including with `--json`; stdout stays a JSON line. An invalid or unreadable `factrove.json` fails with `INVALID_INPUT` and its path. If `factrove.json` names a project the caller cannot access, upload fails for lack of permissions and asks on a terminal whether to upload without a project; with `--json` or non-terminal stdin it fails and points to `--no-project`. This auto-attach and `tech_spec` default are behavior changes for scripts run inside a linked repository; pass `--project` or `--no-project` explicitly.",
    "",
    "The file must be non-empty UTF-8 `.html`, `.htm`, `.md`, or `.markdown` and at most 10,485,760 bytes. The extension chooses the stored format. Before the request, a Markdown file that looks like a full HTML document, or an HTML file with no HTML tags, is rejected. `--force` skips that check. The API does not. `--access org_shared` requires a current organization membership. Signup does not create one. Name it in the web app after you sign in. See [Concepts](/concepts#organization-membership).",
    "",
    "Another replace of the same revision returns `409 CONTENT_CONFLICT`. A replace can return `500` after the new object is already committed. GET the artifact before retrying. Replacement does not keep version history and normally deletes the previous object.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Upload an HTML or Markdown file](/api-reference/artifacts/upload-an-html-or-markdown-file)",
    "- [Replace an artifact's stored content](/api-reference/artifacts/replace-an-artifacts-stored-content)",
  ].join("\n"),
  get: [
    "## Behavior",
    "",
    storedMarkdownVersionNote,
    "",
    "Plain success prints the content bytes. `--json` prints one line with `format`, `mediaType`, and `content`.",
    "",
    "With no `--format`, `get` prints the stored bytes. `--format markdown` on an HTML artifact asks the API to convert the stored HTML. That Markdown is not saved. The converter does not run JavaScript. It drops scripts, styles, SVG, MathML, and several other elements, and it cannot preserve layout or content that JavaScript would have generated. `--format html` on a Markdown artifact asks the API to render sanitized HTML. `--format markdown` on a Markdown artifact prints the stored source. Limits are 10,485,760 input bytes, 16 MiB of output, and five seconds. Failures use `413 CONTENT_TOO_LARGE`, `422 CONTENT_TOO_COMPLEX`, `503 CONVERSION_UNAVAILABLE`, and `503 RENDER_UNAVAILABLE`. See [Concepts](/concepts#markdown-conversion) and [Concepts](/concepts#stored-markdown).",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Download artifact content](/api-reference/artifacts/download-artifact-content)",
  ].join("\n"),
  share: [
    "## Behavior",
    "",
    "Plain success prints the public URL and then a status line that says whether the link is password protected. `--json` prints one `{ share }` line. Upload is the command that prints only an id.",
    "",
    "`--password` prompts twice and needs a terminal. `--password-stdin` reads a pipe and removes one trailing newline. An agent can run `printf '%s' \"$LINK_PASSWORD\" | factrove share \"$artifact_id\" --password-stdin`.",
    "",
    "`--revoke` removes the link and its password. Sharing again without a password creates an unprotected link. Pass the password again to keep protection. See [Sharing links](/guides/sharing-links#lockout-recovery).",
    "",
    "## Related",
    "",
    "- [Sharing links](/guides/sharing-links)",
    "- [Create or update a public share](/api-reference/shares/create-or-update-a-public-share)",
  ].join("\n"),
  list: [
    "## Behavior",
    "",
    artifactTypeVersionNote,
    "",
    storedMarkdownVersionNote,
    "",
    "Plain success prints one line per artifact: id, type (`tech_spec` or `general`), stored format (`html` or `markdown`), access (`private` or `org_shared`), then the library name. factrove 0.1.1 printed id, type, access, and name, without the stored format. A null name uses the public filename `{id}.html` or `{id}.md`. An empty list prints nothing. `--json` prints one `{ items }` line. Each item includes `type` and `storedFormat`.",
    "",
    "`--view mine` is the default and lists artifacts the caller created. `--view org` lists organization-shared artifacts in the caller's current organization. With no current organization that list is empty. `--type tech_spec` or `--type general` keeps only that type. Omit `--type` to list every type. A coding agent should fetch `tech_spec` artifacts as context and run `list --type tech_spec`. `tech_spec` is for specs, design docs, and implementation plans. `general` is usually not that context, such as a document for a QA or marketing person, and a coding agent should usually leave it out.",
    "",
    "`--project <name|id>` limits the list to artifacts linked to that project and works together with `--view` and `--type`. Inside a git repository with `factrove.json` at the repository root, `list` defaults to that repository's project, filters out artifacts not linked to it, and prints `Project: NAME (from factrove.json); use --all to search across projects` and `Non-project artifacts were filtered out.` to stderr, even when the list is empty. `--json` keeps stdout clean and follows the same selection rules without the stderr notice. `--project` overrides `factrove.json`. `--all` ignores `factrove.json` and lists across all projects without changing access; it cannot be combined with `--project`. Outside a git repository, `list` stays unscoped. If the project named by `factrove.json` is inaccessible, `list` fails with `PROJECT_NOT_FOUND` or `FORBIDDEN` and suggests `--all`. `--all` removes only the project restriction and never expands access. This default scoping is a behavior change for scripts run inside a linked repository; pass `--project` or `--all` explicitly.",
    "",
    "The CLI does not keep a local index. List reads the API.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [List artifacts for the caller](/api-reference/artifacts/list-artifacts-for-the-caller)",
  ].join("\n"),
  rename: [
    "## Behavior",
    "",
    "Plain success prints `Renamed {id}.` `--json` prints one `{ artifact }` line. The stored HTML, access, and any public link stay as they are. There is no way to clear a name.",
    "",
    "`--name` uses the same one-line, 120-character rule as upload. Only the owner can rename. Anyone else gets `404 ARTIFACT_NOT_FOUND`, including an organization admin.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Rename an artifact](/api-reference/artifacts/rename-an-artifact)",
  ].join("\n"),
  update: [
    "## Behavior",
    "",
    artifactTypeVersionNote,
    "",
    "Plain success prints `Updated the type for {id}.` `--json` prints one `{ artifact }` line. The stored HTML, name, access, and any public link stay as they are.",
    "",
    "`tech_spec` is HTML a coding agent should retrieve as context: specs, design docs, and implementation plans. `general` is the default and is usually not that context, such as a document for a QA or marketing person about a feature. Only the owner can change the type. Anyone else gets `404 ARTIFACT_NOT_FOUND`, including an organization admin.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Change an artifact's type](/api-reference/artifacts/change-an-artifacts-type)",
  ].join("\n"),
  delete: [
    "## Behavior",
    "",
    "Plain success prints `Deleted {id}.` `--json` prints one line, `{\"deleted\":true,\"id\":\"…\"}`. The API response itself is empty.",
    "",
    "A terminal asks `Delete artifact {id}?` and continues only for `y` or `yes`. Anything else cancels. When stdin is not a terminal, pass `--yes` or `--force`. Those two flags do the same thing.",
    "",
    "Delete removes the artifact row and the current HTML object. A public link stops working. The CLI does not keep a local index such as `factrove.md`, so there is no local file to update. Only the owner can delete. Anyone else gets `404 ARTIFACT_NOT_FOUND`, including an organization admin. A storage failure keeps the artifact row. The stored HTML may already be gone, so retry the delete. If concurrent replaces prevent deletion after eight attempts, the API returns `409 CONTENT_CONFLICT`. Retry the delete.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Delete an artifact](/api-reference/artifacts/delete-an-artifact)",
  ].join("\n"),
  project: [
    "## Behavior",
    "",
    "`factrove project list` prints projects in the caller's active organization as `{id}  {name}`, followed by `  {repositoryProviderDomain}/{repositoryId}` when the project has a repository. `--json` prints one `{ items }` line. Projects are owned by the caller's active organization.",
    "",
    "`factrove project create <name> [--repo-domain <domain> --repo-id <slug>]` creates a project and prints only its id. `--json` prints one `{ project }` line. `--repo-domain` and `--repo-id` must be supplied together; the domain is a hostname such as `github.com` and the repository id is a slash-separated path such as `acme/backend`. Linked repositories are unique per organization; a duplicate pair is `409 PROJECT_CONFLICT`.",
    "",
    "`factrove project rename <name|id> --name <new>` prints `Renamed {id}.`. `factrove project set-repo <name|id> --repo-domain <domain> --repo-id <slug>` prints `Updated the repository for {id}.`; `--clear-repo` clears both fields and prints `Cleared the repository for {id}.`. `factrove project delete <name|id>` deletes the project and prints `Deleted {id}.`; its artifacts are kept but unlinked. A terminal asks `Delete project {name|id}?` and continues only for `y` or `yes`; anything else cancels. When stdin is not a terminal or `--json` is used, pass `--yes`. JSON mode prints the returned `{ project }` envelope for create, rename, and set-repo, and `{\"deleted\":true,\"id\":\"…\"}` for delete.",
    "",
    "`factrove project link <artifact-id> --project <name|id>` links an artifact to a project and prints `Linked {artifact-id} to {project-id}.` `factrove project unlink <artifact-id>` removes the link and prints `Unlinked {artifact-id}.`. Both print the updated `{ artifact }` envelope in JSON. A project reference is a UUID or an exact project name (case-insensitive); use the project id when a name matches no project or more than one project.",
    "",
    "`factrove project init [--force] [--json] [--yes] [--name <name>] [--link <name|id>]` links the current git repository to a project and writes `factrove.json` at the repository root. It must run inside a git repository. It reads the `origin` remote, or the only remote when there is no origin, and infers `repositoryProviderDomain` (such as `github.com`, `gitlab.com`, or a self-hosted domain) and `repositoryId` (such as `acme/acme-backend`). A missing remote, or multiple remotes without `origin`, is `INVALID_INPUT`. If a project in the organization already has that repository pair, init links directly to it, regardless of who created it.",
    "",
    "Otherwise, init considers only unlinked projects created by the caller, because only a project's creator can set its repository fields. In a terminal init offers to link one of those projects or create a new one. Choosing an existing project updates its repository fields. Creating a project uses the repository's last path segment (for example `acme-backend`) as the default name and lets the user accept or change it; `--name` sets that default. If the caller identity cannot be determined, init offers only creation. If no eligible unlinked project exists, init creates a new project without prompting.",
    "",
    "In non-interactive mode (piped stdin, `--json`, or `--yes`), pass `--link <name|id>` to link one of the eligible unlinked projects. `--link` refuses a project that already has repository fields or was not created by the caller. Without `--link`, when eligible unlinked projects exist, init creates nothing and exits non-zero with an error listing those projects and pointing to `--link <name|id>` or `--yes`. With `--json`, that error is a JSON line on stdout with `error` and a `projects` array of `{id, name}` candidates. `--yes` authorizes creating a new project with the default or `--name` name even when eligible unlinked projects exist. An existing `factrove.json` makes init fail unless `--force` is passed.",
    "",
    "`factrove.json` contains only `projectId`, `repositoryProviderDomain`, and `repositoryId`. It has no secrets. Commit it at the repository root so teammates and agents share the project link. After writing it, init prints `Wrote factrove.json (IDs only, no secrets). Commit it and open a PR so teammates and agents share this project link.` In JSON mode the same guidance is the `nextStep` field. If git ignores `factrove.json`, init warns on stderr and tells the user to update `.gitignore`.",
    "",
    "Inside a git repository with `factrove.json` at the root, `upload` attaches its project automatically and defaults `--type` to `tech_spec` when `--type` is omitted, and `list` defaults to that project. The file is found from any subdirectory through `git rev-parse --show-toplevel`; outside a git repository the CLI skips it completely. `--project` overrides the file, `--all` ignores it for `list` without changing access, and `--no-project` skips it for `upload`. Scripts and agents should pass `--project` or `--all` explicitly for `list`, and `--project` or `--no-project` explicitly for `upload`, so a repository link does not change their behavior.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
  ].join("\n"),
  configure: [
    "## Behavior",
    "",
    "The command writes `~/.factrove/credentials` and `~/.factrove/config` mode 0600 and does not print the key. The success line prints the API origin only. On a terminal, the URL prompt shows that same origin, so a username, password, path, or query in the suggested URL is not printed. A URL with a username, a password, or a query parameter that carries a token, password, or API key is rejected and is not saved. On a terminal, `--api-key` prompts when it is omitted. When stdin is not a terminal, configure does not prompt. Pass `--api-key` for a headless shell, a script, or an agent.",
    "",
    "The key belongs to the organization it was created for. A configured key is that organization. There is no organization flag. Keys created before organization ownership stopped working and must be created again.",
    "",
    "Create the key in the web app at `/account/api-keys`, or follow [Create an API key from a session](/api-reference/overview#create-an-api-key-from-a-session). Key management uses the session cookie and an allowed `Origin`. It rejects `Authorization`. The active organization owns the new key. An organization id in the request is ignored. A new key expires in 90 days unless `expiresIn` is `2592000` (30 days), `7776000` (90 days), `31536000` (365 days), or `null`. A key that already exists keeps its expiry. Requests that send the key are limited per key. The default is 600 per minute on each API process, set with `API_KEY_RATE_LIMIT_PER_MINUTE`. Past that limit the API returns `429` with `Retry-After`. A browser session is not counted.",
    "",
    "Precedence for later commands is in [CLI](/guides/cli). When a command cannot reach the API, see [Troubleshooting](/guides/troubleshooting).",
  ].join("\n"),
};

export function helpPage(command: HelpCommand | null = null): string {
  if (command === null) {
    return TOP_LEVEL_HELP;
  }
  const spec = cliCommands.find((entry) => entry.name === command);
  if (spec === undefined) {
    return TOP_LEVEL_HELP;
  }
  return spec.helpText;
}

export function flagLabel(flag: CliFlagSpec): string {
  const names = flag.names.join(", ");
  if (flag.kind === "enum" && flag.values) {
    return `${names} <${flag.values.join("|")}>`;
  }
  if (flag.kind === "string") {
    const value = flag.store === "apiUrl"
      ? "origin"
      : flag.store === "apiKey"
        ? "key"
        : flag.store === "artifactId"
          ? "id"
          : flag.store === "project" || flag.store === "link"
            ? "name|id"
            : flag.store === "repositoryProviderDomain"
              ? "domain"
              : flag.store === "repositoryId"
                ? "slug"
                : "name";
    return `${names} <${value}>`;
  }
  return names || flag.id;
}
