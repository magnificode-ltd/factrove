import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { copyFile, link, lstat, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { FactroveProjectsClient } from "@factrove/api-client";
import {
  PROJECT_NAME_MESSAGE,
  createProjectRequestSchema,
  normalizeProjectName,
  normalizeProjectRepositoryId,
  normalizeProjectRepositoryProviderDomain,
  type ProjectDto,
} from "@factrove/contracts";
import { callApi } from "./api-call.js";
import { CliError, formatFailure } from "./cli-error.js";
import { ARTIFACT_ID } from "./command-spec.js";
import { resolveProjectRef } from "./project-ref.js";
import { gitFailureMessage, gitRoot, runGit } from "./repo-config.js";

export const PROJECT_INIT_NEXT_STEP =
  "Wrote factrove.json (IDs only, no secrets). Commit it and open a PR so teammates and agents share this project link.";

export type ProjectInitInvocation = {
  apiUrl: string;
  json: boolean;
  force: boolean;
  yes: boolean;
  name: string | null;
  link?: string | null;
};

export type ParsedGitRemote = {
  repositoryProviderDomain: string;
  repositoryId: string;
};

type RepoConfigContent = ParsedGitRemote & { projectId: string };

type StagedConfigFile = {
  path: string;
  handle: FileHandle;
};

const HARD_LINK_UNSUPPORTED_CODES = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EXDEV",
  "EISDIR",
]);

