import { Inject, Injectable } from "@nestjs/common";
import { FactroveApiError, type FactroveProjectsClient } from "@factrove/api-client";
import type { ArtifactDto } from "@factrove/contracts";
import { callApi } from "./api-call.js";
import { CliConfigService } from "./cli-config.service.js";
import { CliError } from "./cli-error.js";
import { FACTROVE_CLIENT } from "./factrove-client.token.js";
import { resolveProjectRef } from "./project-ref.js";
import { assertRepoConfigMatchesProject, loadRepoConfig } from "./repo-config.js";

@Injectable()
export class ListCommand {
  constructor(
    @Inject(CliConfigService) private readonly config: CliConfigService,
    @Inject(FACTROVE_CLIENT) private readonly client: FactroveProjectsClient,
  ) {}

  async execute(): Promise<void> {
    const invocation = this.config.load();
    if (invocation.kind !== "list") {
      throw new CliError("INVALID_INPUT", "Missing command. Run: factrove --help");
    }
    const projectReference = invocation.project;
    let projectId: string | undefined;
    let repoProjectName: string | undefined;
    if (invocation.all) {
      projectId = undefined;
    } else if (projectReference !== null) {
      projectId = await callApi(invocation.apiUrl, () => resolveProjectRef(this.client, projectReference));
    } else {
      const repo = await loadRepoConfig();
      if (repo.kind === "valid") {
        const envelope = await callApi(invocation.apiUrl, () => this.client.getProject(repo.config.projectId))
          .catch((error: unknown) => {
            if (
              error instanceof FactroveApiError
              && (error.code === "PROJECT_NOT_FOUND" || error.code === "FORBIDDEN")
            ) {
              throw new FactroveApiError(
                `You do not have permission to use project ${repo.config.projectId} from ${repo.configPath}. Use --all to list across projects.`,
                { status: error.status, code: error.code },
              );
            }
            throw error;
          });
        assertRepoConfigMatchesProject(
          repo.configPath,
          repo.config,
          envelope.project,
          "`--project` or `--all`",
        );
        projectId = repo.config.projectId;
        repoProjectName = envelope.project.name;
      }
    }
    const envelope = await callApi(invocation.apiUrl, () =>
      this.client.listArtifacts({
        view: invocation.view,
        ...(invocation.type === null ? {} : { type: invocation.type }),
        ...(projectId === undefined ? {} : { projectId }),
      }),
    );
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify(envelope)}\n`);
      return;
    }
    if (repoProjectName !== undefined) {
      process.stderr.write(
        `Project: ${repoProjectName} (from factrove.json); use --all to search across projects\n`,
      );
      process.stderr.write("Non-project artifacts were filtered out.\n");
    }
    for (const artifact of envelope.items) {
      process.stdout.write(listLine(artifact));
    }
  }
}

function listLine(artifact: ArtifactDto): string {
  const label = artifact.name ?? artifact.filename;
  const stored = artifact.storedFormat ?? (artifact.mimeType === "text/markdown" ? "markdown" : "html");
  return `${artifact.id}  ${artifact.type}  ${stored}  ${artifact.accessType}  ${label}\n`;
}
