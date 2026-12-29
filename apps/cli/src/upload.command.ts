import { createInterface } from "node:readline/promises";
import { Inject, Injectable } from "@nestjs/common";
import { FactroveApiError, type FactroveProjectsClient } from "@factrove/api-client";
import type { ArtifactEnvelope, ArtifactType } from "@factrove/contracts";
import { callApi } from "./api-call.js";
import { CliConfigService } from "./cli-config.service.js";
import { CliError } from "./cli-error.js";
import { FACTROVE_CLIENT } from "./factrove-client.token.js";
import { helpText } from "./parse-args.js";
import { resolveProjectRef } from "./project-ref.js";
import { assertRepoConfigMatchesProject, loadRepoConfig, type RepoConfig } from "./repo-config.js";
import { assertContentMatchesExtension, uploadPartType, UploadFileService } from "./upload-file.service.js";

@Injectable()
export class UploadCommand {
  constructor(
    @Inject(CliConfigService) private readonly config: CliConfigService,
    @Inject(UploadFileService) private readonly files: UploadFileService,
    @Inject(FACTROVE_CLIENT) private readonly client: FactroveProjectsClient,
  ) {}

  async execute(): Promise<void> {
    const invocation = this.config.load();
    if (invocation.kind === "help") {
      process.stdout.write(helpText(invocation.command));
      return;
    }
    if (invocation.kind !== "upload") {
      throw new CliError("INVALID_INPUT", "Missing command. Run: factrove --help");
    }

    const upload = await this.files.read(invocation.path);
    if (!invocation.force) {
      assertContentMatchesExtension(upload);
    }
    const file = new Blob([arrayBufferOf(upload.bytes)], { type: uploadPartType(upload.filename) });
    const artifactId = invocation.artifactId;
    const name = invocation.name === null ? undefined : invocation.name;
    const explicitType = invocation.type === null ? undefined : invocation.type;
    const projectReference = invocation.project;

    let projectId: string | undefined;
    let type = explicitType;
    let repoConfig: RepoConfig | undefined;
    let repoConfigPath: string | undefined;
    if (artifactId === null) {
      if (projectReference !== null) {
        projectId = await callApi(invocation.apiUrl, () => resolveProjectRef(this.client, projectReference));
      } else if (!invocation.noProject) {
        const repo = await loadRepoConfig();
        if (repo.kind === "valid") {
          repoConfig = repo.config;
          repoConfigPath = repo.configPath;
          projectId = repo.config.projectId;
          if (type === undefined) {
            type = "tech_spec";
          }
        } else if (repo.kind === "missing" && !invocation.json) {
          process.stderr.write("Hint: run `factrove project init` to link this repository to a project.\n");
        }
      }
    }

    // Replace publishes the current HTML. A later version can keep the previous bytes.
    let envelope: ArtifactEnvelope;
    if (artifactId !== null) {
      envelope = await callApi(invocation.apiUrl, () =>
        this.client.replaceArtifactContent(artifactId, {
          file,
          filename: upload.filename,
          name,
          type,
        }),
      );
    } else {
      envelope = await uploadNewArtifact(invocation.apiUrl, this.client, {
        file,
        filename: upload.filename,
        accessType: invocation.access,
        name,
        type,
        projectId,
        repoConfig,
        repoConfigPath,
        explicitType,
        json: invocation.json,
      });
    }

    if (invocation.json) {
      process.stdout.write(`${JSON.stringify(envelope)}\n`);
      return;
    }
    process.stdout.write(`${envelope.artifact.id}\n`);
  }
}

type UploadInput = {
  file: Blob;
  filename: string;
  accessType: "private" | "org_shared";
  name?: string;
  type?: ArtifactType;
  projectId?: string;
  repoConfig?: RepoConfig;
  repoConfigPath?: string;
  explicitType?: ArtifactType;
  json: boolean;
};

async function uploadNewArtifact(
  apiUrl: string,
  client: FactroveProjectsClient,
  input: UploadInput,
): Promise<Awaited<ReturnType<FactroveProjectsClient["uploadArtifact"]>>> {
  const args = {
    file: input.file,
    filename: input.filename,
    accessType: input.accessType,
    name: input.name,
    type: input.type,
  };
  const repoConfig = input.repoConfig;
  const repoConfigPath = input.repoConfigPath;
  try {
    if (repoConfig !== undefined && repoConfigPath !== undefined) {
      const envelope = await callApi(apiUrl, () => client.getProject(repoConfig.projectId));
      assertRepoConfigMatchesProject(
        repoConfigPath,
        repoConfig,
        envelope.project,
        "`--project` or `--no-project`",
      );
    }
    return await callApi(apiUrl, () =>
      client.uploadArtifact({ ...args, ...(input.projectId === undefined ? {} : { projectId: input.projectId }) }),
    );
  } catch (error) {
    if (
      repoConfig === undefined
      || repoConfigPath === undefined
      || !isInaccessibleProject(error)
    ) {
      throw error;
    }
    if (input.json || !process.stdin.isTTY) {
      throw inaccessibleProjectError(error, repoConfig.projectId, repoConfigPath);
    }
    const uploadUnlinked = await promptUploadWithoutProject(repoConfig.projectId, repoConfigPath);
    if (!uploadUnlinked) {
      throw inaccessibleProjectError(error, repoConfig.projectId, repoConfigPath);
    }
    return await callApi(apiUrl, () => client.uploadArtifact({ ...args, type: input.explicitType }));
  }
}

function isInaccessibleProject(error: unknown): error is FactroveApiError {
  return error instanceof FactroveApiError
    && (error.code === "PROJECT_NOT_FOUND" || error.code === "FORBIDDEN");
}

function inaccessibleProjectError(
  cause: FactroveApiError,
  projectId: string,
  configPath: string,
): FactroveApiError {
  return new FactroveApiError(
    `You do not have permission to use project ${projectId} from ${configPath}. Upload without a project with --no-project.`,
    { status: cause.status, code: cause.code },
  );
}

async function promptUploadWithoutProject(projectId: string, configPath: string): Promise<boolean> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const abort = new AbortController();
  const cancel = (): void => {
    abort.abort();
  };
  reader.on("close", cancel);
  process.on("SIGINT", cancel);
  try {
    const answer = await reader.question(
      `Project ${projectId} from ${configPath} is not accessible. Upload without a project? [y/N] `,
      { signal: abort.signal },
    );
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } catch {
    return false;
  } finally {
    process.off("SIGINT", cancel);
    reader.close();
  }
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const buffer = bytes.buffer;
  if (buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength) {
    return buffer;
  }
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
