import { execFileSync } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactroveProjectsClient } from "@factrove/api-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../src/cli-error.js";
import { parseGitRemoteUrl, runProjectInit } from "../src/project-init.command.js";

const cleanup: Array<() => Promise<void>> = [];
const copyFileFailure = vi.hoisted(() => ({
  code: null as string | null,
  destinationContent: null as string | null,
}));
const linkFailure = vi.hoisted(() => ({ code: null as string | null }));
const stagingFailure = vi.hoisted(() => ({ code: null as string | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (sourcePath: string, destinationPath: string, mode?: number) => {
      const code = copyFileFailure.code;
      if (code !== null) {
        if (copyFileFailure.destinationContent !== null) {
          await actual.writeFile(destinationPath, copyFileFailure.destinationContent, { encoding: "utf8" });
        }
        throw Object.assign(new Error(`simulated ${code} copy failure`), { code });
      }
      return actual.copyFile(sourcePath, destinationPath, mode);
    },
    link: async (sourcePath: string, destinationPath: string) => {
      const code = linkFailure.code;
      if (code !== null) {
        throw Object.assign(new Error(`simulated ${code} link failure`), { code });
      }
      return actual.link(sourcePath, destinationPath);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const code = stagingFailure.code;
      if (code !== null) {
        throw Object.assign(new Error(`simulated ${code} open failure`), { code });
      }
      return actual.open(...args);
    },
  };
});

afterEach(async () => {
  copyFileFailure.code = null;
  copyFileFailure.destinationContent = null;
  linkFailure.code = null;
  stagingFailure.code = null;
  await Promise.all(cleanup.splice(0).map((remove) => remove()));
});

