export const ARTIFACT_ID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

export type HelpCommand =
  | "upload"
  | "get"
  | "share"
  | "list"
  | "rename"
  | "update"
  | "move"
  | "delete"
  | "folder"
  | "folder create"
  | "folder list"
  | "folder rename"
  | "folder move"
  | "folder delete"
  | "configure";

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
  move <id> --folder <id>|root     Move an artifact into a folder, or back to the root.
  delete <id>                      Delete an artifact. --yes skips the confirmation.
  folder                           Create, list, rename, move, and delete folders.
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
  factrove list --json
  factrove list --type tech_spec
  factrove get <artifact-id> --format markdown
  factrove share <artifact-id> --password
  factrove rename <artifact-id> --name "X launch calendar"
  factrove update <artifact-id> --type tech_spec
  factrove move <artifact-id> --folder <folder-id>
  factrove list --folder root
  factrove folder create "Launch plans"
  factrove folder list
  factrove delete <artifact-id> --yes
  factrove configure
`;

export const UPLOAD_HELP = `Usage: factrove upload <file> [--name <name>] [--artifactId <id>] [--access private|org_shared] [--type tech_spec|general] [--folder <id>] [--force] [--json]

Uploads an HTML or Markdown file. Without --artifactId it creates a new artifact
and prints only its id. With --artifactId it replaces that artifact's content and prints the same id.
--name sets the name shown in the library. Omit it and the name is the file name
without .html, .htm, .md, or .markdown. On replace, omit --name to keep the current name.
--type sets the artifact type. A new artifact defaults to general.
On replace, omit --type to keep the current type.
tech_spec is for specs, design docs, and plans a coding agent should read.
general is the default and is usually not that context.
--folder files a new artifact in that folder. Omit it, or pass --folder root, to leave
the artifact at the root. --folder cannot be used with --artifactId.
Before upload, a Markdown file that starts like an HTML document, or an HTML file
with no HTML tags, stops with an error. --force skips that check.

Options:
  --name <name>                  Name shown in the library. One line, up to 120 characters.
  --artifactId <id>              Replace this artifact instead of creating a new one.
  --access <private|org_shared>  Who can see a new artifact (default: private).
  --type <tech_spec|general>     Artifact type (default: general). On replace, sets the type.
  --folder <id>                  Folder for a new artifact. root leaves it at the root.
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

export const LIST_HELP = `Usage: factrove list [--view mine|org] [--type tech_spec|general] [--folder <id>|root] [--json]

Lists artifacts. The default is the caller's own artifacts. --view org lists
organization-shared artifacts in the caller's current organization.
--type limits the list to one artifact type. Omit it to list every type.
tech_spec is for specs, design docs, and plans a coding agent should fetch
as context. general is for other files, such as a note for QA or marketing,
and a coding agent should usually leave it out. Use --type tech_spec for that context.
Omit --folder to list every matching artifact. --folder <id> lists one folder.
--folder root lists artifacts at the root. Each line shows the id, type, stored
format, access, folder id or root, then the name.

Options:
  --view <mine|org>           Which artifacts to list (default: mine).
  --type <tech_spec|general>  Only artifacts of this type (default: every type).
  --folder <id|root>          One folder, or root. Omit it for a flat list.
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

export const MOVE_HELP = `Usage: factrove move <id> --folder <id>|root [--json]

Moves an artifact into a folder, or to the root with --folder root.
The stored file, name, type, access, and any public link stay as they are.

Options:
  --folder <id|root>  Destination folder, or root.
  --json              Print one JSON line.
`;

export const FOLDER_HELP = `Usage: factrove folder <command> [options]

Commands:
  create <name>                  Create a folder and print its id. Default access is private.
  list                           Print folders as a tree with ids.
  rename <id> --name <name>      Change a folder's name.
  move <id> --parent <id>|root   Move a folder under a parent, or to the root.
  delete <id>                    Delete an empty folder. --yes skips the confirmation.

Run \`factrove folder <command> --help\` for that command.

Examples:
  factrove folder create "Launch plans"
  factrove folder create "Q1" --parent <folder-id>
  factrove folder list
  factrove folder rename <folder-id> --name "Launch"
  factrove folder move <folder-id> --parent root
  factrove folder delete <folder-id> --yes
`;