export async function runProjectInit(
  invocation: ProjectInitInvocation,
  client: FactroveProjectsClient,
): Promise<void> {
  const root = await gitRoot();
  if (root === undefined) {
    throw new CliError("INVALID_INPUT", "factrove project init must run inside a git repository.");
  }
  const configPath = join(root, "factrove.json");
  const existingConfig = await inspectConfigFile(configPath);
  if (existingConfig !== undefined) {
    if (!existingConfig.isFile()) {
      throw configNotRegularFileError(configPath);
    }
    if (!invocation.force) {
      throw configAlreadyExistsError(configPath);
    }
  }

  const remoteUrl = await resolveRemoteUrl(root);
  const { repositoryProviderDomain, repositoryId } = parseGitRemoteUrl(remoteUrl);
  const defaultName = invocation.name ?? repoPartName(repositoryId);

  const stagedConfig = await createTempConfigFile(root, configPath);
  try {
    const envelope = await callApi(invocation.apiUrl, () => client.listProjects());
    const match = envelope.items.find((project) =>
      normalizeProjectRepositoryProviderDomain(project.repositoryProviderDomain ?? "") === repositoryProviderDomain
      && normalizeProjectRepositoryId(project.repositoryId ?? "") === repositoryId,
    );
    let projectId: string;
    if (match !== undefined) {
      projectId = match.id;
    } else {
      const interactive = process.stdin.isTTY === true && !invocation.json && !invocation.yes;
      const selectedLink = invocation.link ?? null;
      const unlinked = envelope.items.filter((project) => !hasRepository(project));
      let callerUserId: string | undefined;
      const needsCallerLookup = selectedLink !== null || (!invocation.yes && unlinked.length > 0);
      if (needsCallerLookup) {
        try {
          callerUserId = await resolveCallerUserId(invocation.apiUrl, client);
        } catch (error) {
          if (selectedLink === null && interactive) {
            callerUserId = undefined;
          } else {
            if (invocation.json) {
              process.stdout.write(formatFailure(error, true));
              process.exitCode = 1;
              return;
            }
            throw error;
          }
        }
      }
      const eligible = callerUserId === undefined
        ? []
        : unlinked.filter((project) => project.createdByUserId === callerUserId);

      if (selectedLink !== null) {
        const projectRef = ARTIFACT_ID.test(selectedLink) ? selectedLink.toLowerCase() : selectedLink;
        const selectedId = await callApi(invocation.apiUrl, () => resolveProjectRef(client, projectRef));
        const selected = envelope.items.find((project) => project.id === selectedId);
        if (selected === undefined) {
          throw new CliError("INVALID_INPUT", `No project found for --link "${selectedLink}".`);
        }
        if (hasRepository(selected)) {
          throw new CliError(
            "INVALID_INPUT",
            `Project "${selected.name}" (${selected.id}) already has repository fields. Choose an unlinked project.`,
          );
        }
        if (callerUserId === undefined) {
          throw new CliError(
            "INVALID_INPUT",
            `Could not determine the caller identity to verify that you created project "${selected.name}" (${selected.id}).`,
          );
        }
        if (selected.createdByUserId !== callerUserId) {
          throw new CliError(
            "INVALID_INPUT",
            `Project "${selected.name}" (${selected.id}) was not created by the caller. Only the project creator can set repository fields.`,
          );
        }
        await writeTempConfigFile(stagedConfig, configPath, {
          projectId: selected.id,
          repositoryProviderDomain,
          repositoryId,
        });
        await linkUnlinkedProject(invocation.apiUrl, client, selected, repositoryProviderDomain, repositoryId);
        projectId = selected.id;
      } else if (interactive) {
        const selected = eligible.length === 0
          ? undefined
          : await promptUnlinkedProject(eligible, defaultName);
        if (selected !== undefined) {
          await writeTempConfigFile(stagedConfig, configPath, {
            projectId: selected.id,
            repositoryProviderDomain,
            repositoryId,
          });
          await linkUnlinkedProject(invocation.apiUrl, client, selected, repositoryProviderDomain, repositoryId);
          projectId = selected.id;
        } else {
          const name = await promptNewProjectName(defaultName);
          const created = await callApi(invocation.apiUrl, () => client.createProject({
            name,
            repositoryProviderDomain,
            repositoryId,
          }));
          projectId = created.project.id;
          await writeTempConfigFile(stagedConfig, configPath, {
            projectId,
            repositoryProviderDomain,
            repositoryId,
          });
        }
      } else {
        if (!invocation.yes && eligible.length > 0) {
          const message = candidateProjectsMessage(eligible, repositoryProviderDomain, repositoryId);
          if (invocation.json) {
            process.stdout.write(`${JSON.stringify({
              error: { code: "INVALID_INPUT", message },
              projects: eligible.map((project) => ({ id: project.id, name: project.name })),
            })}\n`);
            process.exitCode = 1;
            return;
          }
          throw new CliError("INVALID_INPUT", message);
        }
        const name = validateProjectName(defaultName);
        const created = await callApi(invocation.apiUrl, () => client.createProject({
          name,
          repositoryProviderDomain,
          repositoryId,
        }));
        projectId = created.project.id;
        await writeTempConfigFile(stagedConfig, configPath, {
          projectId,
          repositoryProviderDomain,
          repositoryId,
        });
      }
    }

    if (match !== undefined) {
      await writeTempConfigFile(stagedConfig, configPath, {
        projectId,
        repositoryProviderDomain,
        repositoryId,
      });
    }

    await publishRepoConfigFile(stagedConfig, configPath, invocation.force);
    if (await isGitIgnored(root)) {
      process.stderr.write(
        "Warning: factrove.json is ignored by git. Update .gitignore so teammates and agents can share the project link.\n",
      );
    }
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify({
        projectId,
        repositoryProviderDomain,
        repositoryId,
        nextStep: PROJECT_INIT_NEXT_STEP,
      })}\n`);
      return;
    }
    process.stdout.write(`${PROJECT_INIT_NEXT_STEP}\n`);
  } finally {
    const stagingOwned = await stagingEntryMatchesHandle(stagedConfig);
    await stagedConfig.handle.close();
    if (stagingOwned) {
      await removeTempFile(stagedConfig.path);
    }
  }
}

export function parseGitRemoteUrl(remoteUrl: string): ParsedGitRemote {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) {
    throw new CliError("INVALID_INPUT", "The git remote URL is empty.");
  }
  let host: string;
  let repositoryPath: string;
  if (!trimmed.includes("://")) {
    const scp = /^(?:[^@\s/]+@)?([^:/\s]+):(.+)$/u.exec(trimmed);
    if (scp === null) {
      throw invalidRemoteFormat();
    }
    host = scp[1] ?? "";
    repositoryPath = scp[2] ?? "";
  } else {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw invalidRemoteFormat();
    }
    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "ssh:" && url.protocol !== "git:") {
      throw new CliError(
        "INVALID_INPUT",
        `Unsupported git remote scheme "${url.protocol}". ${REMOTE_FORMAT_GUIDANCE}`,
      );
    }
    host = url.hostname;
    repositoryPath = url.pathname;
  }
  const domain = normalizeProjectRepositoryProviderDomain(host);
  const slug = repositoryPath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const repositoryId = normalizeProjectRepositoryId(slug);
  if (domain === null || repositoryId === null) {
    throw new CliError(
      "INVALID_INPUT",
      "Could not infer repositoryProviderDomain and repositoryId from the git remote URL.",
    );
  }
  const validated = createProjectRequestSchema.safeParse({
    name: "repository",
    repositoryProviderDomain: domain,
    repositoryId,
  });
  if (!validated.success) {
    throw new CliError(
      "INVALID_INPUT",
      `The git remote URL does not name a valid repository. ${validated.error.issues[0]?.message ?? ""}`.trim(),
    );
  }
  return {
    repositoryProviderDomain: validated.data.repositoryProviderDomain ?? domain,
    repositoryId: validated.data.repositoryId ?? repositoryId,
  };
}

const REMOTE_FORMAT_GUIDANCE =
  "Use https://, http://, ssh://, git://, or a scp-like git@host:owner/repo.git URL.";

function invalidRemoteFormat(): CliError {
  return new CliError("INVALID_INPUT", `Could not parse the git remote URL. ${REMOTE_FORMAT_GUIDANCE}`);
}

async function resolveRemoteUrl(root: string): Promise<string> {
  const names = await gitRemoteNames(root);
  if (names.length === 0) {
    throw new CliError(
      "INVALID_INPUT",
      "No git remote found. Add a remote such as origin before running factrove project init.",
    );
  }
  let name: string;
  if (names.includes("origin")) {
    name = "origin";
  } else if (names.length === 1) {
    name = names[0] ?? "";
  } else {
    throw new CliError(
      "INVALID_INPUT",
      `No "origin" remote found and multiple remotes exist (${names.join(", ")}). Add an origin remote or remove the extra remotes.`,
    );
  }
  const url = await gitOutput(root, ["remote", "get-url", name]);
  return url.trim();
}

async function gitRemoteNames(root: string): Promise<string[]> {
  const stdout = await gitOutput(root, ["remote"]);
  return stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
}

async function gitOutput(root: string, args: string[]): Promise<string> {
  const { error, stdout } = await runGit(root, args);
  if (error) {
    throw new CliError("INVALID_INPUT", gitFailureMessage(error));
  }
  return stdout;
}

async function isGitIgnored(root: string): Promise<boolean> {
  const { error } = await runGit(root, ["check-ignore", "--no-index", "-q", "--", "factrove.json"]);
  return error === null;
}

function hasRepository(project: ProjectDto): boolean {
  return normalizeProjectRepositoryProviderDomain(project.repositoryProviderDomain ?? "") !== null
    || normalizeProjectRepositoryId(project.repositoryId ?? "") !== null;
}

async function linkUnlinkedProject(
  apiUrl: string,
  client: FactroveProjectsClient,
  project: ProjectDto,
  repositoryProviderDomain: string,
  repositoryId: string,
): Promise<void> {
  const current = await callApi(apiUrl, () => client.getProject(project.id));
  if (hasRepository(current.project)) {
    throw new CliError(
      "INVALID_INPUT",
      `Project "${project.name}" (${project.id}) was linked to a repository in the meantime. Rerun \`factrove project init\` to link this repository.`,
    );
  }
  await callApi(apiUrl, () => client.updateProject(project.id, {
    repositoryProviderDomain,
    repositoryId,
  }));
}

