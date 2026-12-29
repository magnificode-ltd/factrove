import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cliPackageVersion } from "../src/cli-version.js";
import { helpText } from "../src/parse-args.js";

const cliPath = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const launcherPath = fileURLToPath(new URL("../../../scripts/factrove.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const fixturePath = join(repoRoot, "fixtures", "hello.html");

const artifactId = "123e4567-e89b-42d3-a456-426614174000";
const projectId = "22222222-2222-4222-8222-222222222222";
const otherProjectId = "33333333-3333-4333-8333-333333333333";
const teammateProjectId = "44444444-4444-4444-8444-444444444444";
const missingRepoHint = "Hint: run `factrove project init` to link this repository to a project.\n";

type CapturedRequest = {
  method: string | undefined;
  url: string | undefined;
  contentType: string;
  authorization: string;
  body: Buffer;
};

type Stub = {
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
};

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

describe("factrove upload", () => {
  it("uploads the file basename and bytes and prints only the artifact id", async () => {
    const fixture = await readFile(fixturePath);
    const stub = await startStub(() => accepted(fixture.byteLength));
    const result = await runCli(["upload", "fixtures/hello.html"], { cwd: repoRoot, env: { FACTROVE_API_URL: stub.url } });

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe(`${artifactId}\n`);
    expect(result.stderr).toBe(missingRepoHint);
    expect(stub.requests).toHaveLength(1);
    const request = stub.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("/api/v1/artifacts");
    expect(request?.authorization).toBe("Bearer ftrv_test_key");
    expect(result.stdout).not.toContain("ftrv_test_key");
    expect(request?.contentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    const parts = multipartParts(request?.contentType ?? "", request?.body ?? Buffer.alloc(0));
    const file = parts.find((part) => part.name === "file");
    expect(file?.contentType).toBe("text/html");
    const access = parts.find((part) => part.name === "accessType");
    expect(file?.filename).toBe("hello.html");
    expect(file?.data.equals(fixture)).toBe(true);
    expect(access?.data.toString("utf8")).toBe("private");
    expect(parts.find((part) => part.name === "type")).toBeUndefined();
    expect(parts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(request?.body.includes(Buffer.from("fixtures/hello.html"))).toBe(false);
    expect(result.stdout).not.toMatch(/Nest|ERROR|LOG/);
  });

  it("uploads markdown and skips the content check only with --force", async () => {
    const directory = await makeTemp();
    const notes = join(directory, "notes.md");
    const disguised = join(directory, "page.md");
    const prose = join(directory, "prose.html");
    await writeFile(notes, "# Notes\n");
    await writeFile(disguised, "<!doctype html><html><body>hi</body></html>");
    await writeFile(prose, "# Just text\n");
    const stub = await startStub(() => accepted(8));

    const uploaded = await runCli(["upload", notes, "--api-url", stub.url]);
    expect(uploaded.code).toBe(0);
    const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "file")).toMatchObject({
      filename: "notes.md",
      contentType: "text/markdown",
    });

    const rejected = await runCli(["upload", disguised, "--api-url", stub.url]);
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("does not match the .md extension");
    expect(rejected.stderr).toContain("--force");
    const htmlRejected = await runCli(["upload", prose, "--api-url", stub.url]);
    expect(htmlRejected.stderr).toContain("does not contain any HTML tags");

    const forced = await runCli(["upload", disguised, "--force", "--artifactId", artifactId, "--api-url", stub.url]);
    expect(forced.code).toBe(0);
    expect(stub.requests[1]?.method).toBe("PUT");
    const forcedParts = multipartParts(stub.requests[1]?.contentType ?? "", stub.requests[1]?.body ?? Buffer.alloc(0));
    expect(forcedParts.find((part) => part.name === "file")?.contentType).toBe("text/markdown");
  });

  it("replaces an existing artifact and prints the same id", async () => {
    const fixture = await readFile(fixturePath);
    const stub = await startStub(() => ({ status: 200, body: created(fixture.byteLength) }));
    const result = await runCli(
      ["upload", "fixtures/hello.html", "--artifactId", artifactId, "--output", "text"],
      { cwd: repoRoot, env: { FACTROVE_API_URL: stub.url } },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${artifactId}\n`);
    expect(result.stderr).toBe("");
    expect(stub.requests).toHaveLength(1);
    const request = stub.requests[0];
    expect(request?.method).toBe("PUT");
    expect(request?.url).toBe(`/api/v1/artifacts/${artifactId}/content`);
    const parts = multipartParts(request?.contentType ?? "", request?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "file")?.data.equals(fixture)).toBe(true);
    expect(parts.find((part) => part.name === "accessType")).toBeUndefined();
    expect(parts.find((part) => part.name === "type")).toBeUndefined();

    const json = await runCli(
      ["upload", "fixtures/hello.html", "--artifactId", artifactId, "--json", "--api-url", stub.url],
      { cwd: repoRoot },
    );
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).artifact.id).toBe(artifactId);

    const rejected = await runCli(
      ["upload", "fixtures/hello.html", "--artifactId", artifactId, "--access", "org_shared", "--api-url", stub.url],
      { cwd: repoRoot },
    );
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toMatch(/cannot be used with --artifactId/);
    expect(stub.requests).toHaveLength(2);
  });

  it("sends --type on create and on replace, and omits it when the flag is absent", async () => {
    const stub = await startStub(() => accepted(12));
    const createdUpload = await runCli(["upload", fixturePath, "--type", "tech_spec", "--api-url", stub.url]);
    expect(createdUpload.code).toBe(0);
    const createdParts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(createdParts.find((part) => part.name === "type")?.data.toString("utf8")).toBe("tech_spec");

    const replaced = await runCli([
      "upload",
      fixturePath,
      "--artifactId",
      artifactId,
      "--type",
      "general",
      "--api-url",
      stub.url,
    ]);
    expect(replaced.code).toBe(0);
    const replacedParts = multipartParts(stub.requests[1]?.contentType ?? "", stub.requests[1]?.body ?? Buffer.alloc(0));
    expect(stub.requests[1]?.method).toBe("PUT");
    expect(replacedParts.find((part) => part.name === "type")?.data.toString("utf8")).toBe("general");
    expect(replacedParts.find((part) => part.name === "accessType")).toBeUndefined();
  });

  it("sends --name on create and on replace, and omits it when the flag is absent", async () => {
    const stub = await startStub(() => accepted(12));
    const named = await runCli(["upload", fixturePath, "--name", "X launch calendar", "--api-url", stub.url]);
    expect(named.code).toBe(0);
    const createdParts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(createdParts.find((part) => part.name === "name")?.data.toString("utf8")).toBe("X launch calendar");

    const replaced = await runCli([
      "upload",
      fixturePath,
      "--artifactId",
      artifactId,
      "--name",
      "Renamed calendar",
      "--api-url",
      stub.url,
    ]);
    expect(replaced.code).toBe(0);
    const replacedParts = multipartParts(stub.requests[1]?.contentType ?? "", stub.requests[1]?.body ?? Buffer.alloc(0));
    expect(stub.requests[1]?.method).toBe("PUT");
    expect(replacedParts.find((part) => part.name === "name")?.data.toString("utf8")).toBe("Renamed calendar");

    const kept = await runCli(["upload", fixturePath, "--artifactId", artifactId, "--api-url", stub.url]);
    expect(kept.code).toBe(0);
    const keptParts = multipartParts(stub.requests[2]?.contentType ?? "", stub.requests[2]?.body ?? Buffer.alloc(0));
    expect(keptParts.find((part) => part.name === "name")).toBeUndefined();
  });

  it("sends org_shared and prints the response envelope on one line", async () => {
    const directory = await makeTemp();
    const source = join(directory, "my report.html");
    const contents = Buffer.from("<h1>Report</h1>");
    await writeFile(source, contents);
    const body = created(contents.byteLength, "org_shared");
    const stub = await startStub(() => ({ status: 201, body }));
    const result = await runCli(["upload", source, "--access", "org_shared", "--json", "--api-url", stub.url]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe(missingRepoHint);
    expect(result.stdout).toBe(`${JSON.stringify(body)}\n`);
    expect(JSON.parse(result.stdout)).toEqual(body);
    const request = stub.requests[0];
    const parts = multipartParts(request?.contentType ?? "", request?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "file")).toMatchObject({ filename: "my report.html" });
    expect(parts.find((part) => part.name === "file")?.data.equals(contents)).toBe(true);
    expect(parts.find((part) => part.name === "accessType")?.data.toString("utf8")).toBe("org_shared");
    expect(parts.find((part) => part.name === "name")).toBeUndefined();
    expect(request?.body.includes(Buffer.from(directory))).toBe(false);
  });

  it("prefers --api-url over FACTROVE_API_URL and accepts an origin that already includes /api/v1", async () => {
    const selected = await startStub(() => accepted(1));
    const ignored = await startStub(() => {
      throw new Error("FACTROVE_API_URL was used instead of --api-url");
    });
    const preferred = await runCli(
      ["upload", fixturePath, "--api-url", `${selected.url}/api/v1`],
      { env: { FACTROVE_API_URL: ignored.url } },
    );
    expect(preferred.code).toBe(0);
    expect(selected.requests).toHaveLength(1);
    expect(selected.requests[0]?.url).toBe("/api/v1/artifacts");
    expect(ignored.requests).toHaveLength(0);

    const fromEnv = await runCli(["upload", fixturePath], { env: { FACTROVE_API_URL: selected.url } });
    expect(fromEnv.code).toBe(0);
    expect(selected.requests).toHaveLength(2);
  });

  it("sends an explicit profile's key to that profile's origin when the dev env file names another origin", async () => {
    const profileStub = await startStub(() => accepted(1));
    const fileStub = await startStub(() => {
      throw new Error("the dev env file origin received the profile key");
    });
    const directory = await makeTemp();
    await writeProfile(directory, "prod", "ftrv_PROD_SECRET", profileStub.url);
    const envFile = await writeCliEnvFile(
      [
        `FACTROVE_API_URL=${fileStub.url}`,
        "FACTROVE_API_KEY=ftrv_from_file",
        "FACTROVE_PROFILE=default",
        "FACTROVE_CONFIG_DIR=/tmp/should-not-redirect",
        "DATABASE_URL=postgresql://secret",
      ].join("\n"),
    );
    const result = await runLauncher(["upload", fixturePath, "--profile", "prod"], {
      env: devFileEnv(envFile, directory, { FACTROVE_API_KEY: "ftrv_from_env" }),
    });

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("ftrv_PROD_SECRET");
    expect(result.stdout).not.toContain("ftrv_from_file");
    expect(profileStub.requests).toHaveLength(1);
    expect(profileStub.requests[0]?.authorization).toBe("Bearer ftrv_PROD_SECRET");
    expect(fileStub.requests).toHaveLength(0);
  });

  it("keeps a profile selected by FACTROVE_PROFILE ahead of the dev env file origin", async () => {
    const profileStub = await startStub(() => accepted(1));
    const fileStub = await startStub(() => {
      throw new Error("the dev env file origin received the profile key");
    });
    const directory = await makeTemp();
    await writeProfile(directory, "prod", "ftrv_PROD_SECRET", profileStub.url);
    const envFile = await writeCliEnvFile(`FACTROVE_API_URL=${fileStub.url}\nFACTROVE_PROFILE=default\nFACTROVE_API_KEY=ftrv_from_file\n`);
    const result = await runLauncher(["upload", fixturePath], {
      env: devFileEnv(envFile, directory, { FACTROVE_PROFILE: "prod", FACTROVE_API_KEY: "" }),
    });

    expect(result.code).toBe(0);
    expect(profileStub.requests).toHaveLength(1);
    expect(profileStub.requests[0]?.authorization).toBe("Bearer ftrv_PROD_SECRET");
    expect(fileStub.requests).toHaveLength(0);
  });

  it("lets FACTROVE_PROFILE from the dev env file select a profile whose api_url wins over that file", async () => {
    const profileStub = await startStub(() => accepted(1));
    const fileStub = await startStub(() => {
      throw new Error("the dev env file origin received the profile key");
    });
    const directory = await makeTemp();
    await writeProfile(directory, "prod", "ftrv_PROD_SECRET", profileStub.url);
    const envFile = await writeCliEnvFile(`FACTROVE_API_URL=${fileStub.url}\nFACTROVE_PROFILE=prod\nFACTROVE_API_KEY=ftrv_from_file\n`);
    const result = await runLauncher(["upload", fixturePath], {
      env: devFileEnv(envFile, directory, { FACTROVE_API_KEY: "" }),
    });

    expect(result.code).toBe(0);
    expect(profileStub.requests).toHaveLength(1);
    expect(profileStub.requests[0]?.authorization).toBe("Bearer ftrv_PROD_SECRET");
    expect(fileStub.requests).toHaveLength(0);
  });

  it("uses the dev env file origin when the selected profile has no api_url", async () => {
    const stub = await startStub(() => accepted(1));
    const directory = await makeTemp();
    await writeProfile(directory, "default", "ftrv_from_profile");
    const envFile = await writeCliEnvFile(`FACTROVE_API_URL=${stub.url}\nFACTROVE_API_KEY=ftrv_from_file\nDATABASE_URL=postgresql://secret\n`);
    const result = await runLauncher(["upload", fixturePath], {
      env: devFileEnv(envFile, directory, { FACTROVE_API_KEY: "" }),
    });

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("ftrv_from_profile");
    expect(result.stdout).not.toContain("ftrv_from_file");
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.authorization).toBe("Bearer ftrv_from_profile");
  });

  it("lets --api-url and FACTROVE_API_URL win over the dev env file", async () => {
    const selected = await startStub(() => accepted(1));
    const fromFile = await startStub(() => {
      throw new Error("the dev env file was used instead of the flag or the environment");
    });
    const envFile = await writeCliEnvFile(`FACTROVE_API_URL=${fromFile.url}\nFACTROVE_API_KEY=ftrv_from_file\n`);
    const flagged = await runLauncher(["upload", fixturePath, "--api-url", selected.url], {
      env: devFileEnv(envFile, undefined, {}),
    });
    expect(flagged.code).toBe(0);
    expect(selected.requests).toHaveLength(1);
    expect(selected.requests[0]?.authorization).toBe("Bearer ftrv_test_key");
    expect(fromFile.requests).toHaveLength(0);

    const fromEnv = await runLauncher(["upload", fixturePath], {
      env: devFileEnv(envFile, undefined, { FACTROVE_API_URL: selected.url, FACTROVE_API_KEY: "ftrv_from_env" }),
    });
    expect(fromEnv.code).toBe(0);
    expect(selected.requests).toHaveLength(2);
    expect(selected.requests[1]?.authorization).toBe("Bearer ftrv_from_env");
    expect(fromFile.requests).toHaveLength(0);
  });

  it("ignores an API key in the dev env file", async () => {
    const stub = await startStub(() => {
      throw new Error("the dev env file supplied an API key");
    });
    const envFile = await writeCliEnvFile(`FACTROVE_API_URL=${stub.url}\nFACTROVE_API_KEY=ftrv_from_file\n`);
    const result = await runLauncher(["upload", fixturePath], {
      env: devFileEnv(envFile, undefined, { FACTROVE_API_KEY: "" }),
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("An API key is required");
    expect(result.stderr).not.toContain("ftrv_from_file");
    expect(stub.requests).toHaveLength(0);
  });

  it("ignores the dev env file when the built CLI is started directly", async () => {
    const profileStub = await startStub(() => accepted(1));
    const fileStub = await startStub(() => {
      throw new Error("dist/main.js read the dev env file");
    });
    const directory = await makeTemp();
    await writeProfile(directory, "prod", "ftrv_PROD_SECRET", profileStub.url);
    const envFile = await writeCliEnvFile(`FACTROVE_API_URL=${fileStub.url}\nFACTROVE_API_KEY=ftrv_from_file\nFACTROVE_PROFILE=default\n`);
    const built = await readFile(cliPath, "utf8");
    expect(built).not.toContain("loadCliEnv");
    expect(built).not.toContain("parseEnv");
    const result = await runCli(["upload", fixturePath, "--profile", "prod"], {
      env: devFileEnv(envFile, directory, { FACTROVE_API_KEY: "ftrv_from_env" }),
    });

    expect(result.code).toBe(0);
    expect(profileStub.requests).toHaveLength(1);
    expect(profileStub.requests[0]?.authorization).toBe("Bearer ftrv_PROD_SECRET");
    expect(fileStub.requests).toHaveLength(0);
  });

  it("prints help when the dev env file cannot be read", async () => {
    const unreadable = await unreadableEnvPath();
    const help = await runLauncher(["--help"], { env: { FACTROVE_CLI_ENV_FILE: unreadable } });
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
    expect(help.stdout).toBe(helpText(null));

    const commandHelp = await runLauncher(["upload", "--help"], { env: { FACTROVE_CLI_ENV_FILE: unreadable } });
    expect(commandHelp.code).toBe(0);
    expect(commandHelp.stdout).toBe(helpText("upload"));
  });

  it("prints the version when the dev env file cannot be read", async () => {
    const unreadable = await unreadableEnvPath();
    const version = `${cliPackageVersion()}\n`;
    for (const args of [["--version"], ["-v"]]) {
      const result = await runLauncher(args, {
        env: { FACTROVE_CLI_ENV_FILE: unreadable, FACTROVE_API_KEY: "" },
      });
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(version);
    }
  });

  it("reports an unreadable dev env file as a CLI error and honors --json", async () => {
    const unreadable = await unreadableEnvPath();
    const json = await runLauncher(["upload", fixturePath, "--json"], {
      env: { FACTROVE_CLI_ENV_FILE: unreadable, FACTROVE_API_KEY: "" },
    });
    expect(json.code).toBe(1);
    expect(json.stdout).toBe("");
    expect(JSON.parse(json.stderr)).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: `Could not read the CLI environment file at ${unreadable}.`,
      },
    });

    const plain = await runLauncher(["upload", fixturePath], {
      env: { FACTROVE_CLI_ENV_FILE: unreadable, FACTROVE_API_KEY: "" },
    });
    expect(plain.code).toBe(1);
    expect(plain.stderr).toBe(`INVALID_INPUT: Could not read the CLI environment file at ${unreadable}.\n`);
  });

  it("sends a filename containing %22, %0A, or %0D without rewriting it", async () => {
    const directory = await makeTemp();
    const names = ["report%22draft.html", "report%0Adraft.html", "report%0Ddraft.html"];
    for (const name of names) {
      await writeFile(join(directory, name), "<p>percent</p>");
      const stub = await startStub(() => accepted(10));
      const result = await runCli(["upload", name, "--api-url", stub.url], { cwd: directory });
      expect(result.code).toBe(0);
      const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
      expect(parts.find((part) => part.name === "file")?.filename).toBe(name);
    }
  });

  it("resolves a relative path from the process directory and ignores INIT_CWD", async () => {
    const directory = await makeTemp();
    await writeFile(join(directory, "note.html"), "<p>here</p>");
    const stub = await startStub(() => accepted(1));
    const result = await runCli(["upload", "./note.html", "--api-url", stub.url], {
      cwd: directory,
      env: { INIT_CWD: repoRoot },
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${artifactId}\n`);
    const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "file")?.filename).toBe("note.html");

    const ignored = await runCli(["upload", "./fixtures/hello.html", "--api-url", stub.url], {
      cwd: directory,
      env: { INIT_CWD: repoRoot },
    });
    expect(ignored.code).toBe(1);
    expect(ignored.stderr).toBe(`FILE_NOT_FOUND: No such file: ${resolve(directory, "fixtures/hello.html")}\n`);
    expect(stub.requests).toHaveLength(1);
  });

  it("prints help and exits without an error", async () => {
    const result = await runCli(["upload", "--help"]);
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(helpText("upload"));
  });

  it("prints the package version and does not call the API", async () => {
    const port = await closedPort();
    const version = `${cliPackageVersion()}\n`;
    const env = {
      FACTROVE_API_KEY: "",
      FACTROVE_API_URL: `http://127.0.0.1:${port}`,
      FACTROVE_CONFIG_DIR: "/tmp/factrove-version-absent-7044",
    };
    for (const args of [["--version"], ["-v"], ["configure", "-v"]]) {
      const result = await runCli(args, { env });
      expect(result).toMatchObject({ code: 0, signal: null, stderr: "", stdout: version });
    }
  });

  it("writes local failures to stderr and does not call the API", async () => {
    const directory = await makeTemp();
    const empty = join(directory, "empty.html");
    const text = join(directory, "notes.txt");
    const oversize = join(directory, "big.html");
    await writeFile(empty, "");
    await writeFile(text, "<p>notes</p>");
    await writeFile(oversize, Buffer.alloc(10_485_761, 0x61));
    const port = await closedPort();
    const apiUrl = `http://127.0.0.1:${port}`;

    const missing = await runCli(["upload", "missing.html", "--api-url", apiUrl], { cwd: directory });
    expect(missing).toMatchObject({ code: 1, stdout: "", signal: null });
    expect(missing.stderr).toBe(`FILE_NOT_FOUND: No such file: ${resolve(directory, "missing.html")}\n`);

    const jsonMissing = await runCli(["upload", join(directory, "missing.html"), "--json", "--api-url", apiUrl]);
    expect(jsonMissing.code).toBe(1);
    expect(jsonMissing.stdout).toBe("");
    expect(JSON.parse(jsonMissing.stderr)).toEqual({
      error: { code: "FILE_NOT_FOUND", message: `No such file: ${join(directory, "missing.html")}` },
    });

    const directoryResult = await runCli(["upload", directory, "--api-url", apiUrl]);
    expect(directoryResult.stderr).toBe(`INVALID_INPUT: Path is a directory: ${directory}\n`);

    const extension = await runCli(["upload", text, "--api-url", apiUrl]);
    expect(extension.stderr).toBe("INVALID_INPUT: Only .html, .htm, .md, and .markdown files are supported.\n");

    const tooBig = await runCli(["upload", oversize, "--json", "--api-url", apiUrl]);
    expect(JSON.parse(tooBig.stderr)).toEqual({
      error: { code: "INVALID_INPUT", message: "The file exceeds the 10 MiB limit." },
    });

    const blank = await runCli(["upload", empty, "--api-url", apiUrl]);
    expect(blank.stderr).toBe("INVALID_INPUT: The file is empty.\n");

    const badUrl = await runCli(["upload", fixturePath, "--api-url", "localhost:3001"]);
    expect(badUrl.code).toBe(1);
    expect(badUrl.stdout).toBe("");
    expect(badUrl.stderr).toContain(missingRepoHint);
    expect(badUrl.stderr).toMatch(/INVALID_INPUT: API URL must be an absolute HTTP or HTTPS URL\./);
  });

  it("preserves API error codes and does not retry a failed upload", async () => {
    let calls = 0;
    const stub = await startStub(() => {
      calls += 1;
      return {
        status: 503,
        body: { error: { code: "STORAGE_UNAVAILABLE", message: "Object storage is unavailable." } },
      };
    });
    const plain = await runCli(["upload", fixturePath, "--api-url", stub.url]);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toBe(`${missingRepoHint}STORAGE_UNAVAILABLE: Object storage is unavailable.\n`);
    expect(calls).toBe(1);

    const json = await runCli(["upload", fixturePath, "--api-url", stub.url, "--json"]);
    expect(json.stdout).toBe("");
    expect(json.stderr).toBe(
      `${missingRepoHint}${JSON.stringify({ error: { code: "STORAGE_UNAVAILABLE", message: "Object storage is unavailable." } })}\n`,
    );
    expect(calls).toBe(2);
  });

  it("reports an unreachable API as NETWORK_ERROR", async () => {
    const port = await closedPort();
    const result = await runCli(["upload", fixturePath, "--api-url", `http://127.0.0.1:${port}`, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `${missingRepoHint}${JSON.stringify({
        error: {
          code: "NETWORK_ERROR",
          message: `Could not reach the Factrove API at http://127.0.0.1:${port}.`,
        },
      })}\n`,
    );
  });

  it("runs the launcher with the caller directory as the CLI working directory", async () => {
    const elsewhere = await makeTemp();
    const stub = await startStub(() => accepted(1));
    const result = await runCommand(
      process.execPath,
      [launcherPath, "upload", "./fixtures/hello.html", "--api-url", stub.url],
      elsewhere,
      { INIT_CWD: repoRoot },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${artifactId}\n`);
    expect(result.stderr).toBe(missingRepoHint);
    const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "file")?.filename).toBe("hello.html");
  });

  it("runs from the repository root through pnpm factrove", async () => {
    const stub = await startStub(() => accepted(1, "org_shared"));
    const result = await runCommand(
      "pnpm",
      ["factrove", "upload", "./fixtures/hello.html", "--access", "org_shared", "--api-url", stub.url, "--json"],
      repoRoot,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${JSON.stringify(created(1, "org_shared"))}\n`);
    const stderrLines = result.stderr.split("\n").filter((line) => line.length > 0);
    expect(stderrLines.every((line) => line.startsWith("$ ") || line === missingRepoHint.trimEnd())).toBe(true);
    expect(result.stderr).toContain(missingRepoHint);
    expect(result.stderr).not.toMatch(/\[Nest\]|ERROR|NETWORK_ERROR/);
    const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "accessType")?.data.toString("utf8")).toBe("org_shared");
    expect(parts.find((part) => part.name === "file")?.filename).toBe("hello.html");
    expect(stub.requests[0]?.body.includes(Buffer.from("fixtures/hello.html"))).toBe(false);
  });

  it("links a new upload to a project by name or UUID", async () => {
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      if (request.method === "POST" && request.url === "/api/v1/artifacts") {
        return accepted(1);
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const byName = await runCli(["upload", fixturePath, "--project", "ACME BACKEND", "--api-url", stub.url]);
    expect(byName.code).toBe(0);
    expect(byName.stdout).toBe(`${artifactId}\n`);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "POST /api/v1/artifacts",
    ]);
    const namedParts = multipartParts(stub.requests[1]?.contentType ?? "", stub.requests[1]?.body ?? Buffer.alloc(0));
    expect(namedParts.find((part) => part.name === "projectId")?.data.toString("utf8")).toBe(projectId);

    const byId = await runCli(["upload", fixturePath, "--project", projectId, "--api-url", stub.url]);
    expect(byId.code).toBe(0);
    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[2]?.method).toBe("POST");
    expect(stub.requests[2]?.url).toBe("/api/v1/artifacts");
    const idParts = multipartParts(stub.requests[2]?.contentType ?? "", stub.requests[2]?.body ?? Buffer.alloc(0));
    expect(idParts.find((part) => part.name === "projectId")?.data.toString("utf8")).toBe(projectId);
  });

  it("stops upload --project when the project name has no match", async () => {
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(["upload", fixturePath, "--project", "Missing", "--api-url", stub.url]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe('INVALID_INPUT: No project named "Missing". Use the project id instead.\n');
    expect(stub.requests).toHaveLength(1);
  });

  it("explains how to build the CLI when dist is missing", async () => {
    const hidden = `${cliPath}.hidden-for-test`;
    await rename(cliPath, hidden);
    try {
      const result = await runCommand(process.execPath, [launcherPath, "upload", "./fixtures/hello.html"], repoRoot);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("The CLI is not built. From the repository root, run: pnpm --filter @factrove/cli build\n");
    } finally {
      await rename(hidden, cliPath);
    }
  });
});

describe("factrove get", () => {
  const html = "<h1>Hi</h1>";
  const markdown = "# Hi\n";

  it("prints a leading HTML byte order mark", async () => {
    const html = "\uFEFF<p>Hi</p>";
    const stub = await startStub(() => ({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: html,
    }));
    const stdout = await runCliBytes(["get", artifactId, "--api-url", stub.url]);
    expect(stdout.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(stdout.subarray(3).toString("utf8")).toBe("<p>Hi</p>");
  });

  it("prints stored Markdown when get omits --format", async () => {
    const stub = await startStub((request) => {
      expect(request.url).toBe(`/api/v1/artifacts/${artifactId}/content`);
      return { status: 200, contentType: "text/markdown; charset=utf-8", body: markdown };
    });
    const result = await runCli(["get", artifactId, "--api-url", stub.url]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(markdown);
    const json = await runCli(["get", artifactId, "--json", "--api-url", stub.url]);
    expect(JSON.parse(json.stdout)).toEqual({ format: "markdown", mediaType: "text/markdown", content: markdown });
  });

  it("prints stored HTML exactly and does not add a trailing newline", async () => {
    const stub = await startStub((request) => {
      expect(request.method).toBe("GET");
      expect(request.url).toBe(`/api/v1/artifacts/${artifactId}/content`);
      return { status: 200, contentType: "text/html; charset=utf-8", body: html };
    });
    const result = await runCli(["get", artifactId, "--api-url", stub.url]);

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(html);
    expect(result.stdout).not.toMatch(/Nest|ERROR|LOG/);
    expect(stub.requests).toHaveLength(1);
  });

  it("requests rendered HTML when --format html is set on a Markdown artifact", async () => {
    const rendered = "<p>Hi</p>";
    const stub = await startStub((request) => {
      expect(request.url).toBe(`/api/v1/artifacts/${artifactId}/content?format=html`);
      return { status: 200, contentType: "text/html; charset=utf-8", body: rendered };
    });
    const result = await runCli(["get", artifactId, "--format", "html", "--api-url", stub.url]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(rendered);
  });

  it("requests stored HTML when --format html is set on an HTML artifact", async () => {
    const stub = await startStub((request) => {
      expect(request.url).toBe(`/api/v1/artifacts/${artifactId}/content?format=html`);
      return { status: 200, contentType: "text/html; charset=utf-8", body: html };
    });
    const result = await runCli(["get", artifactId, "--format", "html", "--api-url", stub.url]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(html);
    expect(stub.requests).toHaveLength(1);
  });

  it("requests Markdown and prints one JSON line when asked", async () => {
    const stub = await startStub((request) => {
      expect(request.url).toBe(`/api/v1/artifacts/${artifactId}/content?format=markdown`);
      return { status: 200, contentType: "text/markdown; charset=utf-8", body: markdown };
    });
    const plain = await runCli(["get", artifactId, "--format", "markdown", "--api-url", stub.url]);
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe("");
    expect(plain.stdout).toBe(markdown);

    const json = await runCli(["--json", "get", artifactId, "--format=markdown", "--api-url", stub.url]);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    expect(json.stdout).toBe(
      `${JSON.stringify({ format: "markdown", mediaType: "text/markdown", content: markdown })}\n`,
    );
    expect(JSON.parse(json.stdout)).toEqual({ format: "markdown", mediaType: "text/markdown", content: markdown });
    expect(stub.requests).toHaveLength(2);
  });

  it("prefers --api-url over FACTROVE_API_URL", async () => {
    const selected = await startStub(() => ({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: html,
    }));
    const ignored = await startStub(() => {
      throw new Error("FACTROVE_API_URL was used instead of --api-url");
    });
    const result = await runCli(["get", artifactId, "--api-url", `${selected.url}/api/v1`], {
      env: { FACTROVE_API_URL: ignored.url },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(html);
    expect(selected.requests).toHaveLength(1);
    expect(ignored.requests).toHaveLength(0);
  });

  it("passes API errors through and reports an unreachable API", async () => {
    let calls = 0;
    const stub = await startStub(() => {
      calls += 1;
      return {
        status: 404,
        body: { error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." } },
      };
    });
    const missing = await runCli(["get", artifactId, "--api-url", stub.url]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toBe("ARTIFACT_NOT_FOUND: Artifact was not found.\n");
    expect(calls).toBe(1);

    const json = await runCli(["get", artifactId, "--json", "--api-url", stub.url, "--format", "markdown"]);
    expect(json.stdout).toBe("");
    expect(JSON.parse(json.stderr)).toEqual({
      error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." },
    });
    expect(calls).toBe(2);

    const port = await closedPort();
    const offline = await runCli(["get", artifactId, "--api-url", `http://127.0.0.1:${port}`]);
    expect(offline.stdout).toBe("");
    expect(offline.stderr).toBe(`NETWORK_ERROR: Could not reach the Factrove API at http://127.0.0.1:${port}.\n`);
  });

  it("rejects a bad id locally and runs through pnpm factrove", async () => {
    const port = await closedPort();
    const invalid = await runCli(["get", "not-a-uuid", "--api-url", `http://127.0.0.1:${port}`, "--json"]);
    expect(invalid.code).toBe(1);
    expect(invalid.stdout).toBe("");
    expect(JSON.parse(invalid.stderr)).toEqual({
      error: { code: "INVALID_INPUT", message: "Artifact id must be a UUID." },
    });

    const stub = await startStub(() => ({
      status: 200,
      contentType: "text/markdown; charset=utf-8",
      body: markdown,
    }));
    const result = await runCommand(
      "pnpm",
      ["factrove", "get", artifactId, "--format", "markdown", "--api-url", stub.url],
      repoRoot,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(markdown);
    expect(result.stderr.split("\n").filter((line) => line.length > 0).every((line) => line.startsWith("$ "))).toBe(true);
    expect(stub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}/content?format=markdown`);
  });
});

describe("factrove share", () => {
  const token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const shareUrl = `https://library.example.com/share/${artifactId}/${token}`;

  it("prints only the public link and does not print it again on revoke", async () => {
    const stub = await startStub((request) => {
      if (request.method === "DELETE") {
        return { status: 200, body: { share: { shared: false, shareUrl: null, passwordProtected: false } } };
      }
      return { status: 200, body: { share: { shared: true, shareUrl, passwordProtected: false } } };
    });
    const created = await runCli(["share", artifactId, "--api-url", stub.url]);
    expect(created.code).toBe(0);
    expect(created.stdout).toBe(`${shareUrl}\nThis link is not password protected.\n`);
    expect(created.stderr).toBe("");
    expect(stub.requests[0]?.method).toBe("POST");
    expect(stub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}/share`);
    expect(created.stdout).not.toContain("ftrv_test_key");

    const revoked = await runCli(["share", artifactId, "--revoke", "--api-url", stub.url]);
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toBe(`Revoked the public link for ${artifactId}.\n`);
    expect(revoked.stdout).not.toContain(token);
    expect(revoked.stderr).not.toContain(token);
    expect(stub.requests[1]?.method).toBe("DELETE");
  });

  it("prints the share envelope on one line", async () => {
    const body = { share: { shared: true, shareUrl, passwordProtected: false } };
    const stub = await startStub(() => ({ status: 200, body }));
    const result = await runCli(["share", artifactId, "--json", "--api-url", stub.url]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${JSON.stringify(body)}\n`);
    expect(result.stderr).toBe("");
  });

  it("sends a password from stdin without printing it", async () => {
    const password = "correct horse battery";
    const stub = await startStub(() => ({
      status: 200,
      body: { share: { shared: true, shareUrl, passwordProtected: true } },
    }));
    const result = await runCliInput(["share", artifactId, "--password-stdin", "--api-url", stub.url], `${password}\n`);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      `${shareUrl}\nThis link is password protected.\nIf visitors are locked out after too many wrong guesses, revoke, then share again.\n`,
    );
    expect(result.stdout).not.toContain(password);
    expect(result.stderr).toBe("");
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.method).toBe("POST");
    expect(stub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}/share`);
    expect(stub.requests[0]?.contentType).toContain("application/json");
    expect(JSON.parse(stub.requests[0]?.body.toString("utf8") ?? "")).toEqual({ password });
  });

  it("keeps inner whitespace and strips only one trailing newline from stdin", async () => {
    const stub = await startStub(() => ({
      status: 200,
      body: { share: { shared: true, shareUrl, passwordProtected: true } },
    }));
    const result = await runCliInput(
      ["share", artifactId, "--password-stdin", "--api-url", stub.url],
      "  spaced out  \r\n",
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(stub.requests[0]?.body.toString("utf8") ?? "")).toEqual({ password: "  spaced out  " });
  });

  it("rejects a short stdin password before calling the API", async () => {
    const stub = await startStub(() => ({ status: 500, body: {} }));
    const result = await runCliInput(["share", artifactId, "--password-stdin", "--api-url", stub.url, "--json"], "short\n");
    expect(result.code).not.toBe(0);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "INVALID_INPUT", message: "The password must be at least 10 characters." },
    });
    expect(result.stderr).not.toContain("short\n");
    expect(stub.requests).toHaveLength(0);
  });

  it("rejects whitespace and low-entropy stdin passwords before calling the API", async () => {
    const stub = await startStub(() => ({ status: 500, body: {} }));
    const spaces = await runCliInput(
      ["share", artifactId, "--password-stdin", "--api-url", stub.url, "--json"],
      "          \n",
    );
    expect(spaces.code).not.toBe(0);
    expect(JSON.parse(spaces.stderr)).toEqual({
      error: { code: "INVALID_INPUT", message: "Choose a password with letters or numbers." },
    });
    const repeated = await runCliInput(
      ["share", artifactId, "--password-stdin", "--api-url", stub.url, "--json"],
      "ababababab\n",
    );
    expect(repeated.code).not.toBe(0);
    expect(JSON.parse(repeated.stderr)).toEqual({
      error: { code: "INVALID_INPUT", message: "Use at least 4 different characters." },
    });
    expect(stub.requests).toHaveLength(0);
  });

  it("rejects a common stdin password before calling the API", async () => {
    const stub = await startStub(() => ({ status: 500, body: {} }));
    const result = await runCliInput(
      ["share", artifactId, "--password-stdin", "--api-url", stub.url, "--json"],
      "password123\n",
    );
    expect(result.code).not.toBe(0);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "INVALID_INPUT", message: "Choose a less common password." },
    });
    expect(result.stderr).not.toContain("password123");
    expect(stub.requests).toHaveLength(0);
  });

  it("refuses to prompt for --password without a terminal", async () => {
    const stub = await startStub(() => ({ status: 500, body: {} }));
    const result = await runCliInput(["share", artifactId, "--password", "--api-url", stub.url], "piped password\n");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--password needs a terminal");
    expect(stub.requests).toHaveLength(0);
  });

  it("removes the password and keeps the link", async () => {
    const stub = await startStub((request) => {
      if (request.method === "DELETE") {
        return { status: 200, body: { share: { shared: true, shareUrl, passwordProtected: false } } };
      }
      return { status: 200, body: { share: { shared: true, shareUrl, passwordProtected: true } } };
    });
    const result = await runCli(["share", artifactId, "--remove-password", "--api-url", stub.url]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`Removed the password for ${artifactId}.\n`);
    expect(stub.requests[0]?.method).toBe("GET");
    expect(stub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}/share`);
    expect(stub.requests[1]?.method).toBe("DELETE");
    expect(stub.requests[1]?.url).toBe(`/api/v1/artifacts/${artifactId}/share/password`);
  });

  it("does not claim to remove a password that was not set", async () => {
    const missing = await startStub(() => ({
      status: 200,
      body: { share: { shared: false, shareUrl: null, passwordProtected: false } },
    }));
    const missingResult = await runCli(["share", artifactId, "--remove-password", "--api-url", missing.url]);
    expect(missingResult.code).toBe(0);
    expect(missingResult.stdout).toBe("This artifact is not shared.\n");
    expect(missing.requests).toHaveLength(1);
    expect(missing.requests[0]?.method).toBe("GET");

    const open = await startStub(() => ({
      status: 200,
      body: { share: { shared: true, shareUrl, passwordProtected: false } },
    }));
    const openResult = await runCli(["share", artifactId, "--remove-password", "--api-url", open.url]);
    expect(openResult.code).toBe(0);
    expect(openResult.stdout).toBe("This link has no password.\n");
    expect(open.requests).toHaveLength(1);
    expect(open.requests[0]?.method).toBe("GET");
  });
});

