import { execFile, type ExecFileException } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import {
  createProjectRequestSchema,
  normalizeProjectRepositoryId,
  normalizeProjectRepositoryProviderDomain,
  type ProjectDto,
} from "@factrove/contracts";
import { ARTIFACT_ID } from "./command-spec.js";
import { CliError } from "./cli-error.js";

export type RepoConfig = {
  projectId: string;
  repositoryProviderDomain: string;
  repositoryId: string;
};

export type RepoConfigResult =
  | { kind: "no-repo" }
  | { kind: "missing"; configPath: string }
  | { kind: "valid"; configPath: string; config: RepoConfig };

export type GitResult = {
  stdout: string;
  stderr: string;
  error: ExecFileException | null;
};

const REPO_CONFIG_KEYS = new Set(["projectId", "repositoryProviderDomain", "repositoryId"]);
const MAX_CONFIG_BYTES = 16 * 1024;
const CONFIG_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const GIT_TIMEOUT_MS = 10_000;
const GIT_NOT_FOUND_MESSAGE = "git is not installed or not on PATH.";
const UNAVAILABLE_FILE_ID = 0xffffffffffffffffn;

export function runGit(cwd: string, args: string[]): Promise<GitResult> {
  const executable = resolveGitExecutable();
  if (executable === undefined) {
    return Promise.reject(new CliError("INVALID_INPUT", GIT_NOT_FOUND_MESSAGE));
  }
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  delete env.FACTROVE_API_KEY;
  if (process.platform === "win32") {
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      { cwd, env, timeout: GIT_TIMEOUT_MS },
      (error, stdout, stderr) => {
        resolve({ stdout, stderr, error });
      },
    );
  });
}

export function gitFailureMessage(error: ExecFileException): string {
  if (error.code === "ENOENT" || error.code === "EACCES") {
    return GIT_NOT_FOUND_MESSAGE;
  }
  if (error.killed === true || error.code === "ETIMEDOUT") {
    return "git timed out.";
  }
  return "git failed while inspecting this repository.";
}

