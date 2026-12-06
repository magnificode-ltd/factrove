import { docsUrl } from "@/docs";

export const CLI_REFERENCE_PATH = "/cli-reference/overview";

export const NPM_INSTALL_COMMAND = "npm i -g factrove";
export const NPX_COMMAND = "npx factrove";
export const UPLOAD_COMMAND = "factrove upload plan.html";

export type GettingStartedCopy = {
  apiOrigin: string;
  installCommand: string;
  npxCommand: string;
  configureCommand: string;
  uploadCommand: string;
  orgUploadCommand: string;
  agentPrompt: string;
  docsUrl: string;
};

export function gettingStartedCopy(input: { apiOrigin: string }): GettingStartedCopy {
  const configureCommand = `factrove configure --api-url ${shellWord(input.apiOrigin)}`;
  const uploadCommand = UPLOAD_COMMAND;
  const orgUploadCommand = `${uploadCommand} --access org_shared`;
  return {
    apiOrigin: input.apiOrigin,
    installCommand: NPM_INSTALL_COMMAND,
    npxCommand: NPX_COMMAND,
    configureCommand,
    uploadCommand,
    orgUploadCommand,
    agentPrompt: agentPrompt({ configureCommand, uploadCommand, apiOrigin: input.apiOrigin }),
    docsUrl: docsUrl(CLI_REFERENCE_PATH),
  };
}

function shellWord(value: string): string {
  if (/^[A-Za-z0-9._~:/-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function agentPrompt(input: { configureCommand: string; uploadCommand: string; apiOrigin: string }): string {
  return [
    "Set up the Factrove CLI and upload a first HTML or Markdown artifact for me.",
    "",
    "Install the CLI from npm. The package name is factrove. It installs two commands, factrove and ftrv. They are the same program.",
    NPM_INSTALL_COMMAND,
    "",
    "You can skip the global install and put npx in front of each command, for example npx factrove configure.",
    "",
    "Ask me for an API key. I create it in the Factrove web app at /account/api-keys. The secret is shown once. Do not invent a key. Do not pass the key with --api-key, so it stays out of shell history.",
    "",
    `The API origin for this app is ${input.apiOrigin}. Save the key for that origin with:`,
    input.configureCommand,
    "On a terminal, the command prompts for the key. When stdin is not a terminal, pipe the key on the first line and keep --api-url:",
    `printf '%s\\n' "$FACTROVE_API_KEY" | ${input.configureCommand}`,
    "",
    "Upload one .html, .htm, .md, or .markdown file. Replace plan.html with the file I name:",
    input.uploadCommand,
    "A Markdown file can be uploaded the same way, for example factrove upload notes.md. Plain success prints only the artifact id. Add --json to print one JSON line. That line includes viewerUrl.",
    "",
    "Each artifact has a type. tech_spec is a document a coding agent should retrieve as context: specs, design docs, and implementation plans. Set it on upload with --type, for example factrove upload plan.html --type tech_spec.",
    "general is the default. It usually should not be fetched by a coding agent. A document for a QA or marketing person about a feature is general. Omit --type and the artifact is general.",
    "When you need Factrove context for a coding task, run factrove list --type tech_spec and fetch those artifacts. Leave general artifacts out of that context.",
    "Replacing content with --artifactId keeps the current type unless --type is set again. factrove update <id> --type tech_spec changes the type without uploading a file. factrove list prints the type, then the stored format (html or markdown), then access, then the folder id or root. Omit --folder and the list stays flat. Omit --type on list to include every type. ftrv accepts the same flags.",
    "--type and factrove update require factrove 0.1.1 or later. factrove 0.1.0 has no update command and rejects --type. Check a global install with npm list -g factrove and upgrade with npm i -g factrove@latest.",
    "Stored Markdown requires factrove 0.1.2 or later. factrove 0.1.1 and earlier cannot upload .md or .markdown files, and they fail when a Markdown artifact is listed or fetched.",
    "",
    "Then tell me to refresh My artifacts, or open /artifacts/{id} using the printed id. viewerUrl is that same page.",
  ].join("\n");
}