function accepted(sizeBytes: number, accessType: "private" | "org_shared" = "private") {
  return { status: 201, body: created(sizeBytes, accessType) };
}

const projectRecord = {
  id: projectId,
  organizationId: "local-org",
  createdByUserId: "local-user",
  name: "Acme backend",
  repositoryProviderDomain: "github.com",
  repositoryId: "acme/acme-backend",
  createdAt: "2026-10-18T12:00:00.000Z",
  updatedAt: "2026-10-18T12:00:00.000Z",
};

const contextRecord = {
  user: { id: "local-user", name: "Local User" },
  organization: { id: "local-org", name: "Local Org" },
};

function created(sizeBytes: number, accessType: "private" | "org_shared" = "private") {
  return {
    artifact: {
      id: artifactId,
      creatorUserId: "local-user",
      organizationId: "local-org",
      accessType,
      type: "general" as const,
      filename: `${artifactId}.html`,
      name: null,
      mimeType: "text/html" as const,
      sizeBytes,
      createdAt: "2026-10-18T12:00:00.000Z",
      updatedAt: "2026-10-18T12:00:00.000Z",
      uploadedAt: "2026-10-18T12:00:00.000Z",
      viewerUrl: `http://localhost:3000/artifacts/${artifactId}`,
      contentUrl: `http://localhost:3001/api/v1/artifacts/${artifactId}/content`,
      shared: false,
      passwordProtected: false,
    },
  };
}

