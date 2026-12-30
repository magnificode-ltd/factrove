import { execFileSync, type ExecFileException } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../src/cli-error.js";
import { gitFailureMessage, gitRoot, loadRepoConfig } from "../src/repo-config.js";

const projectId = "22222222-2222-4222-8222-222222222222";
const config = {
  projectId,
  repositoryProviderDomain: "github.com",
  repositoryId: "acme/acme-backend",
};

const cleanup: Array<() => Promise<void>> = [];
const fileIdentityOverride = vi.hoisted(() => ({
  lstat: null as ((...args: unknown[]) => Promise<unknown>) | null,
  open: null as ((...args: unknown[]) => Promise<unknown>) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (fileIdentityOverride.lstat !== null) {
        return fileIdentityOverride.lstat(...args) as ReturnType<typeof actual.lstat>;
      }
      return actual.lstat(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (fileIdentityOverride.open !== null) {
        return fileIdentityOverride.open(...args) as ReturnType<typeof actual.open>;
      }
      return actual.open(...args);
    },
  };
});

afterEach(async () => {
  fileIdentityOverride.lstat = null;
  fileIdentityOverride.open = null;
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

  it("reports malformed JSON without JSON.parse details or file contents", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const secret = "synthetic-secret-token-42";
    await writeFile(configPath, `{"projectId": "${secret}", "repositoryProviderDomain": "github.com"`);

    try {
      await loadRepoConfig(root);
      throw new Error("expected loadRepoConfig to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as Error).message).toBe(`Invalid factrove.json at ${configPath}: invalid JSON syntax.`);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("normalizes valid repository fields", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    await writeFile(
      configPath,
      JSON.stringify({
        projectId,
        repositoryProviderDomain: " GitHub.COM ",
        repositoryId: " Acme/Acme-Backend ",
      }),
    );

    expect(await loadRepoConfig(root)).toEqual({
      kind: "valid",
      configPath,
      config: {
        projectId,
        repositoryProviderDomain: "github.com",
        repositoryId: "acme/acme-backend",
      },
    });
  });

  it("rejects extra keys without echoing file contents", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const secret = "synthetic-extra-secret-42";
    await writeFile(configPath, JSON.stringify({ ...config, secret }));

    try {
      await loadRepoConfig(root);
      throw new Error("expected loadRepoConfig to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as Error).message).toBe(
        `Invalid factrove.json at ${configPath}: expected exactly the keys projectId, repositoryProviderDomain, and repositoryId; extra keys are not allowed.`,
      );
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("rejects invalid repository domains and ids", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");

    await writeFile(
      configPath,
      JSON.stringify({ ...config, repositoryProviderDomain: "https://github.com/acme" }),
    );
    await expectInvalidConfig(root, configPath, /repositoryProviderDomain must be a hostname/);

    await writeFile(configPath, JSON.stringify({ ...config, repositoryId: "acme" }));
    await expectInvalidConfig(root, configPath, /repositoryId must be a slash-separated repository path/);
  });

  it("rejects a config whose repository fields are not both set", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");

    await writeFile(
      configPath,
      JSON.stringify({ projectId, repositoryProviderDomain: " ", repositoryId: "acme/backend" }),
    );
    await expectInvalidConfig(
      root,
      configPath,
      /repositoryProviderDomain and repositoryId must both be set/,
    );

    await writeFile(
      configPath,
      JSON.stringify({ projectId, repositoryProviderDomain: "github.com", repositoryId: "" }),
    );
    await expectInvalidConfig(
      root,
      configPath,
      /repositoryProviderDomain and repositoryId must both be set/,
    );
  });

  it("returns the git root without trimming whitespace beyond the trailing newline", async () => {
    const parent = await makeTemp();
    const root = join(parent, "repo with trailing space ");
    await mkdir(root);
    execFileSync("git", ["init", "-q"], { cwd: root });

    expect(await gitRoot(root)).toBe(root);
  });

  it("returns undefined when git exits 128 and reports not a git repository", async () => {
    const directory = await makeTemp();
    const bin = await fakeGit(
      "#!/bin/sh\nprintf '%s\\n' 'fatal: not a git repository (or any of the parent directories): .git' >&2\nexit 128\n",
    );

    await withPath(`${bin}:${process.env.PATH ?? ""}`, async () => {
      expect(await gitRoot(directory)).toBeUndefined();
    });
  });

  it("returns undefined when git stops at a mount boundary", async () => {
    const directory = await makeTemp();
    const bin = await fakeGit(
      "#!/bin/sh\n"
        + "printf '%s\\n' 'fatal: not a git repository (or any parent up to mount point /)' >&2\n"
        + "printf '%s\\n' 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).' >&2\n"
        + "exit 128\n",
    );

    await withPath(`${bin}:${process.env.PATH ?? ""}`, async () => {
      expect(await gitRoot(directory)).toBeUndefined();
    });
  });

  it("treats unrelated multiline git errors as failures even when a later line reports no repository", async () => {
    const directory = await makeTemp();
    const bin = await fakeGit(
      "#!/bin/sh\n"
        + "printf '%s\\n' 'fatal: detected dubious ownership in repository at /repo' >&2\n"
        + "printf '%s\\n' 'fatal: not a git repository (or any of the parent directories): .git' >&2\n"
        + "exit 128\n",
    );

    await withPath(`${bin}:${process.env.PATH ?? ""}`, async () => {
      await expectGitRootError(directory, /^git failed while inspecting this repository\.$/);
    });
  });

  it("maps git failures to fixed diagnostics without leaking git output", async () => {
    const directory = await makeTemp();

    const dubious = await fakeGit(
      "#!/bin/sh\nprintf '%s\\n' 'fatal: detected dubious ownership in repository at /repo with synthetic-secret-token' >&2\nexit 128\n",
    );
    await withPath(`${dubious}:${process.env.PATH ?? ""}`, async () => {
      await expectGitRootError(directory, /^git failed while inspecting this repository\.$/);
    });

    const wrongExit = await fakeGit(
      "#!/bin/sh\nprintf '%s\\n' 'fatal: not a git repository (or any of the parent directories): .git' >&2\nexit 1\n",
    );
    await withPath(`${wrongExit}:${process.env.PATH ?? ""}`, async () => {
      await expectGitRootError(directory, /^git failed while inspecting this repository\.$/);
    });

    const brokenWorktree = await fakeGit(
      "#!/bin/sh\nprintf '%s\\n' 'fatal: not a git repository: /repo/fatal: not a git repository (or any of the parent directories): .git' >&2\nexit 128\n",
    );
    await withPath(`${brokenWorktree}:${process.env.PATH ?? ""}`, async () => {
      await expectGitRootError(directory, /^git failed while inspecting this repository\.$/);
    });
  });

  it("maps missing executables and timeouts to fixed diagnostics", () => {
    expect(gitFailureMessage({ code: "ENOENT" } as unknown as ExecFileException)).toBe(
      "git is not installed or not on PATH.",
    );
    expect(gitFailureMessage({ killed: true } as unknown as ExecFileException)).toBe("git timed out.");
    expect(gitFailureMessage({ code: 128 } as unknown as ExecFileException)).toBe(
      "git failed while inspecting this repository.",
    );
  });

  it("throws a CliError when git cannot be started", async () => {
    const directory = await makeTemp();
    const emptyBin = await makeTemp();

    await withPath(emptyBin, async () => {
      await expectGitRootError(directory, /^git is not installed or not on PATH\.$/);
    });
  });

  it("ignores empty, current-directory, and relative PATH entries when resolving git", async () => {
    const directory = await makeTemp();
    const executable = join(directory, "git");
    await writeFile(executable, "#!/bin/sh\nprintf '/fake/repo\\n'\n");
    await chmod(executable, 0o755);

    await withPath(".:./bin:relative:", async () => {
      await expectGitRootError(directory, /^git is not installed or not on PATH\.$/);
    });
  });

  it("sets the git locale, removes FACTROVE_API_KEY, and removes only a trailing newline", async () => {
    const directory = await makeTemp();
    const bin = await fakeGit(
      "#!/bin/sh\n"
        + "if [ \"$LC_ALL\" != \"C\" ] || [ \"$LANG\" != \"C\" ] || [ -n \"${FACTROVE_API_KEY:-}\" ]; then\n"
        + "  printf 'environment mismatch\\n' >&2\n"
        + "  exit 1\n"
        + "fi\n"
        + "printf '/fake/repo\\r\\n'\n",
    );
    const originalKey = process.env.FACTROVE_API_KEY;
    process.env.FACTROVE_API_KEY = "synthetic-secret-token";
    try {
      await withPath(`${bin}:${process.env.PATH ?? ""}`, async () => {
        expect(await gitRoot(directory)).toBe("/fake/repo\r");
      });
    } finally {
      if (originalKey === undefined) {
        delete process.env.FACTROVE_API_KEY;
      } else {
        process.env.FACTROVE_API_KEY = originalKey;
      }
    }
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

  it("rejects a symlinked factrove.json even when its target is outside the checkout", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const targetDirectory = await makeTemp();
    const target = join(targetDirectory, "config-target.json");
    await writeFile(target, JSON.stringify(config));
    await symlink(target, configPath);
    await expectInvalidConfig(
      root,
      configPath,
      /config must be a regular file, not a symlink or special file/,
    );
  });

  it("accepts a factrove.json exactly at the 16 KiB limit", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const serialized = JSON.stringify(config);
    await writeFile(configPath, `${serialized}${" ".repeat(16 * 1024 - serialized.length)}`);
    expect(await loadRepoConfig(root)).toEqual({
      kind: "valid",
      configPath,
      config,
    });
  });

  it("rejects a factrove.json larger than 16 KiB before reading it", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    await writeFile(configPath, Buffer.alloc(16 * 1024 + 1, 0x20));
    await expectInvalidConfig(root, configPath, /16 KiB/);
  });

  it("reports an unreadable factrove.json with its path", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    await mkdir(configPath);
    await expectInvalidConfig(root, configPath, /Could not read factrove\.json/);
  });

  it("rejects the unavailable file identity sentinel on Windows", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const unavailable = 0xffffffffffffffffn;
    const scenarios = [
      [unavailable, unavailable],
      [unavailable, 1n],
      [1n, unavailable],
    ] as const;

    for (const [inspectedIno, infoIno] of scenarios) {
      const inspected = {
        isFile: () => true,
        dev: 1n,
        ino: inspectedIno,
        size: 16n,
      };
      const info = {
        isFile: () => true,
        dev: 1n,
        ino: infoIno,
        size: 16n,
      };
      fileIdentityOverride.lstat = async () => inspected;
      fileIdentityOverride.open = async () => ({
        stat: async () => info,
        close: async () => undefined,
        read: async () => ({ bytesRead: 0 }),
      });

      await expectInvalidConfig(
        root,
        configPath,
        /config must be a regular file, not a symlink or special file/,
      );
    }
  });
});

async function makeTemp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factrove-repo-config-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fakeGit(script: string): Promise<string> {
  const bin = await makeTemp();
  const executable = join(bin, "git");
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  return bin;
}

async function withPath(pathValue: string, run: () => Promise<void>): Promise<void> {
  const original = process.env.PATH;
  process.env.PATH = pathValue;
  try {
    await run();
  } finally {
    process.env.PATH = original;
  }
}

async function expectGitRootError(directory: string, message: RegExp): Promise<void> {
  try {
    await gitRoot(directory);
    throw new Error("expected gitRoot to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toMatch(message);
  }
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
