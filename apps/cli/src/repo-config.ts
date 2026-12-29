import { execFile, type ExecFileException } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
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
const GIT_HARDENING_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export function runGit(cwd: string, args: string[]): Promise<GitResult> {
  const env = { ...process.env };
  delete env.FACTROVE_API_KEY;
  return new Promise((resolve) => {
    execFile(
      "git",
      [...GIT_HARDENING_ARGS, ...args],
      { cwd, env, timeout: GIT_TIMEOUT_MS },
      (error, stdout, stderr) => {
        resolve({ stdout, stderr, error });
      },
    );
  });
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
    const info = await handle.stat();
    if (!info.isFile()) {
      throw invalidConfigFileError(configPath);
    }
    if (info.size > MAX_CONFIG_BYTES) {
      throw new CliError(
        "INVALID_INPUT",
        `Invalid factrove.json at ${configPath}: config exceeds the 16 KiB size limit.`,
      );
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function invalidConfigFileError(configPath: string): CliError {
  return new CliError(
    "INVALID_INPUT",
    `Could not read factrove.json at ${configPath}: config must be a regular file, not a symlink or special file.`,
  );
}

export async function gitRoot(cwd: string = process.cwd()): Promise<string | undefined> {
  const { error, stdout, stderr } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (error) {
    if (error.code === 128 && /not a git repository/i.test(stderr)) {
      return undefined;
    }
    const detail = stderr.trim() || error.message;
    throw new CliError("INVALID_INPUT", `git rev-parse --show-toplevel failed: ${detail}`);
  }
  const root = stdout.replace(/\r?\n$/, "");
  return root.length === 0 ? undefined : root;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
  }
  return undefined;
}