describe("factrove list, rename, and delete", () => {
  it("lists the caller's artifacts and can ask for the organization view", async () => {
    const body = {
      items: [
        {
          ...created(12).artifact,
          name: "Launch notes",
          accessType: "private" as const,
        },
      ],
    };
    const mine = await startStub(() => ({ status: 200, body }));
    const listed = await runCli(["list"], { env: { FACTROVE_API_URL: mine.url } });
    expect(listed.code).toBe(0);
    expect(listed.stdout).toBe(`${artifactId}  general  html  private  Launch notes\n`);
    const markdownBody = {
      items: [{ ...created(12).artifact, mimeType: "text/markdown" as const, storedFormat: "markdown" as const, filename: `${artifactId}.md`, name: "Notes" }],
    };
    const markdownStub = await startStub(() => ({ status: 200, body: markdownBody }));
    const markdownList = await runCli(["list"], { env: { FACTROVE_API_URL: markdownStub.url } });
    expect(markdownList.stdout).toBe(`${artifactId}  general  markdown  private  Notes\n`);
    expect(listed.stderr).toBe("");
    expect(mine.requests[0]?.method).toBe("GET");
    expect(mine.requests[0]?.url).toBe("/api/v1/artifacts?view=mine");

    const filtered = await startStub(() => ({
      status: 200,
      body: { items: [{ ...body.items[0], type: "tech_spec" as const }] },
    }));
    const specs = await runCli(["list", "--type", "tech_spec"], { env: { FACTROVE_API_URL: filtered.url } });
    expect(specs.code).toBe(0);
    expect(specs.stdout).toBe(`${artifactId}  tech_spec  html  private  Launch notes\n`);
    expect(filtered.requests[0]?.url).toBe("/api/v1/artifacts?view=mine&type=tech_spec");

    const org = await startStub(() => ({ status: 200, body: { items: [] } }));
    const empty = await runCli(["list", "--view", "org", "--json"], { env: { FACTROVE_API_URL: org.url } });
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe('{"items":[]}\n');
    expect(org.requests[0]?.url).toBe("/api/v1/artifacts?view=org");
  });

  it("filters the artifact list to a project and intersects with view and type", async () => {
    const body = {
      items: [
        {
          ...created(12).artifact,
          projectId,
          type: "tech_spec" as const,
          name: "Scoped spec",
        },
      ],
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      if (request.method === "GET" && request.url?.startsWith("/api/v1/artifacts?")) {
        return { status: 200, body };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const byName = await runCli([
      "list",
      "--view",
      "org",
      "--type",
      "tech_spec",
      "--project",
      "acme backend",
      "--json",
      "--api-url",
      stub.url,
    ]);
    expect(byName.code).toBe(0);
    expect(byName.stdout.endsWith("\n")).toBe(true);
    expect(JSON.parse(byName.stdout)).toEqual(body);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      `GET /api/v1/artifacts?view=org&type=tech_spec&projectId=${projectId}`,
    ]);

    const byIdStub = await startStub(() => ({ status: 200, body }));
    const byId = await runCli(["list", "--project", projectId, "--api-url", byIdStub.url]);
    expect(byId.code).toBe(0);
    expect(byId.stdout).toBe(`${artifactId}  tech_spec  html  private  Scoped spec\n`);
    expect(byIdStub.requests).toHaveLength(1);
    expect(byIdStub.requests[0]?.url).toBe(`/api/v1/artifacts?view=mine&projectId=${projectId}`);
  });

  it("renames an artifact and prints the id", async () => {
    const renamed = { artifact: { ...created(12).artifact, name: "Launch notes" } };
    const stub = await startStub(() => ({ status: 200, body: renamed }));
    const result = await runCli(["rename", artifactId, "--name", "Launch notes"], {
      env: { FACTROVE_API_URL: stub.url },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`Renamed ${artifactId}.\n`);
    expect(stub.requests[0]?.method).toBe("PATCH");
    expect(stub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}/name`);
    expect(stub.requests[0]?.body.toString("utf8")).toBe(JSON.stringify({ name: "Launch notes" }));

    const json = await runCli(["rename", artifactId, "--name", "Launch notes", "--json"], {
      env: { FACTROVE_API_URL: stub.url },
    });
    expect(json.stdout).toBe(`${JSON.stringify(renamed)}\n`);
  });

  it("changes an artifact type and prints the id", async () => {
    const updated = { artifact: { ...created(12).artifact, type: "tech_spec" as const } };
    const stub = await startStub(() => ({ status: 200, body: updated }));
    const result = await runCli(["update", artifactId, "--type", "tech_spec"], {
      env: { FACTROVE_API_URL: stub.url },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`Updated the type for ${artifactId}.\n`);
    expect(stub.requests[0]?.method).toBe("PATCH");
    expect(stub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}/type`);
    expect(stub.requests[0]?.body.toString("utf8")).toBe(JSON.stringify({ type: "tech_spec" }));

    const json = await runCli(["update", artifactId, "--type", "general", "--json"], {
      env: { FACTROVE_API_URL: stub.url },
    });
    expect(json.stdout).toBe(`${JSON.stringify(updated)}\n`);
  });

  it("cancels a terminal delete on Ctrl-D and on SIGINT", async () => {
    const eofStub = await startStub(() => ({ status: 204, body: {} }));
    const eof = await runCliPty(["delete", artifactId], "eof", { FACTROVE_API_URL: eofStub.url });
    expect(eof.code).toBe(1);
    expect(eof.text).toContain("INVALID_INPUT: Delete cancelled.");
    expect(eofStub.requests).toHaveLength(0);

    const signalStub = await startStub(() => ({ status: 204, body: {} }));
    const signal = await runCliPty(["delete", artifactId], "sigint", { FACTROVE_API_URL: signalStub.url });
    expect(signal.code).toBe(1);
    expect(signal.text).toContain("INVALID_INPUT: Delete cancelled.");
    expect(signalStub.requests).toHaveLength(0);
  });

  it("refuses to delete without confirmation when stdin is not a terminal", async () => {
    const stub = await startStub(() => ({ status: 204, body: {} }));
    const result = await runCli(["delete", artifactId], { env: { FACTROVE_API_URL: stub.url } });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "INVALID_INPUT: Delete needs confirmation. Pass --yes or --force when stdin is not a terminal.\n",
    );
    expect(stub.requests).toHaveLength(0);
  });

  it("deletes with --yes or --force and prints a JSON line when asked", async () => {
    const yesStub = await startStub(() => ({ status: 204, body: {} }));
    const yes = await runCli(["delete", artifactId, "--yes"], { env: { FACTROVE_API_URL: yesStub.url } });
    expect(yes.code).toBe(0);
    expect(yes.stdout).toBe(`Deleted ${artifactId}.\n`);
    expect(yesStub.requests[0]?.method).toBe("DELETE");
    expect(yesStub.requests[0]?.url).toBe(`/api/v1/artifacts/${artifactId}`);

    const forceStub = await startStub(() => ({ status: 204, body: {} }));
    const forced = await runCli(["delete", artifactId, "--force", "--json"], {
      env: { FACTROVE_API_URL: forceStub.url },
    });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toBe(`${JSON.stringify({ deleted: true, id: artifactId })}\n`);
    expect(forceStub.requests[0]?.method).toBe("DELETE");
  });
});