function repoPartName(repositoryId: string): string {
  const segments = repositoryId.split("/");
  return segments[segments.length - 1] ?? repositoryId;
}

async function resolveCallerUserId(
  apiUrl: string,
  client: FactroveProjectsClient,
): Promise<string> {
  const context = await callApi(apiUrl, () => client.getContext());
  const userId = context.user.id;
  if (userId.trim().length === 0) {
    throw new CliError("INVALID_INPUT", "Could not determine the caller identity.");
  }
  return userId;
}

function candidateProjectsMessage(
  eligible: ProjectDto[],
  repositoryProviderDomain: string,
  repositoryId: string,
): string {
  const lines = eligible.map((project) => `  ${project.name} (${project.id})`);
  return [
    `No project matches ${repositoryProviderDomain}/${repositoryId}. Unlinked projects created by you:`,
    ...lines,
    "Rerun with --link <name|id> to link one, or pass --yes to create a new project.",
  ].join("\n");
}

function validateProjectName(raw: string): string {
  const normalized = normalizeProjectName(raw);
  if (normalized === null) {
    throw new CliError("INVALID_INPUT", PROJECT_NAME_MESSAGE);
  }
  return normalized;
}

async function promptUnlinkedProject(
  unlinked: ProjectDto[],
  defaultName: string,
): Promise<ProjectDto | undefined> {
  const lines = unlinked.map((project, index) => `  ${index + 1}. ${project.name} (${project.id})`);
  process.stderr.write(`Projects without a repository:\n${lines.join("\n")}\n`);
  const question = `Link this repository to a project by number (1-${unlinked.length}), type "create", or press Enter to create a new project "${defaultName}": `;
  while (true) {
    const answer = await ask(question);
    const normalized = answer.trim().toLowerCase();
    if (normalized === "" || normalized === "create" || normalized === "c" || normalized === "new") {
      return undefined;
    }
    if (/^\d+$/u.test(normalized)) {
      const selection = Number(normalized);
      if (selection >= 1 && selection <= unlinked.length) {
        return unlinked[selection - 1];
      }
    }
    process.stderr.write(
      `Invalid selection "${answer}". Enter a number from 1 to ${unlinked.length}, "create", or press Enter.\n`,
    );
  }
}