function resolveGitExecutable(): string | undefined {
  const names = process.platform === "win32" ? windowsGitNames() : ["git"];
  const directories = (process.env.PATH ?? "").split(delimiter);
  for (const directory of directories) {
    if (directory.length === 0 || directory === "." || !isAbsolute(directory)) {
      continue;
    }
    for (const name of names) {
      const candidate = join(directory, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function windowsGitNames(): string[] {
  const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension.length > 0)
    .map((extension) => extension.toLowerCase());
  return [...extensions.map((extension) => `git${extension}`), "git"];
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function loadRepoConfig(cwd: string = process.cwd()): Promise<RepoConfigResult> {
  const root = await gitRoot(cwd);
  if (root === undefined) {
    return { kind: "no-repo" };
  }
  const configPath = join(root, "factrove.json");
  let raw: string;
  try {
    raw = await readRepoConfigFile(configPath);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    if (errorCode(error) === "ENOENT") {
      return { kind: "missing", configPath };
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError("INVALID_INPUT", `Could not read factrove.json at ${configPath}: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError("INVALID_INPUT", `Invalid factrove.json at ${configPath}: invalid JSON syntax.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("INVALID_INPUT", `Invalid factrove.json at ${configPath}: expected a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some((key) => !REPO_CONFIG_KEYS.has(key))) {
    throw new CliError(
      "INVALID_INPUT",
      `Invalid factrove.json at ${configPath}: expected exactly the keys projectId, repositoryProviderDomain, and repositoryId; extra keys are not allowed.`,
    );
  }
  if (typeof record.projectId !== "string" || !ARTIFACT_ID.test(record.projectId)) {
    throw new CliError("INVALID_INPUT", `Invalid factrove.json at ${configPath}: projectId must be a UUID string.`);
  }
  if (typeof record.repositoryProviderDomain !== "string") {
    throw new CliError(
      "INVALID_INPUT",
      `Invalid factrove.json at ${configPath}: repositoryProviderDomain must be a string.`,
    );
  }
  if (typeof record.repositoryId !== "string") {
    throw new CliError("INVALID_INPUT", `Invalid factrove.json at ${configPath}: repositoryId must be a string.`);
  }
  const repositoryProviderDomain = normalizeProjectRepositoryProviderDomain(record.repositoryProviderDomain);
  const repositoryId = normalizeProjectRepositoryId(record.repositoryId);
  if (repositoryProviderDomain === null || repositoryId === null) {
    throw new CliError(
      "INVALID_INPUT",
      `Invalid factrove.json at ${configPath}: repositoryProviderDomain and repositoryId must both be set.`,
    );
  }
  const validated = createProjectRequestSchema.safeParse({
    name: "factrove.json",
    repositoryProviderDomain,
    repositoryId,
  });
  if (!validated.success) {
    throw new CliError(
      "INVALID_INPUT",
      `Invalid factrove.json at ${configPath}: ${validated.error.issues[0]?.message ?? "invalid repository fields."}`,
    );
  }
  return {
    kind: "valid",
    configPath,
    config: {
      projectId: record.projectId,
      repositoryProviderDomain,
      repositoryId,
    },
  };
}

export function assertRepoConfigMatchesProject(
  configPath: string,
  config: RepoConfig,
  project: ProjectDto,
  overrideGuidance: string,
): void {
  const configDomain = normalizeProjectRepositoryProviderDomain(config.repositoryProviderDomain);
  const configRepositoryId = normalizeProjectRepositoryId(config.repositoryId);
  const projectDomain = normalizeProjectRepositoryProviderDomain(project.repositoryProviderDomain ?? "");
  const projectRepositoryId = normalizeProjectRepositoryId(project.repositoryId ?? "");
  if (configDomain !== projectDomain || configRepositoryId !== projectRepositoryId) {
    throw new CliError(
      "INVALID_INPUT",
      `factrove.json at ${configPath} does not match the repository of project ${config.projectId}. `
        + `Rerun \`factrove project init --force\` to refresh factrove.json, or use ${overrideGuidance}.`,
    );
  }
}

async function readRepoConfigFile(configPath: string): Promise<string> {
  const inspected = await lstat(configPath, { bigint: true });
  if (!inspected.isFile()) {
    throw invalidConfigFileError(configPath);
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(configPath, CONFIG_OPEN_FLAGS);
  } catch (error) {
    if (errorCode(error) === "ELOOP") {
      throw invalidConfigFileError(configPath);
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile()
      || isUnverifiableFileId(info.ino)
      || isUnverifiableFileId(inspected.ino)
      || info.dev !== inspected.dev
      || info.ino !== inspected.ino
    ) {
      throw invalidConfigFileError(configPath);
    }
    if (info.size > BigInt(MAX_CONFIG_BYTES)) {
      throw configTooLargeError(configPath);
    }
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (read.bytesRead === 0) {
        break;
      }
      bytesRead += read.bytesRead;
    }
    if (bytesRead > MAX_CONFIG_BYTES) {
      throw configTooLargeError(configPath);
    }
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function configTooLargeError(configPath: string): CliError {
  return new CliError(
    "INVALID_INPUT",
    `Invalid factrove.json at ${configPath}: config exceeds the 16 KiB size limit.`,
  );
}

function invalidConfigFileError(configPath: string): CliError {
  return new CliError(
    "INVALID_INPUT",
    `Could not read factrove.json at ${configPath}: config must be a regular file, not a symlink or special file.`,
  );
}

function isUnverifiableFileId(inode: bigint): boolean {
  return inode === 0n || inode === UNAVAILABLE_FILE_ID;
}

export async function gitRoot(cwd: string = process.cwd()): Promise<string | undefined> {
  const { error, stdout, stderr } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (error) {
    if (
      error.code === 128
      && /^fatal: not a git repository \(or any (?:of the parent directories\):|parent up to mount point[^)]*\))/.test(stderr)
    ) {
      return undefined;
    }
    throw new CliError("INVALID_INPUT", gitFailureMessage(error));
  }
  const root = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  return root.length === 0 ? undefined : root;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
  }
  return undefined;
}