describe("factrove project commands", () => {
  it("lists projects in plain text and JSON and prints project help", async () => {
    const stub = await startStub(() => ({ status: 200, body: { items: [projectRecord] } }));
    const plain = await runCli(["project", "list", "--api-url", stub.url]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe(`${projectId}  Acme backend  github.com/acme/acme-backend\n`);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.method).toBe("GET");
    expect(stub.requests[0]?.url).toBe("/api/v1/projects");

    const json = await runCli(["project", "list", "--json", "--api-url", stub.url]);
    expect(json.code).toBe(0);
    expect(json.stdout).toBe(`${JSON.stringify({ items: [projectRecord] })}\n`);
    expect(stub.requests).toHaveLength(2);

    const help = await runCli(["project", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
    expect(help.stdout).toBe(helpText("project"));
  });

  it("creates a project with optional repository fields", async () => {
    const stub = await startStub(() => ({ status: 201, body: { project: projectRecord } }));
    const plain = await runCli([
      "project",
      "create",
      "Acme backend",
      "--repo-domain",
      "github.com",
      "--repo-id",
      "acme/acme-backend",
      "--api-url",
      stub.url,
    ]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe(`${projectId}\n`);
    expect(stub.requests[0]?.method).toBe("POST");
    expect(stub.requests[0]?.url).toBe("/api/v1/projects");
    expect(stub.requests[0]?.body.toString("utf8")).toBe(
      JSON.stringify({
        name: "Acme backend",
        repositoryProviderDomain: "github.com",
        repositoryId: "acme/acme-backend",
      }),
    );

    const json = await runCli(["project", "create", "  Notes  ", "--json", "--api-url", stub.url]);
    expect(json.code).toBe(0);
    expect(json.stdout).toBe(`${JSON.stringify({ project: projectRecord })}\n`);
    expect(stub.requests[1]?.body.toString("utf8")).toBe(
      JSON.stringify({ name: "Notes", repositoryProviderDomain: null, repositoryId: null }),
    );
  });

  it("resolves project names case-insensitively and UUIDs directly", async () => {
    const renamed = { project: { ...projectRecord, name: "Acme platform" } };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: renamed };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const byName = await runCli([
      "project",
      "rename",
      "acme BACKEND",
      "--name",
      "Acme platform",
      "--api-url",
      stub.url,
    ]);
    expect(byName.code).toBe(0);
    expect(byName.stdout).toBe(`Renamed ${projectId}.\n`);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      `PATCH /api/v1/projects/${projectId}`,
    ]);
    expect(stub.requests[1]?.body.toString("utf8")).toBe(JSON.stringify({ name: "Acme platform" }));

    const byId = await runCli([
      "project",
      "rename",
      projectId,
      "--name",
      "Acme platform",
      "--json",
      "--api-url",
      stub.url,
    ]);
    expect(byId.code).toBe(0);
    expect(JSON.parse(byId.stdout)).toEqual(renamed);
    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[2]?.method).toBe("PATCH");
    expect(stub.requests[2]?.url).toBe(`/api/v1/projects/${projectId}`);
  });

  it("sets and clears a project repository", async () => {
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${projectId}`) {
        const body = JSON.parse(request.body.toString("utf8")) as {
          repositoryProviderDomain: string | null;
          repositoryId: string | null;
        };
        return { status: 200, body: { project: { ...projectRecord, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const set = await runCli([
      "project",
      "set-repo",
      projectId,
      "--repo-domain",
      "gitlab.com",
      "--repo-id",
      "acme/backend",
      "--api-url",
      stub.url,
    ]);
    expect(set.code).toBe(0);
    expect(set.stdout).toBe(`Updated the repository for ${projectId}.\n`);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.method).toBe("PATCH");
    expect(stub.requests[0]?.url).toBe(`/api/v1/projects/${projectId}`);
    expect(stub.requests[0]?.body.toString("utf8")).toBe(
      JSON.stringify({ repositoryProviderDomain: "gitlab.com", repositoryId: "acme/backend" }),
    );

    const clear = await runCli([
      "project",
      "set-repo",
      "Acme backend",
      "--clear-repo",
      "--json",
      "--api-url",
      stub.url,
    ]);
    expect(clear.code).toBe(0);
    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[1]?.url).toBe("/api/v1/projects");
    expect(stub.requests[2]?.method).toBe("PATCH");
    expect(stub.requests[2]?.url).toBe(`/api/v1/projects/${projectId}`);
    expect(stub.requests[2]?.body.toString("utf8")).toBe(
      JSON.stringify({ repositoryProviderDomain: null, repositoryId: null }),
    );
    expect(JSON.parse(clear.stdout)).toEqual({
      project: { ...projectRecord, repositoryProviderDomain: null, repositoryId: null },
    });
  });

  it("deletes a project with --yes and reports the result", async () => {
    const stub = await startStub(() => ({ status: 204, body: {} }));
    const plain = await runCli(["project", "delete", projectId, "--yes", "--api-url", stub.url]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe(`Deleted ${projectId}.\n`);
    expect(stub.requests[0]?.method).toBe("DELETE");
    expect(stub.requests[0]?.url).toBe(`/api/v1/projects/${projectId}`);

    const json = await runCli(["project", "delete", projectId, "--yes", "--json", "--api-url", stub.url]);
    expect(json.code).toBe(0);
    expect(json.stdout).toBe(`${JSON.stringify({ deleted: true, id: projectId })}\n`);
    expect(stub.requests).toHaveLength(2);
  });

  it("prompts before deleting a project on a terminal and keeps artifacts unlinked", async () => {
    const yesStub = await startStub(() => ({ status: 204, body: {} }));
    const yes = await runCliPromptPty(
      ["project", "delete", projectId, "--api-url", yesStub.url],
      "Delete project",
      "y\n",
    );
    expect(yes.code).toBe(0);
    expect(yes.text).toContain(`Delete project ${projectId}?`);
    expect(yes.text).toContain("Its artifacts are kept but unlinked.");
    expect(yes.text).toContain(`Deleted ${projectId}.`);
    expect(yesStub.requests).toHaveLength(1);
    expect(yesStub.requests[0]?.method).toBe("DELETE");
    expect(yesStub.requests[0]?.url).toBe(`/api/v1/projects/${projectId}`);

    const noStub = await startStub(() => ({ status: 204, body: {} }));
    const no = await runCliPromptPty(
      ["project", "delete", projectId, "--api-url", noStub.url],
      "Delete project",
      "n\n",
    );
    expect(no.code).toBe(1);
    expect(no.text).toContain("INVALID_INPUT: Delete cancelled.");
    expect(noStub.requests).toHaveLength(0);

    const eofStub = await startStub(() => ({ status: 204, body: {} }));
    const eof = await runCliPromptPty(
      ["project", "delete", projectId, "--api-url", eofStub.url],
      "Delete project",
      "\x04",
    );
    expect(eof.code).toBe(1);
    expect(eof.text).toContain("INVALID_INPUT: Delete cancelled.");
    expect(eofStub.requests).toHaveLength(0);
  });

  it("refuses to delete a project without confirmation when stdin is not a terminal", async () => {
    const message = "INVALID_INPUT: Delete needs confirmation. Pass --yes when stdin is not a terminal or when --json is used.\n";
    const stub = await startStub(() => ({ status: 204, body: {} }));
    const result = await runCli(["project", "delete", projectId, "--api-url", stub.url]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(message);
    expect(stub.requests).toHaveLength(0);

    const pipedStub = await startStub(() => ({ status: 204, body: {} }));
    const piped = await runCliInput(["project", "delete", projectId, "--api-url", pipedStub.url], "y\n");
    expect(piped.code).toBe(1);
    expect(piped.stdout).toBe("");
    expect(piped.stderr).toBe(message);
    expect(pipedStub.requests).toHaveLength(0);
  });

  it("refuses to delete a project with --json without --yes", async () => {
    const stub = await startStub(() => ({ status: 204, body: {} }));
    const result = await runCli(["project", "delete", projectId, "--json", "--api-url", stub.url]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "Delete needs confirmation. Pass --yes when stdin is not a terminal or when --json is used.",
      },
    });
    expect(stub.requests).toHaveLength(0);

    const terminalJsonStub = await startStub(() => ({ status: 204, body: {} }));
    const terminalJson = await runCliPty(
      ["project", "delete", projectId, "--json", "--api-url", terminalJsonStub.url],
      "eof",
    );
    expect(terminalJson.code).toBe(1);
    expect(terminalJson.text).toContain("Pass --yes");
    expect(terminalJsonStub.requests).toHaveLength(0);
  });

  it("links and unlinks an artifact to a project", async () => {
    const linkedArtifact = (linkedProjectId: string | null) => ({
      artifact: { ...created(12).artifact, projectId: linkedProjectId },
    });
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/artifacts/${artifactId}/project`) {
        const body = JSON.parse(request.body.toString("utf8")) as { projectId: string | null };
        return { status: 200, body: linkedArtifact(body.projectId) };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const linkedByName = await runCli([
      "project",
      "link",
      artifactId,
      "--project",
      "acme backend",
      "--api-url",
      stub.url,
    ]);
    expect(linkedByName.code).toBe(0);
    expect(linkedByName.stdout).toBe(`Linked ${artifactId} to ${projectId}.\n`);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      `PATCH /api/v1/artifacts/${artifactId}/project`,
    ]);
    expect(stub.requests[1]?.body.toString("utf8")).toBe(JSON.stringify({ projectId }));

    const linkedById = await runCli([
      "project",
      "link",
      artifactId,
      "--project",
      projectId,
      "--json",
      "--api-url",
      stub.url,
    ]);
    expect(linkedById.code).toBe(0);
    expect(JSON.parse(linkedById.stdout)).toEqual(linkedArtifact(projectId));
    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[2]?.method).toBe("PATCH");
    expect(stub.requests[2]?.url).toBe(`/api/v1/artifacts/${artifactId}/project`);

    const unlinked = await runCli(["project", "unlink", artifactId, "--json", "--api-url", stub.url]);
    expect(unlinked.code).toBe(0);
    expect(JSON.parse(unlinked.stdout)).toEqual(linkedArtifact(null));
    expect(stub.requests).toHaveLength(4);
    expect(stub.requests[3]?.method).toBe("PATCH");
    expect(stub.requests[3]?.url).toBe(`/api/v1/artifacts/${artifactId}/project`);
    expect(stub.requests[3]?.body.toString("utf8")).toBe(JSON.stringify({ projectId: null }));

    const unlinkedPlain = await runCli(["project", "unlink", artifactId, "--api-url", stub.url]);
    expect(unlinkedPlain.code).toBe(0);
    expect(unlinkedPlain.stdout).toBe(`Unlinked ${artifactId}.\n`);
    expect(stub.requests).toHaveLength(5);
  });

  it("fails with a clear error when a project name is missing or ambiguous", async () => {
    const missingStub = await startStub(() => ({ status: 200, body: { items: [] } }));
    const missing = await runCli(["project", "delete", "Missing", "--api-url", missingStub.url]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toBe('INVALID_INPUT: No project named "Missing". Use the project id instead.\n');
    expect(missingStub.requests).toHaveLength(1);

    const duplicateStub = await startStub(() => ({
      status: 200,
      body: {
        items: [
          projectRecord,
          { ...projectRecord, id: otherProjectId, name: "acme BACKEND" },
        ],
      },
    }));
    const ambiguous = await runCli(["project", "delete", "Acme backend", "--api-url", duplicateStub.url]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stdout).toBe("");
    expect(ambiguous.stderr).toBe(
      'INVALID_INPUT: More than one project is named "Acme backend". Use the project id instead.\n',
    );
    expect(duplicateStub.requests).toHaveLength(1);
  });
});