describe("git remote URL parsing", () => {
  const expected = {
    repositoryProviderDomain: "github.com",
    repositoryId: "acme/acme-backend",
  };

  it("parses https URLs with and without a .git suffix", () => {
    expect(parseGitRemoteUrl("https://github.com/acme/acme-backend.git")).toEqual(expected);
    expect(parseGitRemoteUrl("https://github.com/acme/acme-backend")).toEqual(expected);
    expect(parseGitRemoteUrl(" https://github.com/acme/acme-backend.git/ ")).toEqual(expected);
  });

  it("parses ssh URLs including self-hosted domains with ports", () => {
    expect(parseGitRemoteUrl("ssh://git@github.com/acme/acme-backend.git")).toEqual(expected);
    expect(parseGitRemoteUrl("ssh://git@git.example.com:2222/acme/acme-backend.git")).toEqual({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
    expect(parseGitRemoteUrl("ssh://git@git.example.com:2222/acme/acme-backend")).toEqual({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("parses scp-like URLs and strips the user", () => {
    expect(parseGitRemoteUrl("git@github.com:acme/acme-backend.git")).toEqual(expected);
    expect(parseGitRemoteUrl("git@git.example.com:acme/acme-backend")).toEqual({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
    expect(parseGitRemoteUrl("git@git.example.com:/acme/acme-backend.git")).toEqual({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("parses git:// URLs and strips ports from https URLs", () => {
    expect(parseGitRemoteUrl("git://github.com/acme/acme-backend.git")).toEqual(expected);
    expect(parseGitRemoteUrl("https://git.example.com:8443/acme/acme-backend.git")).toEqual({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("parses self-hosted http URLs and strips user info and port", () => {
    expect(parseGitRemoteUrl("http://user:secret@git.example.com:8080/acme/acme-backend.git")).toEqual({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("strips user info and normalizes domain and repository slug", () => {
    expect(parseGitRemoteUrl("https://user:secret@GitHub.com/Acme/Acme-Backend.git")).toEqual({
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
    expect(parseGitRemoteUrl("ssh://git@GitLab.com/Acme/Sub-Group/Acme-Backend.git")).toEqual({
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/sub-group/acme-backend",
    });
  });

  it("rejects empty, unsupported, or invalid remote URLs without leaking credentials", () => {
    expectFailure("", /empty/);
    expectFailure("file:///tmp/acme/acme-backend.git", /Unsupported git remote scheme "file:"/);
    expectFailure("/tmp/acme/acme-backend", /Could not parse the git remote URL/);
    expectFailure("https://github.com/acme", /slash-separated/);
    expectFailure("https://bad_host/acme/repo.git", /hostname/);
    try {
      parseGitRemoteUrl("https://user:secret@github.com/acme/repo.git");
    } catch {
      throw new Error("valid URL should not throw");
    }
  });
});

describe("factrove project init config publishing", () => {
  it("refuses a symlinked factrove.json with --force and leaves its target unchanged", async () => {
    const root = await makeGitRepo();
    const targetDirectory = await makeTemp();
    const configPath = join(root, "factrove.json");
    const targetPath = join(targetDirectory, "outside.json");
    const targetContents = '{"projectId":"outside"}\n';
    await writeFile(targetPath, targetContents);
    await symlink(targetPath, configPath);
    let apiCalled = false;
    const client = {
      listProjects: async () => {
        apiCalled = true;
        throw new Error("listProjects should not be called");
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: true,
        yes: true,
        name: null,
      }, client)),
      `factrove.json at ${configPath} is not a regular file; symlinks, directories, and other special files are refused even with --force.`,
    );
    expect(apiCalled).toBe(false);
    expect((await lstat(configPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(targetPath, "utf8")).toBe(targetContents);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("does not overwrite an existing factrove.json without --force", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const existing = `${JSON.stringify({
      projectId: "33333333-3333-4333-8333-333333333333",
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/old",
    }, null, 2)}\n`;
    await writeFile(configPath, existing);
    let apiCalled = false;
    const client = {
      listProjects: async () => {
        apiCalled = true;
        throw new Error("listProjects should not be called");
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client)),
      `factrove.json already exists at ${configPath}. Pass --force to overwrite it.`,
    );
    expect(apiCalled).toBe(false);
    expect(await readFile(configPath, "utf8")).toBe(existing);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("creates factrove.json exclusively when no target exists", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const projectId = "22222222-2222-4222-8222-222222222222";
    let createdRequest: unknown;
    const client = {
      listProjects: async () => ({ items: [] }),
      createProject: async (request: unknown) => {
        createdRequest = request;
        return { project: { id: projectId } };
      },
    } as unknown as FactroveProjectsClient;

    await inDirectory(root, () => runProjectInit({
      apiUrl: "http://127.0.0.1:3999",
      json: true,
      force: false,
      yes: true,
      name: null,
    }, client));

    expect(createdRequest).toEqual({
      name: "acme-backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
    expect(await readFile(configPath, "utf8")).toBe(`${JSON.stringify({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }, null, 2)}\n`);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("reports an existing factrove.json when publication hits EEXIST", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const existing = `${JSON.stringify({
      projectId: "33333333-3333-4333-8333-333333333333",
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/old",
    }, null, 2)}\n`;
    let apiMutated = false;
    const client = {
      listProjects: async () => ({ items: [] }),
      createProject: async () => {
        apiMutated = true;
        await writeFile(configPath, existing);
        return { project: { id: "22222222-2222-4222-8222-222222222222" } };
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client)),
      `factrove.json already exists at ${configPath}. Pass --force to overwrite it.`,
    );
    expect(apiMutated).toBe(true);
    expect(await readFile(configPath, "utf8")).toBe(existing);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("falls back to COPYFILE_EXCL for unsupported hard-link errors", async () => {
    for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EISDIR"]) {
      linkFailure.code = code;
      const root = await makeGitRepo();
      const configPath = join(root, "factrove.json");
      const projectId = "22222222-2222-4222-8222-222222222222";
      const client = {
        listProjects: async () => ({
          items: [{
            id: projectId,
            repositoryProviderDomain: "github.com",
            repositoryId: "acme/acme-backend",
          }],
        }),
      } as unknown as FactroveProjectsClient;

      await inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client));

      expect(await readFile(configPath, "utf8")).toBe(`${JSON.stringify({
        projectId,
        repositoryProviderDomain: "github.com",
        repositoryId: "acme/acme-backend",
      }, null, 2)}\n`);
      expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
    }
  });

  it("reports an existing factrove.json when COPYFILE_EXCL fallback hits EEXIST", async () => {
    linkFailure.code = "ENOTSUP";
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const existing = `${JSON.stringify({
      projectId: "33333333-3333-4333-8333-333333333333",
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/old",
    }, null, 2)}\n`;
    let apiMutated = false;
    const client = {
      listProjects: async () => ({ items: [] }),
      createProject: async () => {
        apiMutated = true;
        await writeFile(configPath, existing);
        return { project: { id: "22222222-2222-4222-8222-222222222222" } };
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client)),
      `factrove.json already exists at ${configPath}. Pass --force to overwrite it.`,
    );
    expect(apiMutated).toBe(true);
    expect(await readFile(configPath, "utf8")).toBe(existing);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("keeps temp-file replacement with --force", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const projectId = "22222222-2222-4222-8222-222222222222";
    await writeFile(configPath, "old\n");
    const client = {
      listProjects: async () => ({
        items: [{
          id: projectId,
          repositoryProviderDomain: "github.com",
          repositoryId: "acme/acme-backend",
        }],
      }),
    } as unknown as FactroveProjectsClient;

    await inDirectory(root, () => runProjectInit({
      apiUrl: "http://127.0.0.1:3999",
      json: true,
      force: true,
      yes: true,
      name: null,
    }, client));

    expect(await readFile(configPath, "utf8")).toBe(`${JSON.stringify({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }, null, 2)}\n`);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("does not publish or delete a staging entry replaced during the API wait", async () => {
    for (const force of [false, true]) {
      const root = await makeGitRepo();
      const configPath = join(root, "factrove.json");
      const existing = "existing config\n";
      if (force) {
        await writeFile(configPath, existing);
      }
      const replacementContents = "replacement staging contents\n";
      let tempPath: string | undefined;
      const client = {
        listProjects: async () => {
          const tempName = (await readdir(root)).find((name) => name.includes(".tmp"));
          if (tempName === undefined) {
            throw new Error("staging temp file not found");
          }
          tempPath = join(root, tempName);
          await rm(tempPath);
          await writeFile(tempPath, replacementContents);
          return {
            items: [{
              id: "22222222-2222-4222-8222-222222222222",
              repositoryProviderDomain: "github.com",
              repositoryId: "acme/acme-backend",
            }],
          };
        },
      } as unknown as FactroveProjectsClient;

      await expectCliError(
        () => inDirectory(root, () => runProjectInit({
          apiUrl: "http://127.0.0.1:3999",
          json: true,
          force,
          yes: true,
          name: null,
        }, client)),
        `The staging file changed while writing factrove.json at ${configPath}; rerun \`factrove project init\`.`,
      );
      if (tempPath === undefined) {
        throw new Error("staging temp file was not replaced");
      }
      expect(await readFile(tempPath, "utf8")).toBe(replacementContents);
      if (force) {
        expect(await readFile(configPath, "utf8")).toBe(existing);
      } else {
        await expect(lstat(configPath)).rejects.toThrow();
      }
    }
  });

  it("preserves a concurrently published factrove.json when copy fallback fails", async () => {
    linkFailure.code = "ENOTSUP";
    copyFileFailure.code = "ENOSPC";
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const concurrent = `${JSON.stringify({
      projectId: "33333333-3333-4333-8333-333333333333",
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/old",
    }, null, 2)}\n`;
    copyFileFailure.destinationContent = concurrent;
    const client = {
      listProjects: async () => ({ items: [] }),
      createProject: async () => ({
        project: { id: "22222222-2222-4222-8222-222222222222" },
      }),
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client)),
      `Could not write factrove.json at ${configPath}: simulated ENOSPC copy failure`,
    );
    expect(await readFile(configPath, "utf8")).toBe(concurrent);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("does not call the API when staging factrove.json fails before mutation", async () => {
    stagingFailure.code = "EACCES";
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    let apiCalled = false;
    const client = {
      listProjects: async () => {
        apiCalled = true;
        throw new Error("listProjects should not be called");
      },
      createProject: async () => {
        apiCalled = true;
        throw new Error("createProject should not be called");
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client)),
      `Could not write factrove.json at ${configPath}: simulated EACCES open failure`,
    );
    expect(apiCalled).toBe(false);
    await expect(lstat(configPath)).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("does not call the API when staging factrove.json fails before a --force mutation", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const existing = "old\n";
    await writeFile(configPath, existing);
    stagingFailure.code = "EACCES";
    let apiCalled = false;
    const client = {
      listProjects: async () => {
        apiCalled = true;
        throw new Error("listProjects should not be called");
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: true,
        yes: true,
        name: null,
      }, client)),
      `Could not write factrove.json at ${configPath}: simulated EACCES open failure`,
    );
    expect(apiCalled).toBe(false);
    expect(await readFile(configPath, "utf8")).toBe(existing);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("removes the staging temp file when the project mutation fails", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const client = {
      listProjects: async () => ({ items: [] }),
      createProject: async () => {
        throw new Error("simulated create failure");
      },
    } as unknown as FactroveProjectsClient;

    await expect(
      inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: true,
        force: false,
        yes: true,
        name: null,
      }, client)),
    ).rejects.toThrow("simulated create failure");
    await expect(lstat(configPath)).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("preserves surrounding whitespace in caller ids when matching eligible projects", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    const callerId = " caller-id-with-spaces ";
    const unlinkedId = "11111111-1111-4111-8111-111111111111";
    let created = false;
    const client = {
      listProjects: async () => ({
        items: [{
          id: unlinkedId,
          name: "Existing notes",
          repositoryProviderDomain: null,
          repositoryId: null,
          createdByUserId: callerId,
        }],
      }),
      getContext: async () => ({
        user: { id: callerId, name: "Caller" },
        organization: null,
      }),
      createProject: async () => {
        created = true;
        return { project: { id: "22222222-2222-4222-8222-222222222222" } };
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: false,
        force: false,
        yes: false,
        name: null,
      }, client)),
      `No project matches github.com/acme/acme-backend. Unlinked projects created by you:\n  Existing notes (${unlinkedId})\nRerun with --link <name|id> to link one, or pass --yes to create a new project.`,
    );
    expect(created).toBe(false);
    await expect(lstat(configPath)).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("treats a blank caller id as a failed lookup when eligibility is required", async () => {
    const root = await makeGitRepo();
    const configPath = join(root, "factrove.json");
    let created = false;
    const client = {
      listProjects: async () => ({
        items: [{
          id: "11111111-1111-4111-8111-111111111111",
          name: "Existing notes",
          repositoryProviderDomain: null,
          repositoryId: null,
        }],
      }),
      getContext: async () => ({
        user: { id: "   ", name: "Blank caller" },
        organization: null,
      }),
      createProject: async () => {
        created = true;
        return { project: { id: "22222222-2222-4222-8222-222222222222" } };
      },
    } as unknown as FactroveProjectsClient;

    await expectCliError(
      () => inDirectory(root, () => runProjectInit({
        apiUrl: "http://127.0.0.1:3999",
        json: false,
        force: false,
        yes: false,
        name: null,
      }, client)),
      "Could not determine the caller identity.",
    );
    expect(created).toBe(false);
    await expect(lstat(configPath)).rejects.toThrow();
  });
});

function expectFailure(value: string, message: RegExp): void {
  try {
    parseGitRemoteUrl(value);
    throw new Error(`expected parseGitRemoteUrl to reject ${JSON.stringify(value)}`);
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain("secret");
  }
}

async function expectCliError(run: () => Promise<void>, message: string): Promise<void> {
  try {
    await run();
    throw new Error("expected project init to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toBe(message);
  }
}

async function makeTemp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factrove-project-init-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeGitRepo(): Promise<string> {
  const directory = await makeTemp();
  execFileSync("git", ["init", "-q"], { cwd: directory });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/acme-backend.git"], { cwd: directory });
  return directory;
}

async function inDirectory<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const original = process.cwd();
  process.chdir(directory);
  try {
    return await run();
  } finally {
    process.chdir(original);
  }
}
