import { describe, expect, it } from "vitest";
import { CliError } from "../src/cli-error.js";
import { parseGitRemoteUrl } from "../src/project-init.command.js";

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