describe("factrove project init", () => {
  const nextStepMessage =
    "Wrote factrove.json (IDs only, no secrets). Commit it and open a PR so teammates and agents share this project link.\n";
  const nextStepGuidance = nextStepMessage.trim();

  it("infers the repository from https, ssh, scp-like, git://, and self-hosted-with-port remotes", async () => {
    const variants = [
      {
        url: "https://github.com/acme/acme-backend.git",
        repositoryProviderDomain: "github.com",
        repositoryId: "acme/acme-backend",
      },
      {
        url: "ssh://git@gitlab.com/acme/acme-backend.git",
        repositoryProviderDomain: "gitlab.com",
        repositoryId: "acme/acme-backend",
      },
      {
        url: "git@git.example.com:acme/acme-backend.git",
        repositoryProviderDomain: "git.example.com",
        repositoryId: "acme/acme-backend",
      },
      {
        url: "ssh://git@git.example.com:2222/acme/acme-backend.git",
        repositoryProviderDomain: "git.example.com",
        repositoryId: "acme/acme-backend",
      },
      {
        url: "git://github.com/acme/acme-backend",
        repositoryProviderDomain: "github.com",
        repositoryId: "acme/acme-backend",
      },
    ];
    for (const variant of variants) {
      const root = await makeGitRepoWithRemotes([["origin", variant.url]]);
      const stub = await startStub((request) => {
        if (request.method === "GET" && request.url === "/api/v1/projects") {
          return { status: 200, body: { items: [] } };
        }
        if (request.method === "POST" && request.url === "/api/v1/projects") {
          const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
          return {
            status: 201,
            body: {
              project: {
                ...projectRecord,
                id: projectId,
                name: body.name,
                repositoryProviderDomain: variant.repositoryProviderDomain,
                repositoryId: variant.repositoryId,
              },
            },
          };
        }
        throw new Error(`unexpected request ${request.method} ${request.url}`);
      });
      const result = await runCli(["project", "init", "--json", "--api-url", stub.url], { cwd: root });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout) as {
        projectId: string;
        repositoryProviderDomain: string;
        repositoryId: string;
        nextStep: string;
      };
      expect(parsed).toEqual({
        projectId,
        repositoryProviderDomain: variant.repositoryProviderDomain,
        repositoryId: variant.repositoryId,
        nextStep: nextStepGuidance,
      });
      expect(JSON.parse(await readFile(join(root, "factrove.json"), "utf8"))).toEqual({
        projectId,
        repositoryProviderDomain: variant.repositoryProviderDomain,
        repositoryId: variant.repositoryId,
      });
    }
  });

  it("refuses to run outside a git repository and does not call the API", async () => {
    const directory = await makeTemp();
    const stub = await startStub(() => ({ status: 200, body: { items: [] } }));
    const result = await runCli(["project", "init", "--json", "--api-url", stub.url], { cwd: directory });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "factrove project init must run inside a git repository.",
      },
    });
    expect(stub.requests).toHaveLength(0);
  });

  it("links directly to an existing project that matches the repository", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(["project", "init", "--api-url", stub.url], { cwd: root });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(nextStepMessage);
    expect(result.stderr).toBe("");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
    ]);
    expect(await readFile(join(root, "factrove.json"), "utf8")).toBe(`${JSON.stringify({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }, null, 2)}\n`);
  });

  it("offers an unlinked project and updates it when selected in a terminal", async () => {
    const root = await makeGitRepoWithRemotes([
      ["origin", "ssh://git@git.example.com:2222/acme/acme-backend.git"],
    ]);
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${otherProjectId}`) {
        return { status: 200, body: { project: unlinked } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${otherProjectId}`) {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 200, body: { project: { ...unlinked, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCliPromptPty(
      ["project", "init", "--api-url", stub.url],
      "Link this repository",
      "1\n",
      { cwd: root },
    );
    expect(result.code).toBe(0);
    expect(result.text).toContain("Projects without a repository:");
    expect(result.text).toContain("Existing notes");
    expect(result.text).toContain(nextStepGuidance);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      `GET /api/v1/projects/${otherProjectId}`,
      `PATCH /api/v1/projects/${otherProjectId}`,
    ]);
    expect(stub.requests[3]?.body.toString("utf8")).toBe(JSON.stringify({
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    }));
    expect(JSON.parse(await readFile(join(root, "factrove.json"), "utf8"))).toEqual({
      projectId: otherProjectId,
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("refuses to create when eligible unlinked projects exist and stdin is not a terminal", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(["project", "init", "--api-url", stub.url], { cwd: root });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `INVALID_INPUT: No project matches github.com/acme/acme-backend. Unlinked projects created by you:\n  Existing notes (${otherProjectId})\nRerun with --link <name|id> to link one, or pass --yes to create a new project.\n`,
    );
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
  });

  it("creates a project when non-interactive and no eligible unlinked project exists", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const teammateUnlinked = {
      ...projectRecord,
      id: teammateProjectId,
      createdByUserId: "teammate-user",
      name: "Admin notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [teammateUnlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(["project", "init", "--api-url", stub.url], { cwd: root });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(nextStepMessage);
    expect(result.stderr).toBe("");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "POST /api/v1/projects",
    ]);
    expect(stub.requests[2]?.body.toString("utf8")).toBe(JSON.stringify({
      name: "acme-backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));
    expect(JSON.parse(await readFile(join(root, "factrove.json"), "utf8"))).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("lets the user accept or change the default project name in a terminal", async () => {
    const acceptRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const acceptStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [] } };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const accepted = await runCliPromptPty(
      ["project", "init", "--api-url", acceptStub.url],
      "Create a new project named",
      "\n",
      { cwd: acceptRoot },
    );
    expect(accepted.code).toBe(0);
    expect(accepted.text).toContain(nextStepGuidance);
    expect(acceptStub.requests[1]?.body.toString("utf8")).toBe(JSON.stringify({
      name: "acme-backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));

    const changeRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const changeStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [] } };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const changed = await runCliPromptPty(
      ["project", "init", "--api-url", changeStub.url],
      "Create a new project named",
      "Acme backend\n",
      { cwd: changeRoot },
    );
    expect(changed.code).toBe(0);
    expect(changed.text).toContain(nextStepGuidance);
    expect(changeStub.requests[1]?.body.toString("utf8")).toBe(JSON.stringify({
      name: "Acme backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));
  });

  it("uses --name and emits JSON with nextStep when non-interactive", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli([
      "project",
      "init",
      "--name",
      "Acme backend",
      "--yes",
      "--json",
      "--api-url",
      stub.url,
    ], { cwd: root });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
      nextStep: nextStepGuidance,
    });
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "POST /api/v1/projects",
    ]);
    expect(stub.requests[2]?.body.toString("utf8")).toBe(JSON.stringify({
      name: "Acme backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));
  });

  it("skips prompts even on a terminal with --json or --yes", async () => {
    for (const flags of [["--yes"], ["--json", "--yes"]]) {
      const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
      const unlinked = {
        ...projectRecord,
        id: otherProjectId,
        name: "Existing notes",
        repositoryProviderDomain: null,
        repositoryId: null,
      };
      const stub = await startStub((request) => {
        if (request.method === "GET" && request.url === "/api/v1/projects") {
          return { status: 200, body: { items: [unlinked] } };
        }
        if (request.method === "GET" && request.url === "/api/v1/context") {
          return { status: 200, body: contextRecord };
        }
        if (request.method === "POST" && request.url === "/api/v1/projects") {
          const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
          return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
        }
        throw new Error(`unexpected request ${request.method} ${request.url}`);
      });
      const result = await runCliPromptPty(
        ["project", "init", ...flags, "--api-url", stub.url],
        "Link this repository",
        "1\n",
        { cwd: root },
      );
      expect(result.code).toBe(0);
      expect(result.text).not.toContain("Link this repository");
      expect(result.text).toContain(nextStepGuidance);
      expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
        "GET /api/v1/projects",
        "GET /api/v1/context",
        "POST /api/v1/projects",
      ]);
      expect(stub.requests[2]?.body.toString("utf8")).toBe(JSON.stringify({
        name: "acme-backend",
        repositoryProviderDomain: "github.com",
        repositoryId: "acme/acme-backend",
      }));
    }

    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const jsonOnly = await runCliPromptPty(
      ["project", "init", "--json", "--api-url", stub.url],
      "Link this repository",
      "1\n",
      { cwd: root },
    );
    expect(jsonOnly.code).toBe(1);
    expect(jsonOnly.text).not.toContain("Link this repository");
    expect(jsonOnly.text).toContain("Existing notes");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
  });

  it("offers only unlinked projects created by the caller and falls back to creation otherwise", async () => {
    const callerUnlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const teammateUnlinked = {
      ...projectRecord,
      id: teammateProjectId,
      createdByUserId: "teammate-user",
      name: "Admin notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [teammateUnlinked, callerUnlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${otherProjectId}`) {
        return { status: 200, body: { project: callerUnlinked } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${otherProjectId}`) {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 200, body: { project: { ...callerUnlinked, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const offered = await runCliPromptPty(
      ["project", "init", "--api-url", stub.url],
      "Link this repository",
      "1\n",
      { cwd: root },
    );
    expect(offered.code).toBe(0);
    expect(offered.text).toContain("Projects without a repository:");
    expect(offered.text).toContain("Existing notes");
    expect(offered.text).not.toContain("Admin notes");
    expect(offered.text).toContain(nextStepGuidance);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      `GET /api/v1/projects/${otherProjectId}`,
      `PATCH /api/v1/projects/${otherProjectId}`,
    ]);
    expect(stub.requests[3]?.body.toString("utf8")).toBe(JSON.stringify({
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));
    expect(JSON.parse(await readFile(join(root, "factrove.json"), "utf8"))).toEqual({
      projectId: otherProjectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });

    const teammateRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const teammateStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [teammateUnlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const created = await runCliPromptPty(
      ["project", "init", "--api-url", teammateStub.url],
      "Create a new project named",
      "\n",
      { cwd: teammateRoot },
    );
    expect(created.code).toBe(0);
    expect(created.text).toContain("Create a new project named");
    expect(created.text).not.toContain("Projects without a repository:");
    expect(created.text).toContain(nextStepGuidance);
    expect(teammateStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "POST /api/v1/projects",
    ]);
    expect(teammateStub.requests[2]?.body.toString("utf8")).toBe(JSON.stringify({
      name: "acme-backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));
  });

  it("offers only creation when the caller identity cannot be determined", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return {
          status: 500,
          body: { error: { code: "INTERNAL_ERROR", message: "context unavailable" } },
        };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCliPromptPty(
      ["project", "init", "--api-url", stub.url],
      "Create a new project named",
      "\n",
      { cwd: root },
    );
    expect(result.code).toBe(0);
    expect(result.text).not.toContain("Link this repository");
    expect(result.text).not.toContain("Projects without a repository:");
    expect(result.text).toContain(nextStepGuidance);
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "POST /api/v1/projects",
    ]);
  });

  it("propagates caller identity lookup failures when eligibility matters but allows --yes", async () => {
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const failedContext = {
      status: 500,
      body: { error: { code: "INTERNAL_ERROR", message: "context unavailable" } },
    };
    const expectedError = { error: { code: "INTERNAL_ERROR", message: "context unavailable" } };

    const jsonRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const jsonStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return failedContext;
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const jsonResult = await runCli(["project", "init", "--json", "--api-url", jsonStub.url], { cwd: jsonRoot });
    expect(jsonResult.code).toBe(1);
    expect(jsonResult.stderr).toBe("");
    expect(JSON.parse(jsonResult.stdout)).toEqual(expectedError);
    expect(jsonStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
    await expect(lstat(join(jsonRoot, "factrove.json"))).rejects.toThrow();

    const pipedRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const pipedStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return failedContext;
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const pipedResult = await runCli(["project", "init", "--api-url", pipedStub.url], { cwd: pipedRoot });
    expect(pipedResult.code).toBe(1);
    expect(pipedResult.stdout).toBe("");
    expect(pipedResult.stderr).toBe("INTERNAL_ERROR: context unavailable\n");
    expect(pipedStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
    await expect(lstat(join(pipedRoot, "factrove.json"))).rejects.toThrow();

    const linkRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const linkStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return failedContext;
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const linkResult = await runCli(
      ["project", "init", "--link", otherProjectId, "--json", "--api-url", linkStub.url],
      { cwd: linkRoot },
    );
    expect(linkResult.code).toBe(1);
    expect(linkResult.stderr).toBe("");
    expect(JSON.parse(linkResult.stdout)).toEqual(expectedError);
    expect(linkStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
    await expect(lstat(join(linkRoot, "factrove.json"))).rejects.toThrow();

    const yesRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const yesStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return failedContext;
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const yesResult = await runCli(["project", "init", "--yes", "--api-url", yesStub.url], { cwd: yesRoot });
    expect(yesResult.code).toBe(0);
    expect(yesResult.stdout).toBe(nextStepMessage);
    expect(yesResult.stderr).toBe("");
    expect(yesStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "POST /api/v1/projects",
    ]);
    expect(JSON.parse(await readFile(join(yesRoot, "factrove.json"), "utf8"))).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("links directly to a matching project even when another teammate created it", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const teammateProject = {
      ...projectRecord,
      createdByUserId: "teammate-user",
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [teammateProject] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(["project", "init", "--api-url", stub.url], { cwd: root });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(nextStepMessage);
    expect(result.stderr).toBe("");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
    ]);
    expect(JSON.parse(await readFile(join(root, "factrove.json"), "utf8"))).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("reports eligible unlinked candidates as JSON on stdout in non-interactive mode", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const message = `No project matches github.com/acme/acme-backend. Unlinked projects created by you:\n  Existing notes (${otherProjectId})\nRerun with --link <name|id> to link one, or pass --yes to create a new project.`;
    const result = await runCli(["project", "init", "--json", "--api-url", stub.url], { cwd: root });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      error: {
        code: "INVALID_INPUT",
        message,
      },
      projects: [
        { id: otherProjectId, name: "Existing notes" },
      ],
    });
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
    await expect(lstat(join(root, "factrove.json"))).rejects.toThrow();
  });

  it("links an eligible unlinked project with --link in non-interactive mode", async () => {
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const byNameRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const byNameStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${otherProjectId}`) {
        return { status: 200, body: { project: unlinked } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${otherProjectId}`) {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 200, body: { project: { ...unlinked, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const byName = await runCli(
      ["project", "init", "--link", "Existing notes", "--api-url", byNameStub.url],
      { cwd: byNameRoot },
    );
    expect(byName.code).toBe(0);
    expect(byName.stdout).toBe(nextStepMessage);
    expect(byName.stderr).toBe("");
    expect(byNameStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "GET /api/v1/projects",
      `GET /api/v1/projects/${otherProjectId}`,
      `PATCH /api/v1/projects/${otherProjectId}`,
    ]);
    expect(byNameStub.requests[4]?.body.toString("utf8")).toBe(JSON.stringify({
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    }));
    expect(JSON.parse(await readFile(join(byNameRoot, "factrove.json"), "utf8"))).toEqual({
      projectId: otherProjectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });

    const byIdRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const byIdStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${otherProjectId}`) {
        return { status: 200, body: { project: unlinked } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${otherProjectId}`) {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 200, body: { project: { ...unlinked, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const byId = await runCli(
      ["project", "init", "--link", otherProjectId, "--json", "--api-url", byIdStub.url],
      { cwd: byIdRoot },
    );
    expect(byId.code).toBe(0);
    expect(byId.stderr).toBe("");
    expect(JSON.parse(byId.stdout)).toEqual({
      projectId: otherProjectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
      nextStep: nextStepGuidance,
    });
    expect(byIdStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      `GET /api/v1/projects/${otherProjectId}`,
      `PATCH /api/v1/projects/${otherProjectId}`,
    ]);
  });

  it("accepts an uppercase project UUID with --link", async () => {
    const uppercaseProjectId = "8F3C2B1A-4D5E-4F6A-9B8C-1D2E3F4A5B6C";
    const linkedProjectId = uppercaseProjectId.toLowerCase();
    const unlinked = {
      ...projectRecord,
      id: linkedProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${linkedProjectId}`) {
        return { status: 200, body: { project: unlinked } };
      }
      if (request.method === "PATCH" && request.url === `/api/v1/projects/${linkedProjectId}`) {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 200, body: { project: { ...unlinked, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(
      ["project", "init", "--link", uppercaseProjectId, "--json", "--api-url", stub.url],
      { cwd: root },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      projectId: linkedProjectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
      nextStep: nextStepGuidance,
    });
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      `GET /api/v1/projects/${linkedProjectId}`,
      `PATCH /api/v1/projects/${linkedProjectId}`,
    ]);
    expect(JSON.parse(await readFile(join(root, "factrove.json"), "utf8"))).toEqual({
      projectId: linkedProjectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("rejects linking an unlinked project that another checkout linked in the meantime", async () => {
    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const linkedNow = {
      ...unlinked,
      repositoryProviderDomain: "github.com",
      repositoryId: "other/repo",
    };
    const expectedError = `INVALID_INPUT: Project "Existing notes" (${otherProjectId}) was linked to a repository in the meantime. Rerun \`factrove project init\` to link this repository.\n`;

    const linkRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const linkStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${otherProjectId}`) {
        return { status: 200, body: { project: linkedNow } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const staleLink = await runCli(
      ["project", "init", "--link", "Existing notes", "--api-url", linkStub.url],
      { cwd: linkRoot },
    );
    expect(staleLink.code).toBe(1);
    expect(staleLink.stdout).toBe("");
    expect(staleLink.stderr).toBe(expectedError);
    expect(linkStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "GET /api/v1/projects",
      `GET /api/v1/projects/${otherProjectId}`,
    ]);
    await expect(stat(join(linkRoot, "factrove.json"))).rejects.toThrow();

    const interactiveRoot = await makeGitRepoWithRemotes([
      ["origin", "https://github.com/acme/acme-backend.git"],
    ]);
    const interactiveStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      if (request.method === "GET" && request.url === `/api/v1/projects/${otherProjectId}`) {
        return { status: 200, body: { project: linkedNow } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const staleInteractive = await runCliPromptPty(
      ["project", "init", "--api-url", interactiveStub.url],
      "Link this repository",
      "1\n",
      { cwd: interactiveRoot },
    );
    expect(staleInteractive.code).toBe(1);
    expect(staleInteractive.text).toContain("linked to a repository in the meantime");
    expect(staleInteractive.text).toContain("factrove project init");
    expect(interactiveStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      `GET /api/v1/projects/${otherProjectId}`,
    ]);
    await expect(stat(join(interactiveRoot, "factrove.json"))).rejects.toThrow();
  });

  it("refuses --link when the project has repository fields, was not created by the caller, or identity is unknown", async () => {
    const linkedProject = {
      ...projectRecord,
      id: otherProjectId,
      name: "Other repository",
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/other",
    };
    const linkedRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const linkedStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [linkedProject] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const linked = await runCli(
      ["project", "init", "--link", "Other repository", "--api-url", linkedStub.url],
      { cwd: linkedRoot },
    );
    expect(linked.code).toBe(1);
    expect(linked.stdout).toBe("");
    expect(linked.stderr).toBe(
      `INVALID_INPUT: Project "Other repository" (${otherProjectId}) already has repository fields. Choose an unlinked project.\n`,
    );
    expect(linkedStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "GET /api/v1/projects",
    ]);

    const teammateUnlinked = {
      ...projectRecord,
      id: teammateProjectId,
      createdByUserId: "teammate-user",
      name: "Admin notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const teammateRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const teammateStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [teammateUnlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return { status: 200, body: contextRecord };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const teammate = await runCli(
      ["project", "init", "--link", "Admin notes", "--api-url", teammateStub.url],
      { cwd: teammateRoot },
    );
    expect(teammate.code).toBe(1);
    expect(teammate.stdout).toBe("");
    expect(teammate.stderr).toBe(
      `INVALID_INPUT: Project "Admin notes" (${teammateProjectId}) was not created by the caller. Only the project creator can set repository fields.\n`,
    );
    expect(teammateStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
      "GET /api/v1/projects",
    ]);

    const unlinked = {
      ...projectRecord,
      id: otherProjectId,
      name: "Existing notes",
      repositoryProviderDomain: null,
      repositoryId: null,
    };
    const unknownRoot = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const unknownStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [unlinked] } };
      }
      if (request.method === "GET" && request.url === "/api/v1/context") {
        return {
          status: 500,
          body: { error: { code: "INTERNAL_ERROR", message: "context unavailable" } },
        };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const unknown = await runCli(
      ["project", "init", "--link", "Existing notes", "--api-url", unknownStub.url],
      { cwd: unknownRoot },
    );
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toBe("INTERNAL_ERROR: context unavailable\n");
    expect(unknownStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /api/v1/projects",
      "GET /api/v1/context",
    ]);
  });

  it("refuses an existing factrove.json unless --force is passed", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    const configPath = join(root, "factrove.json");
    const existing = `${JSON.stringify({
      projectId: otherProjectId,
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/old",
    }, null, 2)}\n`;
    await writeFile(configPath, existing);
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const refused = await runCli(["project", "init", "--api-url", stub.url], { cwd: root });
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toBe(
      `INVALID_INPUT: factrove.json already exists at ${configPath}. Pass --force to overwrite it.\n`,
    );
    expect(stub.requests).toHaveLength(0);
    expect(await readFile(configPath, "utf8")).toBe(existing);

    const forced = await runCli(["project", "init", "--force", "--api-url", stub.url], { cwd: root });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toBe(nextStepMessage);
    expect(forced.stderr).toBe("");
    expect(stub.requests).toHaveLength(1);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });
  });

  it("warns on stderr when .gitignore ignores factrove.json", async () => {
    const root = await makeGitRepoWithRemotes([["origin", "https://github.com/acme/acme-backend.git"]]);
    await writeFile(join(root, ".gitignore"), "factrove.json\n");
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [projectRecord] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const warning = "Warning: factrove.json is ignored by git. Update .gitignore so teammates and agents can share the project link.\n";
    const plain = await runCli(["project", "init", "--api-url", stub.url], { cwd: root });
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe(nextStepMessage);
    expect(plain.stderr).toBe(warning);

    const json = await runCli(["project", "init", "--force", "--json", "--api-url", stub.url], { cwd: root });
    expect(json.code).toBe(0);
    expect(json.stderr).toBe(warning);
    expect(JSON.parse(json.stdout)).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
      nextStep: nextStepGuidance,
    });
  });

  it("prefers origin, falls back to a single remote, and rejects missing or ambiguous remotes", async () => {
    const originRoot = await makeGitRepoWithRemotes([
      ["upstream", "https://gitlab.com/acme/other.git"],
      ["origin", "https://git.example.com:8443/acme/acme-backend.git"],
    ]);
    const originStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [] } };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const preferred = await runCli(["project", "init", "--api-url", originStub.url], { cwd: originRoot });
    expect(preferred.code).toBe(0);
    expect(JSON.parse(await readFile(join(originRoot, "factrove.json"), "utf8"))).toEqual({
      projectId,
      repositoryProviderDomain: "git.example.com",
      repositoryId: "acme/acme-backend",
    });

    const singleRoot = await makeGitRepoWithRemotes([
      ["upstream", "git@github.com:acme/acme-backend.git"],
    ]);
    const singleStub = await startStub((request) => {
      if (request.method === "GET" && request.url === "/api/v1/projects") {
        return { status: 200, body: { items: [] } };
      }
      if (request.method === "POST" && request.url === "/api/v1/projects") {
        const body = JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;
        return { status: 201, body: { project: { ...projectRecord, id: projectId, ...body } } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const single = await runCli(["project", "init", "--api-url", singleStub.url], { cwd: singleRoot });
    expect(single.code).toBe(0);
    expect(JSON.parse(await readFile(join(singleRoot, "factrove.json"), "utf8"))).toEqual({
      projectId,
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/acme-backend",
    });

    const ambiguousRoot = await makeGitRepoWithRemotes([
      ["a", "https://github.com/acme/a.git"],
      ["b", "https://github.com/acme/b.git"],
    ]);
    const ambiguousStub = await startStub(() => ({ status: 200, body: { items: [] } }));
    const ambiguous = await runCli(["project", "init", "--api-url", ambiguousStub.url], { cwd: ambiguousRoot });
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toMatch(/No "origin" remote found and multiple remotes exist/);
    expect(ambiguousStub.requests).toHaveLength(0);

    const missingRoot = await makeGitRepo();
    const missingStub = await startStub(() => ({ status: 200, body: { items: [] } }));
    const missing = await runCli(["project", "init", "--api-url", missingStub.url], { cwd: missingRoot });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe(
      "INVALID_INPUT: No git remote found. Add a remote such as origin before running factrove project init.\n",
    );
    expect(missingStub.requests).toHaveLength(0);
  });
});

describe("factrove.json repo linking", () => {
  it("upload auto-attaches factrove.json from a subdirectory and defaults type to tech_spec", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    const nested = join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "spec.html"), "<h1>Spec</h1>");
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: { project: projectRecord } };
      }
      if (request.method === "POST" && request.url === "/api/v1/artifacts") {
        return accepted(11);
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const auto = await runCli(["upload", "spec.html", "--api-url", stub.url], { cwd: nested });
    expect(auto.code).toBe(0);
    expect(auto.stdout).toBe(`${artifactId}\n`);
    expect(auto.stderr).toBe("");
    const autoParts = multipartParts(stub.requests[1]?.contentType ?? "", stub.requests[1]?.body ?? Buffer.alloc(0));
    expect(autoParts.find((part) => part.name === "projectId")?.data.toString("utf8")).toBe(projectId);
    expect(autoParts.find((part) => part.name === "type")?.data.toString("utf8")).toBe("tech_spec");

    const explicitType = await runCli(
      ["upload", "spec.html", "--type", "general", "--api-url", stub.url],
      { cwd: nested },
    );
    expect(explicitType.code).toBe(0);
    const explicitParts = multipartParts(
      stub.requests[3]?.contentType ?? "",
      stub.requests[3]?.body ?? Buffer.alloc(0),
    );
    expect(explicitParts.find((part) => part.name === "projectId")?.data.toString("utf8")).toBe(projectId);
    expect(explicitParts.find((part) => part.name === "type")?.data.toString("utf8")).toBe("general");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /api/v1/projects/${projectId}`,
      "POST /api/v1/artifacts",
      `GET /api/v1/projects/${projectId}`,
      "POST /api/v1/artifacts",
    ]);
  });

  it("upload --project overrides factrove.json and --no-project skips it", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");
    const stub = await startStub(() => accepted(11));

    const override = await runCli(
      ["upload", "spec.html", "--project", otherProjectId, "--api-url", stub.url],
      { cwd: root },
    );
    expect(override.code).toBe(0);
    expect(override.stderr).toBe("");
    const overrideParts = multipartParts(
      stub.requests[0]?.contentType ?? "",
      stub.requests[0]?.body ?? Buffer.alloc(0),
    );
    expect(overrideParts.find((part) => part.name === "projectId")?.data.toString("utf8")).toBe(otherProjectId);
    expect(overrideParts.find((part) => part.name === "type")).toBeUndefined();

    const skipped = await runCli(
      ["upload", "spec.html", "--no-project", "--api-url", stub.url],
      { cwd: root },
    );
    expect(skipped.code).toBe(0);
    expect(skipped.stderr).toBe("");
    const skippedParts = multipartParts(
      stub.requests[1]?.contentType ?? "",
      stub.requests[1]?.body ?? Buffer.alloc(0),
    );
    expect(skippedParts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(skippedParts.find((part) => part.name === "type")).toBeUndefined();
  });

  it("upload rejects --no-project with --artifactId", async () => {
    const stub = await startStub(() => accepted(11));
    const result = await runCli(
      ["upload", fixturePath, "--artifactId", artifactId, "--no-project", "--api-url", stub.url],
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "INVALID_INPUT: --no-project cannot be used with --artifactId. Use factrove project unlink <artifact-id>.\n",
    );
    expect(stub.requests).toHaveLength(0);
  });

  it("upload inside a git repo without factrove.json uploads unlinked and prints a hint", async () => {
    const root = await makeGitRepo();
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");
    const stub = await startStub(() => accepted(11));
    const result = await runCli(["upload", "spec.html", "--api-url", stub.url], { cwd: root });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${artifactId}\n`);
    expect(result.stderr).toBe(missingRepoHint);
    const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(parts.find((part) => part.name === "type")).toBeUndefined();

    const jsonStub = await startStub(() => accepted(11));
    const json = await runCli(["upload", "spec.html", "--json", "--api-url", jsonStub.url], { cwd: root });
    expect(json.code).toBe(0);
    expect(json.stdout).toBe(`${JSON.stringify(created(11))}\n`);
    expect(json.stderr).toBe(missingRepoHint);
    const jsonParts = multipartParts(
      jsonStub.requests[0]?.contentType ?? "",
      jsonStub.requests[0]?.body ?? Buffer.alloc(0),
    );
    expect(jsonParts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(jsonParts.find((part) => part.name === "type")).toBeUndefined();
  });

  it("upload outside a git repo skips factrove.json even when one is in the directory", async () => {
    const directory = await makeTemp();
    await writeRepoConfig(directory);
    await writeFile(join(directory, "spec.html"), "<h1>Spec</h1>");
    const stub = await startStub(() => accepted(11));
    const result = await runCli(["upload", "spec.html", "--api-url", stub.url], { cwd: directory });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parts = multipartParts(stub.requests[0]?.contentType ?? "", stub.requests[0]?.body ?? Buffer.alloc(0));
    expect(parts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(parts.find((part) => part.name === "type")).toBeUndefined();
  });

  it("upload reports an invalid factrove.json with its path", async () => {
    const root = await makeGitRepo();
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");
    const configPath = join(root, "factrove.json");
    await writeFile(configPath, "{not json");
    const stub = await startStub(() => accepted(11));
    const result = await runCli(["upload", "spec.html", "--api-url", stub.url], { cwd: root });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^INVALID_INPUT: Invalid factrove\.json at /);
    expect(result.stderr).toContain(configPath);
    expect(stub.requests).toHaveLength(0);
  });

  it("reports malformed factrove.json without leaking its contents in text and JSON modes", async () => {
    const root = await makeGitRepo();
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");
    const configPath = join(root, "factrove.json");
    const secret = "synthetic-secret-token-42";
    await writeFile(configPath, `{"projectId": "${secret}", "repositoryProviderDomain": "github.com"`);
    const stub = await startStub(() => accepted(11));

    const plain = await runCli(["upload", "spec.html", "--api-url", stub.url], { cwd: root });
    expect(plain.code).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toBe(`INVALID_INPUT: Invalid factrove.json at ${configPath}: invalid JSON syntax.\n`);
    expect(plain.stderr).not.toContain(secret);

    const json = await runCli(["upload", "spec.html", "--json", "--api-url", stub.url], { cwd: root });
    expect(json.code).toBe(1);
    expect(json.stdout).toBe("");
    expect(json.stderr).not.toContain(secret);
    const payload = JSON.parse(json.stderr) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe("INVALID_INPUT");
    expect(payload.error.message).toBe(`Invalid factrove.json at ${configPath}: invalid JSON syntax.`);
    expect(stub.requests).toHaveLength(0);
  });

  it("upload rejects factrove.json when its repository disagrees with the project", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root, {
      repositoryProviderDomain: "gitlab.com",
      repositoryId: "acme/backend",
    });
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: { project: projectRecord } };
      }
      if (request.method === "POST" && request.url === "/api/v1/artifacts") {
        return accepted(11);
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const mismatch = await runCli(["upload", "spec.html", "--api-url", stub.url], { cwd: root });
    expect(mismatch.code).toBe(1);
    expect(mismatch.stdout).toBe("");
    expect(mismatch.stderr).toContain(`factrove.json at ${join(root, "factrove.json")}`);
    expect(mismatch.stderr).toContain("factrove project init --force");
    expect(mismatch.stderr).toContain("--project");
    expect(mismatch.stderr).toContain("--no-project");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /api/v1/projects/${projectId}`,
    ]);

    const explicit = await runCli(
      ["upload", "spec.html", "--project", otherProjectId, "--api-url", stub.url],
      { cwd: root },
    );
    expect(explicit.code).toBe(0);
    expect(explicit.stderr).toBe("");
    expect(stub.requests).toHaveLength(2);
    expect(stub.requests[1]?.url).toBe("/api/v1/artifacts");
  });

  it("list rejects factrove.json when its repository disagrees with the project", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root, { repositoryId: "acme/other-repo" });
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: { project: projectRecord } };
      }
      if (request.method === "GET" && request.url?.startsWith("/api/v1/artifacts?")) {
        return { status: 200, body: { items: [] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const mismatch = await runCli(["list"], { cwd: root, env: { FACTROVE_API_URL: stub.url } });
    expect(mismatch.code).toBe(1);
    expect(mismatch.stdout).toBe("");
    expect(mismatch.stderr).toContain(`factrove.json at ${join(root, "factrove.json")}`);
    expect(mismatch.stderr).toContain("factrove project init --force");
    expect(mismatch.stderr).toContain("--project");
    expect(mismatch.stderr).toContain("--all");
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /api/v1/projects/${projectId}`,
    ]);

    const explicit = await runCli(
      ["list", "--project", otherProjectId],
      { cwd: root, env: { FACTROVE_API_URL: stub.url } },
    );
    expect(explicit.code).toBe(0);
    expect(explicit.stdout).toBe("");
    expect(explicit.stderr).toBe("");
    expect(stub.requests).toHaveLength(2);
    expect(stub.requests[1]?.url).toBe(`/api/v1/artifacts?view=mine&projectId=${otherProjectId}`);
  });

  it("prompts to upload without a project when the factrove.json project is inaccessible", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");

    const inaccessible = () =>
      startStub((request) => {
        if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
          return {
            status: 404,
            body: { error: { code: "PROJECT_NOT_FOUND", message: "Project was not found." } },
          };
        }
        if (request.method === "POST" && request.url === "/api/v1/artifacts") {
          return accepted(11);
        }
        throw new Error(`unexpected request ${request.method} ${request.url}`);
      });

    const yesStub = await inaccessible();
    const yes = await runCliPromptPty(
      ["upload", "spec.html", "--api-url", yesStub.url],
      "Upload without a project?",
      "y\n",
      { cwd: root },
    );
    expect(yes.code).toBe(0);
    expect(yes.text).toContain("Upload without a project?");
    expect(yes.text).toContain(artifactId);
    expect(yesStub.requests).toHaveLength(2);
    const retryParts = multipartParts(
      yesStub.requests[1]?.contentType ?? "",
      yesStub.requests[1]?.body ?? Buffer.alloc(0),
    );
    expect(retryParts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(retryParts.find((part) => part.name === "type")).toBeUndefined();

    const noStub = await inaccessible();
    const no = await runCliPromptPty(
      ["upload", "spec.html", "--api-url", noStub.url],
      "Upload without a project?",
      "n\n",
      { cwd: root },
    );
    expect(no.code).toBe(1);
    expect(no.text).toContain("--no-project");
    expect(noStub.requests).toHaveLength(1);

    const plainStub = await inaccessible();
    const plain = await runCli(["upload", "spec.html", "--api-url", plainStub.url], { cwd: root });
    expect(plain.code).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toContain("PROJECT_NOT_FOUND");
    expect(plain.stderr).toContain("--no-project");
    expect(plainStub.requests).toHaveLength(1);

    const jsonStub = await inaccessible();
    const json = await runCli(
      ["upload", "spec.html", "--json", "--api-url", jsonStub.url],
      { cwd: root },
    );
    expect(json.code).toBe(1);
    expect(json.stdout).toBe("");
    const jsonError = JSON.parse(json.stderr) as { error: { code: string; message: string } };
    expect(jsonError.error.code).toBe("PROJECT_NOT_FOUND");
    expect(jsonError.error.message).toContain("--no-project");
    expect(jsonStub.requests).toHaveLength(1);

    const forbidden = () =>
      startStub((request) => {
        if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
          return {
            status: 403,
            body: { error: { code: "FORBIDDEN", message: "This request origin is not allowed." } },
          };
        }
        if (request.method === "POST" && request.url === "/api/v1/artifacts") {
          return accepted(11);
        }
        throw new Error(`unexpected request ${request.method} ${request.url}`);
      });

    const forbiddenStub = await forbidden();
    const forbiddenPlain = await runCli(["upload", "spec.html", "--api-url", forbiddenStub.url], { cwd: root });
    expect(forbiddenPlain.code).toBe(1);
    expect(forbiddenPlain.stdout).toBe("");
    expect(forbiddenPlain.stderr).toBe("FORBIDDEN: This request origin is not allowed.\n");
    expect(forbiddenPlain.stderr).not.toContain("--no-project");
    expect(forbiddenStub.requests).toHaveLength(1);

    const membershipStub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return {
          status: 403,
          body: { error: { code: "FORBIDDEN", message: "You are no longer a member of this organization." } },
        };
      }
      if (request.method === "POST" && request.url === "/api/v1/artifacts") {
        return accepted(11);
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const membership = await runCli(["upload", "spec.html", "--api-url", membershipStub.url], { cwd: root });
    expect(membership.code).toBe(1);
    expect(membership.stdout).toBe("");
    expect(membership.stderr).toBe("FORBIDDEN: You are no longer a member of this organization.\n");
    expect(membership.stderr).not.toContain("--no-project");
    expect(membershipStub.requests).toHaveLength(1);

    const forbiddenPtyStub = await forbidden();
    const forbiddenPty = await runCliPromptPty(
      ["upload", "spec.html", "--api-url", forbiddenPtyStub.url],
      "Upload without a project?",
      "y\n",
      { cwd: root },
    );
    expect(forbiddenPty.code).toBe(1);
    expect(forbiddenPty.text).not.toContain("Upload without a project?");
    expect(forbiddenPty.text).toContain("FORBIDDEN: This request origin is not allowed.");
    expect(forbiddenPtyStub.requests).toHaveLength(1);
  });

  it("offers the unlinked fallback when the factrove.json project disappears during upload", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    await writeFile(join(root, "spec.html"), "<h1>Spec</h1>");

    const deletionRace = () => {
      let uploadAttempts = 0;
      return startStub((request) => {
        if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
          return { status: 200, body: { project: projectRecord } };
        }
        if (request.method === "POST" && request.url === "/api/v1/artifacts") {
          uploadAttempts += 1;
          if (uploadAttempts === 1) {
            return {
              status: 404,
              body: { error: { code: "PROJECT_NOT_FOUND", message: "Project was not found." } },
            };
          }
          return accepted(11);
        }
        throw new Error(`unexpected request ${request.method} ${request.url}`);
      });
    };

    const yesStub = await deletionRace();
    const yes = await runCliPromptPty(
      ["upload", "spec.html", "--api-url", yesStub.url],
      "Upload without a project?",
      "y\n",
      { cwd: root },
    );
    expect(yes.code).toBe(0);
    expect(yes.text).toContain("Upload without a project?");
    expect(yes.text).toContain(artifactId);
    expect(yesStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /api/v1/projects/${projectId}`,
      "POST /api/v1/artifacts",
      "POST /api/v1/artifacts",
    ]);
    const retryParts = multipartParts(
      yesStub.requests[2]?.contentType ?? "",
      yesStub.requests[2]?.body ?? Buffer.alloc(0),
    );
    expect(retryParts.find((part) => part.name === "projectId")).toBeUndefined();
    expect(retryParts.find((part) => part.name === "type")).toBeUndefined();

    const plainStub = await deletionRace();
    const plain = await runCli(["upload", "spec.html", "--api-url", plainStub.url], { cwd: root });
    expect(plain.code).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toContain("PROJECT_NOT_FOUND");
    expect(plain.stderr).toContain("--no-project");
    expect(plainStub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /api/v1/projects/${projectId}`,
      "POST /api/v1/artifacts",
    ]);
  });

  it("list defaults to the factrove.json project and prints a notice on stderr", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    const nested = join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    const body = {
      items: [
        {
          ...created(12).artifact,
          projectId,
          type: "tech_spec" as const,
          name: "Scoped spec",
        },
      ],
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: { project: projectRecord } };
      }
      if (request.method === "GET" && request.url?.startsWith("/api/v1/artifacts?")) {
        return { status: 200, body };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(["list"], { cwd: nested, env: { FACTROVE_API_URL: stub.url } });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${artifactId}  tech_spec  html  private  Scoped spec\n`);
    expect(result.stderr).toBe(
      "Project: Acme backend (from factrove.json); use --all to search across projects\n"
      + "Non-project artifacts were filtered out.\n",
    );
    expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /api/v1/projects/${projectId}`,
      `GET /api/v1/artifacts?view=mine&projectId=${projectId}`,
    ]);
  });

  it("list prints the scoped notice even with no results and intersects view and type", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: { project: projectRecord } };
      }
      if (request.method === "GET" && request.url?.startsWith("/api/v1/artifacts?")) {
        return { status: 200, body: { items: [] } };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });
    const result = await runCli(
      ["list", "--view", "org", "--type", "tech_spec"],
      { cwd: root, env: { FACTROVE_API_URL: stub.url } },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "Project: Acme backend (from factrove.json); use --all to search across projects",
    );
    expect(result.stderr).toContain("Non-project artifacts were filtered out.");
    expect(stub.requests[1]?.url).toBe(
      `/api/v1/artifacts?view=org&type=tech_spec&projectId=${projectId}`,
    );
  });

  it("list --json keeps stdout clean and --project/--all override factrove.json", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    const body = {
      items: [{ ...created(12).artifact, projectId, name: "Scoped spec" }],
    };
    const stub = await startStub((request) => {
      if (request.method === "GET" && request.url === `/api/v1/projects/${projectId}`) {
        return { status: 200, body: { project: projectRecord } };
      }
      if (request.method === "GET" && request.url?.startsWith("/api/v1/artifacts?")) {
        return { status: 200, body };
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`);
    });

    const json = await runCli(["list", "--json"], { cwd: root, env: { FACTROVE_API_URL: stub.url } });
    expect(json.code).toBe(0);
    expect(json.stdout.endsWith("\n")).toBe(true);
    expect(JSON.parse(json.stdout)).toEqual(body);
    expect(json.stderr).toBe("");
    expect(stub.requests[0]?.url).toBe(`/api/v1/projects/${projectId}`);
    expect(stub.requests[1]?.url).toBe(`/api/v1/artifacts?view=mine&projectId=${projectId}`);

    const override = await runCli(
      ["list", "--project", otherProjectId, "--json"],
      { cwd: root, env: { FACTROVE_API_URL: stub.url } },
    );
    expect(override.code).toBe(0);
    expect(override.stdout.endsWith("\n")).toBe(true);
    expect(JSON.parse(override.stdout)).toEqual(body);
    expect(override.stderr).toBe("");
    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[2]?.url).toBe(`/api/v1/artifacts?view=mine&projectId=${otherProjectId}`);

    const all = await runCli(["list", "--all"], { cwd: root, env: { FACTROVE_API_URL: stub.url } });
    expect(all.code).toBe(0);
    expect(all.stdout).toBe(`${artifactId}  general  html  private  Scoped spec\n`);
    expect(all.stderr).toBe("");
    expect(stub.requests).toHaveLength(4);
    expect(stub.requests[3]?.url).toBe("/api/v1/artifacts?view=mine");
  });

  it("list outside a linked repo stays unscoped", async () => {
    const directory = await makeTemp();
    await writeRepoConfig(directory);
    const stub = await startStub(() => ({ status: 200, body: { items: [] } }));
    const result = await runCli(["list", "--json"], {
      cwd: directory,
      env: { FACTROVE_API_URL: stub.url },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('{"items":[]}\n');
    expect(result.stderr).toBe("");
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.url).toBe("/api/v1/artifacts?view=mine");
  });

  it("list fails clearly when the factrove.json project is inaccessible", async () => {
    const root = await makeGitRepo();
    await writeRepoConfig(root);
    const stub = await startStub(() => ({
      status: 404,
      body: { error: { code: "PROJECT_NOT_FOUND", message: "Project was not found." } },
    }));
    const result = await runCli(["list"], { cwd: root, env: { FACTROVE_API_URL: stub.url } });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("PROJECT_NOT_FOUND");
    expect(result.stderr).toContain("--all");
    expect(stub.requests).toHaveLength(1);
  });
});