export const FOLDER_CREATE_HELP = `Usage: factrove folder create <name> [--parent <id>] [--access private|org_shared] [--json]

Creates a folder and prints its id. The default access is private.
Omit --parent to create the folder at the root. --parent root does the same.
--access org_shared creates a folder the organization can see.
A folder can be nested at most 5 levels deep, and only under a folder with the same access.

Options:
  --parent <id>                  Parent folder. Omit it, or pass root, for the root.
  --access <private|org_shared>  Who can see the folder (default: private).
  --json                         Print one JSON line.
`;

export const FOLDER_LIST_HELP = `Usage: factrove folder list [--view mine|org] [--json]

Prints folders as a tree. Each line is indented by depth and shows the id,
access, and name. Siblings are ordered by name. --view mine is the default.
--view org lists organization-shared folders. --json prints one { items } line
instead of the tree.

Options:
  --view <mine|org>  Which folders to list (default: mine).
  --json             Print one JSON line.
`;

export const FOLDER_RENAME_HELP = `Usage: factrove folder rename <id> --name <name> [--json]

Changes a folder's name. Quote a name that contains spaces.

Options:
  --name <name>  Folder name. One line, up to 120 characters.
  --json         Print one JSON line.
`;

export const FOLDER_MOVE_HELP = `Usage: factrove folder move <id> --parent <id>|root [--json]

Moves a folder under another folder, or to the root with --parent root.
The folder keeps its access. A folder cannot be moved into itself.

Options:
  --parent <id|root>  Parent folder, or root.
  --json              Print one JSON line.
`;

