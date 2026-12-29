import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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

export async function loadRepoConfig(cwd: string = process.cwd()): Promise<RepoConfigResult> {
  const root = await gitRoot(cwd);
  if (root === undefined) {
    return { kind: "no-repo" };
  }
  const configPath = join(root, "factrove.json");
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { kind: "missing", configPath };
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError("INVALID_INPUT", `Could not read factrove.json at ${configPath}: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError("INVALID_INPUT", `Invalid factrove.json at ${configPath}: ${reason}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("INVALID_INPUT", `Invalid factrove.json at ${configPath}: expected a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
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
  return {
    kind: "valid",
    configPath,
    config: {
      projectId: record.projectId,
      repositoryProviderDomain: record.repositoryProviderDomain,
      repositoryId: record.repositoryId,
    },
  };
}

export function gitRoot(cwd: string = process.cwd()): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--show-toplevel"], { cwd }, (error, stdout) => {
      if (error) {
        resolve(undefined);
        return;
      }
      const root = stdout.trim();
      resolve(root.length === 0 ? undefined : root);
    });
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
  }
  return undefined;
}