describe("factrove configure", () => {
  it("stores a profile from stdin without printing the key", async () => {
    const directory = await makeTemp();
    const key = "ftrv_configure_secret_value";
    const result = await runCliInput(
      ["configure", "--profile", "dev"],
      `${key}\nhttp://127.0.0.1:3999\n`,
      { FACTROVE_CONFIG_DIR: directory, FACTROVE_API_KEY: "" },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('Configured profile "dev" for http://127.0.0.1:3999.\n');
    expect(result.stdout).not.toContain(key);
    expect(result.stderr).not.toContain(key);
    const credentials = await readFile(join(directory, "credentials"), "utf8");
    expect(credentials).toContain(`[dev]\nfactrove_api_key = ${key}\n`);
    const config = await readFile(join(directory, "config"), "utf8");
    expect(config).toContain("api_url = http://127.0.0.1:3999");
    expect((await stat(join(directory, "credentials"))).mode & 0o777).toBe(0o600);
  });

  it("lets an explicit --profile beat FACTROVE_API_KEY", async () => {
    const directory = await makeTemp();
    await writeFile(
      join(directory, "credentials"),
      "[dev]\nfactrove_api_key = ftrv_from_profile\n\n[default]\nfactrove_api_key = ftrv_from_default\n",
    );
    const stub = await startStub(() => accepted(1));
    const fromProfile = await runCli(["upload", fixturePath, "--profile", "dev", "--api-url", stub.url], {
      env: { FACTROVE_CONFIG_DIR: directory, FACTROVE_API_KEY: "ftrv_from_env" },
    });
    expect(fromProfile.code).toBe(0);
    expect(stub.requests[0]?.authorization).toBe("Bearer ftrv_from_profile");
    expect(fromProfile.stdout).not.toContain("ftrv_from_env");

    const fromEnv = await runCli(["upload", fixturePath, "--api-url", stub.url], {
      env: { FACTROVE_CONFIG_DIR: directory, FACTROVE_API_KEY: "ftrv_from_env" },
    });
    expect(fromEnv.code).toBe(0);
    expect(stub.requests[1]?.authorization).toBe("Bearer ftrv_from_env");
  });

  it("replaces an existing credentials file through a private temporary file", async () => {
    const directory = await makeTemp();
    const credentials = join(directory, "credentials");
    await writeFile(credentials, "[default]\nfactrove_api_key = ftrv_old\n", { mode: 0o644 });
    await chmod(credentials, 0o644);
    const key = "ftrv_replaced_secret";
    const result = await runCliInput(["configure"], `${key}\nhttp://127.0.0.1:3999\n`, {
      FACTROVE_CONFIG_DIR: directory,
      FACTROVE_API_KEY: "",
    });
    expect(result.code).toBe(0);
    const text = await readFile(credentials, "utf8");
    expect(text).toContain(key);
    expect(text).not.toContain("ftrv_old");
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    const names = await readdir(directory);
    expect(names.filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("writes through a credentials symlink to the existing target", async () => {
    const directory = await makeTemp();
    const targetDirectory = await makeTemp();
    const target = join(targetDirectory, "credentials");
    await writeFile(target, "[default]\nfactrove_api_key = ftrv_old\n", { mode: 0o644 });
    const link = join(directory, "credentials");
    await symlink(target, link);
    const key = "ftrv_symlink_secret";
    const result = await runCliInput(["configure"], `${key}\nhttp://127.0.0.1:3999\n`, {
      FACTROVE_SHARED_CREDENTIALS_FILE: link,
      FACTROVE_CONFIG_DIR: directory,
      FACTROVE_API_KEY: "",
    });
    expect(result.code).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    const text = await readFile(target, "utf8");
    expect(text).toContain(key);
    expect(text).not.toContain("ftrv_old");
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  it("writes through a dangling credentials symlink", async () => {
    const directory = await makeTemp();
    const link = join(directory, "credentials");
    await symlink("stored-credentials", link);
    const key = "ftrv_dangling_symlink";
    const result = await runCliInput(["configure"], `${key}\nhttp://127.0.0.1:3999\n`, {
      FACTROVE_SHARED_CREDENTIALS_FILE: link,
      FACTROVE_CONFIG_DIR: directory,
      FACTROVE_API_KEY: "",
    });
    expect(result.code).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    const target = join(directory, "stored-credentials");
    expect((await lstat(target)).isSymbolicLink()).toBe(false);
    expect(await readFile(target, "utf8")).toContain(key);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  it("keeps the mode of an existing directory that holds a custom credentials file", async () => {
    const parent = await makeTemp();
    await chmod(parent, 0o755);
    const credentials = join(parent, "shared-credentials");
    const config = join(parent, "shared-config");
    const key = "ftrv_custom_path_secret";
    const result = await runCliInput(["configure"], `${key}\nhttp://127.0.0.1:3999\n`, {
      FACTROVE_SHARED_CREDENTIALS_FILE: credentials,
      FACTROVE_CONFIG_FILE: config,
      FACTROVE_API_KEY: "",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(key);
    expect((await stat(parent)).mode & 0o777).toBe(0o755);
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    expect((await stat(config)).mode & 0o777).toBe(0o600);
    expect(await readFile(credentials, "utf8")).toContain(key);
  });

  it("restricts only directories created for a custom credentials path", async () => {
    const parent = await makeTemp();
    await chmod(parent, 0o755);
    const created = join(parent, "factrove");
    const credentials = join(created, "credentials");
    const key = "ftrv_created_dir_secret";
    const result = await runCliInput(["configure"], `${key}\nhttp://127.0.0.1:3999\n`, {
      FACTROVE_SHARED_CREDENTIALS_FILE: credentials,
      FACTROVE_CONFIG_DIR: created,
      FACTROVE_API_KEY: "",
    });
    expect(result.code).toBe(0);
    expect((await stat(parent)).mode & 0o777).toBe(0o755);
    expect((await stat(created)).mode & 0o777).toBe(0o700);
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    expect((await stat(join(created, "config"))).mode & 0o777).toBe(0o600);
  });

  it("prints only the origin and rejects a URL that carries credentials", async () => {
    const directory = await makeTemp();
    const key = "ftrv_configure_origin_only";
    const saved = await runCliInput(
      ["configure", "--profile", "dev", "--api-key", key, "--api-url", "http://127.0.0.1:3999/api/v1?safe=1"],
      "",
      { FACTROVE_CONFIG_DIR: directory, FACTROVE_API_KEY: "" },
    );
    expect(saved.code).toBe(0);
    expect(saved.stdout).toBe('Configured profile "dev" for http://127.0.0.1:3999.\n');
    expect(saved.stdout).not.toContain("/api/v1");
    expect(saved.stdout).not.toContain("safe=1");
    expect(saved.stdout).not.toContain(key);
    expect(saved.stderr).not.toContain(key);
    const config = await readFile(join(directory, "config"), "utf8");
    expect(config).toContain("api_url = http://127.0.0.1:3999/api/v1?safe=1");

    const rejectedUser = await runCliInput(
      ["configure", "--api-key", key, "--api-url", "http://cfg-user:cfg-pass-s3cret@127.0.0.1:3999"],
      "",
      { FACTROVE_CONFIG_DIR: directory, FACTROVE_API_KEY: "" },
    );
    expect(rejectedUser.code).toBe(1);
    expect(rejectedUser.stdout).toBe("");
    expect(rejectedUser.stderr).toContain("INVALID_INPUT");
    expect(rejectedUser.stderr).not.toContain("cfg-user");
    expect(rejectedUser.stderr).not.toContain("cfg-pass-s3cret");

    const rejectedQuery = await runCliInput(
      ["configure", "--api-key", key, "--api-url", "http://127.0.0.1:4001/?token=query-token-s3cret"],
      "",
      { FACTROVE_CONFIG_DIR: directory, FACTROVE_API_KEY: "" },
    );
    expect(rejectedQuery.code).toBe(1);
    expect(rejectedQuery.stdout).toBe("");
    expect(rejectedQuery.stderr).toContain("INVALID_INPUT");
    expect(rejectedQuery.stderr).not.toContain("query-token-s3cret");
    const still = await readFile(join(directory, "config"), "utf8");
    expect(still).toContain("api_url = http://127.0.0.1:3999/api/v1?safe=1");
    expect(still).not.toContain("4001");
    expect(still).not.toContain("query-token-s3cret");
    expect(still).not.toContain("cfg-pass-s3cret");
  });

  it("shows only the origin in the terminal URL prompt", async () => {
    const directory = await makeTemp();
    const key = "ftrv_configure_prompt_key";
    const secretUrl = "http://cfg-user:cfg-pass-s3cret@127.0.0.1:3999/api/v1?token=query-token-s3cret&safe=1";
    const env = {
      FACTROVE_CONFIG_DIR: directory,
      FACTROVE_API_KEY: "",
      FACTROVE_API_URL: secretUrl,
    };
    const answered = await runConfigurePty(
      ["configure", "--api-key", key],
      "http://127.0.0.1:4002\n",
      env,
    );
    expect(answered.code).toBe(0);
    expect(answered.text).toContain("Factrove API URL [http://127.0.0.1:3999]:");
    expect(answered.text).toContain('Configured profile "default" for http://127.0.0.1:4002.');
    expectPromptHidesUrlSecrets(answered.text);
    const config = await readFile(join(directory, "config"), "utf8");
    expect(config).toContain("api_url = http://127.0.0.1:4002");
    expect(config).not.toContain("cfg-pass-s3cret");
    expect(config).not.toContain("query-token-s3cret");

    await writeFile(
      join(directory, "config"),
      "[stored]\napi_url = http://cfg-user:cfg-pass-s3cret@127.0.0.1:4010/secret?token=query-token-s3cret\n",
    );
    const fromProfile = await runConfigurePty(["configure", "--profile", "stored", "--api-key", key], "\n", {
      FACTROVE_CONFIG_DIR: directory,
      FACTROVE_API_KEY: "",
    });
    expect(fromProfile.code).toBe(1);
    expect(fromProfile.text).toContain("Factrove API URL [http://127.0.0.1:4010]:");
    expect(fromProfile.text).toContain("API URL must not include a username or password.");
    expectPromptHidesUrlSecrets(fromProfile.text);
    const unchanged = await readFile(join(directory, "config"), "utf8");
    expect(unchanged).toContain("api_url = http://cfg-user:cfg-pass-s3cret@127.0.0.1:4010/secret?token=query-token-s3cret");
  });

  it("fails a command that has no API key", async () => {
    const result = await runCli(["upload", fixturePath], { env: { FACTROVE_API_KEY: "" } });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `${missingRepoHint}INVALID_INPUT: An API key is required. Run: factrove configure\n`,
    );
    expect(result.stdout).toBe("");
  });
});

type StubResult = {
  status: number;
  body: unknown;
  contentType?: string;
};

async function startStub(
  respond: (request: CapturedRequest) => StubResult | Promise<StubResult>,
): Promise<Stub> {
  const requests: CapturedRequest[] = [];
  const server = createServer((message, response) => {
    void readRequest(message).then(async (request) => {
      requests.push(request);
      try {
        const result = await respond(request);
        const contentType = result.contentType ?? "application/json";
        const payload = contentType.startsWith("application/json") ? JSON.stringify(result.body) : String(result.body);
        response.writeHead(result.status, { "content-type": contentType });
        response.end(payload);
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : "stub failed" } }));
      }
    });
  });
  await listen(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("HTTP stub did not bind a TCP port");
  }
  const stub: Stub = {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => closeServer(server),
  };
  cleanup.push(stub.close);
  return stub;
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function readRequest(message: IncomingMessage): Promise<CapturedRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    message.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    message.on("error", reject);
    message.on("end", () => {
      const header = message.headers["content-type"];
      const authorization = message.headers.authorization;
      resolve({
        method: message.method,
        url: message.url,
        contentType: Array.isArray(header) ? header.join(", ") : header ?? "",
        authorization: Array.isArray(authorization) ? authorization.join(", ") : authorization ?? "",
        body: Buffer.concat(chunks),
      });
    });
  });
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await listen(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Could not reserve a closed port");
  }
  await closeServer(server);
  return address.port;
}

type CliResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

function expectPromptHidesUrlSecrets(text: string): void {
  expect(text).not.toContain("cfg-user");
  expect(text).not.toContain("cfg-pass-s3cret");
  expect(text).not.toContain("query-token-s3cret");
  expect(text).not.toContain("token=");
  expect(text).not.toContain("/api/v1");
  expect(text).not.toContain("/secret");
  expect(text).not.toContain("safe=1");
}

function runConfigurePty(
  args: string[],
  answer: string,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; text: string }> {
  const script = `
import os, pty, select, time, json, sys
node, cli = sys.argv[1], sys.argv[2]
rest = sys.argv[3:]
answer = os.environ["FACTROVE_CONFIGURE_PTY_ANSWER"].encode()
pid, fd = pty.fork()
if pid == 0:
    os.execv(node, [node, cli, *rest])
buf = b""
answered = False
code = None
deadline = time.time() + 8
while time.time() < deadline and code is None:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if chunk:
            buf += chunk
            if (not answered) and b"Factrove API URL [" in buf and b"]: " in buf:
                answered = True
                os.write(fd, answer)
    waited, status = os.waitpid(pid, os.WNOHANG)
    if waited:
        code = os.waitstatus_to_exitcode(status)
text = buf.decode("utf-8", "replace").replace("\\r", "")
sys.stdout.write(json.dumps({"code": code, "text": text}))
`;
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", script, process.execPath, cliPath, ...args], {
      env: { ...cliEnv(envOverrides), FACTROVE_CONFIGURE_PTY_ANSWER: answer },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`PTY command timed out: ${args.join(" ")}`));
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`PTY helper exited ${code}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout) as { code: number | null; text: string });
    });
  });
}

function runCliPty(
  args: string[],
  action: "eof" | "sigint",
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; text: string }> {
  const script = `
import os, pty, select, time, json, sys
node, cli, action = sys.argv[1], sys.argv[2], sys.argv[3]
rest = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(node, [node, cli, *rest])
buf = b""
acted = False
code = None
deadline = time.time() + 8
while time.time() < deadline and code is None:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if chunk:
            buf += chunk
            if not acted and b"Delete artifact" in buf:
                acted = True
                if action == "eof":
                    os.write(fd, b"\\x04")
                else:
                    os.kill(pid, 2)
    waited, status = os.waitpid(pid, os.WNOHANG)
    if waited:
        code = os.waitstatus_to_exitcode(status)
text = buf.decode("utf-8", "replace").replace("\\r", "")
sys.stdout.write(json.dumps({"code": code, "text": text}))
`;
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", script, process.execPath, cliPath, action, ...args], {
      env: cliEnv(envOverrides),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`PTY command timed out: ${args.join(" ")}`));
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`PTY helper exited ${code}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout) as { code: number | null; text: string });
    });
  });
}