export const FOLDER_DELETE_HELP = `Usage: factrove folder delete <id> [--yes] [--json]

Deletes an empty folder. A terminal asks for confirmation. --yes skips that
prompt. A folder that still contains a folder or an artifact is left in place.

Options:
  --yes   Delete without a confirmation prompt.
  --json  Print one JSON line.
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

export const APPROVED_HELP = {
  top: TOP_LEVEL_HELP,
  upload: UPLOAD_HELP,
  get: GET_HELP,
  share: SHARE_HELP,
  list: LIST_HELP,
  rename: RENAME_HELP,
  update: UPDATE_HELP,
  move: MOVE_HELP,
  delete: DELETE_HELP,
  folder: FOLDER_HELP,
  configure: CONFIGURE_HELP,
} as const;

export const cliFlags: readonly CliFlagSpec[] = [
  {
    id: "name",
    names: ["--name"],
    kind: "string",
    store: "name",
    documented: true,
    description: "Name shown in the library, or the new folder name for folder rename. One line, up to 120 characters.",
    appliesTo: ["upload", "rename", "folder"],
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
    description: "Who can see a new artifact or folder (default: private).",
    appliesTo: ["upload", "folder"],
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
    description: "Which artifacts or folders to list (default: mine).",
    appliesTo: ["list", "folder"],
  },
  {
    id: "folder",
    names: ["--folder"],
    kind: "string",
    store: "folder",
    documented: true,
    description: "Folder id, or root. On upload, files a new artifact. On list, limits the list. On move, sets the destination.",
    appliesTo: ["upload", "list", "move"],
  },
  {
    id: "parent",
    names: ["--parent"],
    kind: "string",
    store: "parent",
    documented: true,
    description: "Parent folder id, or root. folder create places the new folder there. folder move requires it.",
    appliesTo: ["folder"],
  },
  {
    id: "yes",
    names: ["--yes"],
    kind: "boolean",
    store: "yes",
    documented: true,
    description: "Delete without a confirmation prompt.",
    appliesTo: ["delete", "folder"],
  },
  {
    id: "force",
    names: ["--force"],
    kind: "boolean",
    store: "force",
    documented: true,
    description: "On delete, skip the confirmation prompt. On upload, skip the content-versus-extension check.",
    appliesTo: ["delete", "upload"],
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
    appliesTo: ["upload", "get", "share", "list", "rename", "update", "move", "delete", "folder"],
  },
  {
    id: "output",
    names: ["--output"],
    kind: "enum",
    values: ["json", "text"],
    store: "output",
    documented: true,
    description: "Print one JSON line when the value is json. --output text is the plain output.",
    appliesTo: ["upload", "get", "share", "list", "rename", "update", "move", "delete", "folder"],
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
      "Accepted on upload, get, share, list, rename, update, move, delete, and folder. It does not hide their output. Help does not list it. configure rejects it.",
    appliesTo: ["upload", "get", "share", "list", "rename", "update", "move", "delete", "folder"],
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
      "Without --artifactId it creates a new artifact and prints only its id. With --artifactId it replaces that artifact's content and prints the same id. --name sets the name shown in the library. Omit it and the name is the file name without .html, .htm, .md, or .markdown. On replace, omit --name to keep the current name. --type sets the artifact type. A new artifact defaults to general. On replace, omit --type to keep the current type. tech_spec is for specs, design docs, and plans a coding agent should read. general is usually not that context. --folder files a new artifact in that folder. Omit it to leave the artifact at the root. --force skips the check that file content matches the extension.",
    positionals: [{ name: "file", required: true, description: "Local .html, .htm, .md, or .markdown file." }],
    flags: ["name", "artifactId", "access", "type", "folder", "force", "json", "output", "apiUrl", "profile"],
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
    summary: "List your artifacts. --folder limits the list. --view org lists organization-shared ones.",
    description:
      "Lists artifacts. The default is the caller's own artifacts. --view org lists organization-shared artifacts in the caller's current organization. --type limits the list to one artifact type. Omit it to list every type. Omit --folder for a flat list. --folder root or a folder id limits that list. tech_spec is for specs, design docs, and plans a coding agent should fetch as context. general is usually not that context. Use --type tech_spec for that context.",
    positionals: [],
    flags: ["view", "type", "folder", "json", "output", "apiUrl", "profile"],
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
    name: "move",
    summary: "Move an artifact into a folder, or back to the root.",
    description:
      "Moves an artifact into a folder, or to the root with --folder root. The stored file, name, type, access, and any public link stay as they are.",
    positionals: [{ name: "id", required: true, description: "Artifact UUID." }],
    flags: ["folder", "json", "output", "apiUrl", "profile"],
    helpText: MOVE_HELP,
    docsSlug: "move",
  },
  {
    name: "folder",
    summary: "Create, list, rename, move, and delete folders.",
    description:
      "Folders group artifacts. create prints the new id. list prints a tree. rename, move, and delete change one folder. delete asks for confirmation unless --yes is set, and a folder that still holds a folder or an artifact is left in place.",
    positionals: [{ name: "command", required: true, description: "create, list, rename, move, or delete." }],
    flags: ["parent", "access", "view", "name", "yes", "json", "output", "apiUrl", "profile"],
    helpText: FOLDER_HELP,
    docsSlug: "folder",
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
    "`--type tech_spec` or `--type general` sets the artifact type. A new artifact defaults to `general` when `--type` is omitted. `tech_spec` is for specs, design docs, and implementation plans a coding agent should retrieve as context. `general` is usually not that context, such as a document for a QA or marketing person. `--folder <id>` files a new artifact in that folder. Omit `--folder`, or pass `--folder root`, and the artifact stays at the root. `--folder` with `--artifactId` is rejected before a request is sent. Replacing content keeps the current folder. `--artifactId` replaces content and prints the same id. Pass `--type` with `--artifactId` to set the type in that replace. Omit `--type` and the current type stays. The API keeps the current access and any share token. `--access` with `--artifactId` is rejected before a request is sent. Only the owner can replace. Anyone else gets `404 ARTIFACT_NOT_FOUND`.",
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
    "Plain success prints one line per artifact: id, type (`tech_spec` or `general`), stored format (`html` or `markdown`), access (`private` or `org_shared`), folder id or `root`, then the library name. factrove 0.1.1 printed id, type, access, and name, without the stored format. A null name uses the public filename `{id}.html` or `{id}.md`. A null folder prints `root`. An empty list prints nothing. `--json` prints one `{ items }` line. Each item includes `type`, `storedFormat`, and `folderId` (`null` at the root).",
    "",
    "`--view mine` is the default and lists artifacts the caller created. `--view org` lists organization-shared artifacts in the caller's current organization. With no current organization that list is empty. `--type tech_spec` or `--type general` keeps only that type. Omit `--type` to list every type. Omit `--folder` and the list stays flat, so a script that listed every artifact still does. `--folder root` keeps artifacts at the root. `--folder <id>` keeps artifacts in that folder. A coding agent should fetch `tech_spec` artifacts as context and run `list --type tech_spec`. `tech_spec` is for specs, design docs, and implementation plans. `general` is usually not that context, such as a document for a QA or marketing person, and a coding agent should usually leave it out.",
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
  move: [
    "## Behavior",
    "",
    "Plain success prints `Moved {id}.` `--json` prints one `{ artifact }` line. `--folder root` sends `folderId: null`. The stored file is not copied or rewritten.",
    "",
    "A missing folder is `404 FOLDER_NOT_FOUND` with message `No folder with that id was found.` A folder the placement rules reject is `400 INVALID_REQUEST` with message `That artifact cannot be placed in this folder. Use one of your folders, or root.` A private artifact can sit in one of your private folders or at the root. An organization-shared artifact can also sit in an organization folder.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Move an artifact into a folder or to the root](/api-reference/artifacts/move-an-artifact-into-a-folder-or-to-the-root)",
  ].join("\n"),
  folder: [
    "## Behavior",
    "",
    "`factrove folder create <name>` prints the new id. The default access is `private`, the same default as upload. `--access org_shared` creates an organization folder. Omit `--parent` to create the folder at the root. `--json` prints one `{ folder }` line.",
    "",
    "`factrove folder list` prints a tree. Each line is indented by depth and shows the id, access, and name. Siblings are ordered by name. `--json` prints one `{ items }` line in API order instead of the tree. `--view org` lists organization-shared folders.",
    "",
    "`factrove folder rename <id> --name <name>` prints `Renamed {id}.` `factrove folder move <id> --parent <id>` prints `Moved {id}.` `--parent root` moves the folder to the root. `factrove folder delete <id>` asks for confirmation on a terminal and prints `Deleted {id}.` `--yes` skips the prompt. Pass it when stdin is not a terminal. `--json` on delete prints `{\"deleted\":true,\"id\":\"…\"}`.",
    "",
    "The CLI keeps the API error code and replaces the message:",
    "",
    "- A folder nested past 5 levels is `400 INVALID_REQUEST`: `A folder can be nested at most 5 levels deep. Choose a parent closer to the root.`",
    "- A move into the folder itself, or into one of its subfolders, is `400 INVALID_REQUEST`: `A folder cannot be moved into itself or into one of its subfolders.`",
    "- The organization already has 200 folders is `400 FOLDER_LIMIT`: `This organization already has 200 folders. Delete one before creating another.`",
    "- An unknown folder is `404 FOLDER_NOT_FOUND`: `No folder with that id was found.`",
    "- A sibling with the same name, ignoring case, is `409 FOLDER_NAME_TAKEN`: `A folder with that name already exists here. Choose a different name.`",
    "- Delete of a folder that still holds a folder or an artifact is `409 FOLDER_NOT_EMPTY`: `This folder is not empty. Empty it first, then delete it.`",
    "",
    "Run `factrove folder <command> --help` for that command's flags.",
    "",
    "## Related",
    "",
    "- [CLI](/guides/cli)",
    "- [Create a folder](/api-reference/folders/create-a-folder)",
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

const SUBCOMMAND_HELP: Partial<Record<HelpCommand, string>> = {
  "folder create": FOLDER_CREATE_HELP,
  "folder list": FOLDER_LIST_HELP,
  "folder rename": FOLDER_RENAME_HELP,
  "folder move": FOLDER_MOVE_HELP,
  "folder delete": FOLDER_DELETE_HELP,
};

export function helpPage(command: HelpCommand | null = null): string {
  if (command === null) {
    return TOP_LEVEL_HELP;
  }
  const subcommand = SUBCOMMAND_HELP[command];
  if (subcommand !== undefined) {
    return subcommand;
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
    return `${names} <${stringPlaceholder(flag)}>`;
  }
  return names || flag.id;
}

function stringPlaceholder(flag: CliFlagSpec): string {
  if (flag.store === "apiUrl") {
    return "origin";
  }
  if (flag.store === "apiKey") {
    return "key";
  }
  if (flag.store === "artifactId") {
    return "id";
  }
  if (flag.store === "folder" || flag.store === "parent") {
    return "id|root";
  }
  return "name";
}