async function promptNewProjectName(defaultName: string): Promise<string> {
  const answer = await ask(
    `Create a new project named "${defaultName}". Press Enter to accept, or type a different name: `,
  );
  return validateProjectName(answer.trim().length === 0 ? defaultName : answer);
}

async function ask(question: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const abort = new AbortController();
  const cancel = (): void => {
    abort.abort();
  };
  reader.on("close", cancel);
  process.on("SIGINT", cancel);
  try {
    return await reader.question(question, { signal: abort.signal });
  } catch {
    throw new CliError("INVALID_INPUT", "Project init cancelled.");
  } finally {
    process.off("SIGINT", cancel);
    reader.close();
  }
}

async function inspectConfigFile(configPath: string): Promise<Stats | undefined> {
  try {
    return await lstat(configPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError("INVALID_INPUT", `Could not check factrove.json at ${configPath}: ${reason}`);
  }
}

function configAlreadyExistsError(configPath: string): CliError {
  return new CliError(
    "INVALID_INPUT",
    `factrove.json already exists at ${configPath}. Pass --force to overwrite it.`,
  );
}

function configNotRegularFileError(configPath: string): CliError {
  return new CliError(
    "INVALID_INPUT",
    `factrove.json at ${configPath} is not a regular file; symlinks, directories, and other special files are refused even with --force.`,
  );
}

async function removeTempFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CliError("INVALID_INPUT", `Could not remove temporary file ${path}: ${reason}`);
    }
  }
}

async function stagingEntryMatchesHandle(stagedConfig: StagedConfigFile): Promise<boolean> {
  let handleStats;
  let pathStats;
  try {
    handleStats = await stagedConfig.handle.stat({ bigint: true });
    pathStats = await lstat(stagedConfig.path, { bigint: true });
  } catch {
    return false;
  }
  return pathStats.isFile()
    && !pathStats.isSymbolicLink()
    && pathStats.dev === handleStats.dev
    && pathStats.ino === handleStats.ino;
}

async function assertStagingEntryOwned(stagedConfig: StagedConfigFile, configPath: string): Promise<void> {
  if (!await stagingEntryMatchesHandle(stagedConfig)) {
    throw new CliError(
      "INVALID_INPUT",
      `The staging file changed while writing factrove.json at ${configPath}; rerun \`factrove project init\`.`,
    );
  }
}

async function createTempConfigFile(root: string, configPath: string): Promise<StagedConfigFile> {
  const tempPath = join(root, `.factrove.json.${randomUUID()}.tmp`);
  try {
    const handle = await open(tempPath, "wx");
    return { path: tempPath, handle };
  } catch (error) {
    await removeTempFile(tempPath).catch(() => undefined);
    throw writeConfigError(error, configPath);
  }
}

async function writeTempConfigFile(
  stagedConfig: StagedConfigFile,
  configPath: string,
  config: RepoConfigContent,
): Promise<void> {
  const content = `${JSON.stringify(config, null, 2)}\n`;
  try {
    await stagedConfig.handle.truncate(0);
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await stagedConfig.handle.write(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesWritten === 0) {
        throw new Error("write returned zero bytes");
      }
      offset += bytesWritten;
    }
  } catch (error) {
    throw writeConfigError(error, configPath);
  }
}

async function publishRepoConfigFile(
  stagedConfig: StagedConfigFile,
  configPath: string,
  force: boolean,
): Promise<void> {
  if (force) {
    const target = await inspectConfigFile(configPath);
    if (target !== undefined && !target.isFile()) {
      throw configNotRegularFileError(configPath);
    }
    await assertStagingEntryOwned(stagedConfig, configPath);
    try {
      await rename(stagedConfig.path, configPath);
    } catch (error) {
      throw writeConfigError(error, configPath);
    }
    return;
  }
  await assertStagingEntryOwned(stagedConfig, configPath);
  try {
    await link(stagedConfig.path, configPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") {
      throw configAlreadyExistsError(configPath);
    }
    if (code === undefined || !HARD_LINK_UNSUPPORTED_CODES.has(code)) {
      throw writeConfigError(error, configPath);
    }
    await assertStagingEntryOwned(stagedConfig, configPath);
    try {
      await copyFile(stagedConfig.path, configPath, fsConstants.COPYFILE_EXCL);
    } catch (copyError) {
      if (errorCode(copyError) === "EEXIST") {
        throw configAlreadyExistsError(configPath);
      }
      throw writeConfigError(copyError, configPath);
    }
  }
}

function writeConfigError(error: unknown, configPath: string): CliError {
  if (error instanceof CliError) {
    return error;
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new CliError("INVALID_INPUT", `Could not write factrove.json at ${configPath}: ${reason}`);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
  }
  return undefined;
}