function runCliPromptPty(
  args: string[],
  promptNeedle: string,
  answer: string,
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ code: number | null; text: string }> {
  const script = `
import os, pty, select, time, json, sys
node, cli = sys.argv[1], sys.argv[2]
rest = sys.argv[3:]
needle = os.environ["FACTROVE_PROMPT_PTY_NEEDLE"].encode()
answer = os.environ["FACTROVE_PROMPT_PTY_ANSWER"].encode()
pid, fd = pty.fork()
if pid == 0:
    os.execv(node, [node, cli, *rest])
buf = b""
answered = False
code = None
deadline = time.time() + 8
while time.time() < deadline and code is None:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if chunk:
            buf += chunk
            if (not answered) and needle in buf:
                answered = True
                os.write(fd, answer)
    waited, status = os.waitpid(pid, os.WNOHANG)
    if waited:
        code = os.waitstatus_to_exitcode(status)
text = buf.decode("utf-8", "replace").replace("\\r", "")
sys.stdout.write(json.dumps({"code": code, "text": text}))
`;
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", script, process.execPath, cliPath, ...args], {
      cwd: options?.cwd ?? repoRoot,
      env: {
        ...cliEnv(options?.env),
        FACTROVE_PROMPT_PTY_NEEDLE: promptNeedle,
        FACTROVE_PROMPT_PTY_ANSWER: answer,
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`PTY command timed out: ${args.join(" ")}`));
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`PTY helper exited ${code}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout) as { code: number | null; text: string });
    });
  });
}

function runCli(args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<CliResult> {
  return runCommand(process.execPath, [cliPath, ...args], options?.cwd ?? repoRoot, options?.env);
}

function runCliInput(args: string[], input: string, envOverrides?: NodeJS.ProcessEnv): Promise<CliResult> {
  const env = cliEnv(envOverrides);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out: ${args.join(" ")}`));
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function runCliBytes(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const env = cliEnv();
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Command timed out"));
    }, 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`CLI exited ${code}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

function cliEnv(envOverrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.FACTROVE_API_URL;
  delete env.INIT_CWD;
  delete env.FACTROVE_PROFILE;
  delete env.FACTROVE_API_KEY;
  delete env.FACTROVE_DEV_API_URL;
  delete env.FACTROVE_SHARED_CREDENTIALS_FILE;
  delete env.FACTROVE_CONFIG_FILE;
  env.FACTROVE_CONFIG_DIR = "/tmp/factrove-cli-absent-7044";
  env.FACTROVE_CLI_ENV_FILE = "/tmp/factrove-cli-env-absent-7044";
  Object.assign(env, envOverrides);
  if (env.FACTROVE_API_KEY === undefined) {
    env.FACTROVE_API_KEY = "ftrv_test_key";
  }
  return env;
}

function devFileEnv(envFile: string, configDir: string | undefined, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    FACTROVE_CLI_ENV_FILE: envFile,
    ...(configDir ? { FACTROVE_CONFIG_DIR: configDir } : {}),
    ...overrides,
  };
}

function runLauncher(args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<CliResult> {
  return runCommand(process.execPath, [launcherPath, ...args], options?.cwd ?? repoRoot, options?.env);
}

async function writeCliEnvFile(contents: string): Promise<string> {
  const directory = await makeTemp();
  const path = join(directory, "cli.env");
  await writeFile(path, `${contents}\n`, { mode: 0o600 });
  return path;
}

async function writeProfile(directory: string, profile: string, apiKey: string, apiUrl?: string): Promise<void> {
  await writeFile(join(directory, "credentials"), `[${profile}]\nfactrove_api_key = ${apiKey}\n`, { mode: 0o600 });
  if (apiUrl !== undefined) {
    const section = profile === "default" ? "default" : `profile ${profile}`;
    await writeFile(join(directory, "config"), `[${section}]\napi_url = ${apiUrl}\n`, { mode: 0o600 });
  }
}

async function unreadableEnvPath(): Promise<string> {
  const directory = await makeTemp();
  const file = join(directory, ".env");
  await writeFile(file, "FACTROVE_API_URL=http://127.0.0.1:9\n", { mode: 0o600 });
  await chmod(file, 0o000);
  try {
    await readFile(file, "utf8");
  } catch {
    return file;
  }
  return directory;
}

function runCommand(command: string, args: string[], cwd: string, envOverrides?: NodeJS.ProcessEnv): Promise<CliResult> {
  const env = cliEnv(envOverrides);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out: ${command} ${args.join(" ")}`));
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function multipartParts(contentType: string, body: Buffer): Array<{ name: string; filename?: string; contentType?: string; data: Buffer }> {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) {
    throw new Error(`Missing multipart boundary in ${contentType}`);
  }
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Array<{ name: string; filename?: string; data: Buffer }> = [];
  for (const section of splitBuffer(body, delimiter)) {
    let chunk = section;
    if (chunk.subarray(0, 2).equals(Buffer.from("\r\n"))) {
      chunk = chunk.subarray(2);
    }
    if (chunk.length === 0 || chunk.subarray(0, 2).equals(Buffer.from("--"))) {
      continue;
    }
    const headerEnd = chunk.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      continue;
    }
    const header = chunk.subarray(0, headerEnd).toString("utf8");
    let data = chunk.subarray(headerEnd + 4);
    if (data.subarray(-2).equals(Buffer.from("\r\n"))) {
      data = data.subarray(0, -2);
    }
    const name = /name="([^"]*)"/.exec(header)?.[1];
    if (!name) {
      continue;
    }
    const filename = /filename="([^"]*)"/.exec(header)?.[1];
    const partType = /content-type:\s*([^\r\n;]+)/i.exec(header)?.[1]?.trim();
    parts.push({
      name,
      data,
      ...(filename === undefined ? {} : { filename }),
      ...(partType === undefined ? {} : { contentType: partType }),
    });
  }
  return parts;
}

