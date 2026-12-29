import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError } from "../src/cli-error.js";
import { loadRepoConfig } from "../src/repo-config.js";

const projectId = "22222222-2222-4222-8222-222222222222";
const config = {
  projectId,
  repositoryProviderDomain: "github.com",
  repositoryId: "acme/acme-backend",
};

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((remove) => remove()));
});

describe("factrove.json repo lookup", () => {
  it("finds factrove.json at the git root from a subdirectory", async () => {
    const root = await makeGitRepo();
    const nested = join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(root, "factrove.json"), JSON.stringify(config));

    const result = await loadRepoConfig(nested);
    expect(result).toEqual({
      kind: "valid",
      configPath: join(root, "factrove.json"),
      config,
    });
  });

  it("returns no-repo outside a git repository without walking up directories", async () => {
    const directory = await makeTemp();
    await writeFile(join(directory, "factrove.json"), JSON.stringify(config));
    const nested = join(directory, "sub");
    await mkdir(nested);

    expect(await loadRepoConfig(nested)).toEqual({ kind: "no-repo" });
  });

  it("distinguishes a missing factrove.json from an invalid one", async () => {
    const root = await makeGitRepo();
    expect(await loadRepoConfig(root)).toEqual({
      kind: "missing",
      configPath: join(root, "factrove.json"),
    });
  });

  it("rejects invalid JSON and invalid field shapes with a CliError naming the file", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");

    await writeFile(configPath, "{not json");
    await expectInvalidConfig(root, configPath, /Invalid factrove\.json/);

    await writeFile(configPath, JSON.stringify([]));
    await expectInvalidConfig(root, configPath, /expected a JSON object/);

    await writeFile(configPath, JSON.stringify({ ...config, projectId: "not-a-uuid" }));
    await expectInvalidConfig(root, configPath, /projectId must be a UUID string/);

    await writeFile(
      configPath,
      JSON.stringify({ projectId, repositoryProviderDomain: 42, repositoryId: config.repositoryId }),
    );
    await expectInvalidConfig(root, configPath, /repositoryProviderDomain must be a string/);

    await writeFile(
      configPath,
      JSON.stringify({ projectId, repositoryProviderDomain: config.repositoryProviderDomain }),
    );
    await expectInvalidConfig(root, configPath, /repositoryId must be a string/);
  });

  it("reports an unreadable factrove.json with its path", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    await mkdir(configPath);
    await expectInvalidConfig(root, configPath, /Could not read factrove\.json/);
  });
});

async function makeTemp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factrove-repo-config-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeGitRepo(): Promise<string> {
  const directory = await makeTemp();
  execFileSync("git", ["init", "-q"], { cwd: directory });
  return directory;
}

async function expectInvalidConfig(root: string, configPath: string, message: RegExp): Promise<void> {
  try {
    await loadRepoConfig(root);
    throw new Error("expected loadRepoConfig to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).toContain(configPath);
    expect((error as Error).message).toContain("factrove.json");
  }
}