function splitBuffer(buffer: Buffer, delimiter: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  while (start <= buffer.length) {
    const index = buffer.indexOf(delimiter, start);
    if (index === -1) {
      parts.push(buffer.subarray(start));
      break;
    }
    parts.push(buffer.subarray(start, index));
    start = index + delimiter.length;
  }
  return parts;
}

async function makeTemp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factrove-cli-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeGitRepo(): Promise<string> {
  const directory = await makeTemp();
  execFileSync("git", ["init", "-q"], { cwd: directory });
  return directory;
}

async function makeGitRepoWithRemotes(remotes: Array<[string, string]>): Promise<string> {
  const directory = await makeGitRepo();
  for (const [name, url] of remotes) {
    execFileSync("git", ["remote", "add", name, url], { cwd: directory });
  }
  return directory;
}

async function writeRepoConfig(
  root: string,
  overrides: {
    projectId?: string;
    repositoryProviderDomain?: string;
    repositoryId?: string;
  } = {},
): Promise<void> {
  await writeFile(
    join(root, "factrove.json"),
    `${JSON.stringify(
      {
        projectId: overrides.projectId ?? projectId,
        repositoryProviderDomain: overrides.repositoryProviderDomain ?? "github.com",
        repositoryId: overrides.repositoryId ?? "acme/acme-backend",
      },
      null,
      2,
    )}\n`,
  );
}
