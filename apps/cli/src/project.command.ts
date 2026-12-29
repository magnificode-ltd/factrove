import { createInterface } from "node:readline/promises";
import { Inject, Injectable } from "@nestjs/common";
import type { FactroveProjectsClient } from "@factrove/api-client";
import type { ProjectDto } from "@factrove/contracts";
import { callApi } from "./api-call.js";
import { CliConfigService } from "./cli-config.service.js";
import { CliError } from "./cli-error.js";
import { FACTROVE_CLIENT } from "./factrove-client.token.js";
import { runProjectInit } from "./project-init.command.js";
import { resolveProjectRef } from "./project-ref.js";

@Injectable()
export class ProjectCommand {
  constructor(
    @Inject(CliConfigService) private readonly config: CliConfigService,
    @Inject(FACTROVE_CLIENT) private readonly client: FactroveProjectsClient,
  ) {}

  async execute(): Promise<void> {
    const invocation = this.config.load();
    if (invocation.kind !== "project") {
      throw new CliError("INVALID_INPUT", "Missing command. Run: factrove --help");
    }
    if (invocation.subcommand === "list") {
      const envelope = await callApi(invocation.apiUrl, () => this.client.listProjects());
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify(envelope)}\n`);
        return;
      }
      for (const project of envelope.items) {
        process.stdout.write(projectLine(project));
      }
      return;
    }
    if (invocation.subcommand === "init") {
      await runProjectInit(invocation, this.client);
      return;
    }
    if (invocation.subcommand === "create") {
      const envelope = await callApi(invocation.apiUrl, () =>
        this.client.createProject({
          name: invocation.name,
          repositoryProviderDomain: invocation.repositoryProviderDomain,
          repositoryId: invocation.repositoryId,
        }),
      );
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify(envelope)}\n`);
        return;
      }
      process.stdout.write(`${envelope.project.id}\n`);
      return;
    }
    if (invocation.subcommand === "link") {
      const projectId = await callApi(invocation.apiUrl, () =>
        resolveProjectRef(this.client, invocation.project),
      );
      const envelope = await callApi(invocation.apiUrl, () =>
        this.client.updateArtifactProject(invocation.artifactId, projectId),
      );
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify(envelope)}\n`);
        return;
      }
      process.stdout.write(`Linked ${invocation.artifactId} to ${projectId}.\n`);
      return;
    }
    if (invocation.subcommand === "unlink") {
      const envelope = await callApi(invocation.apiUrl, () =>
        this.client.updateArtifactProject(invocation.artifactId, null),
      );
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify(envelope)}\n`);
        return;
      }
      process.stdout.write(`Unlinked ${invocation.artifactId}.\n`);
      return;
    }
    const projectId = await callApi(invocation.apiUrl, () =>
      resolveProjectRef(this.client, invocation.reference),
    );
    if (invocation.subcommand === "rename") {
      const envelope = await callApi(invocation.apiUrl, () =>
        this.client.updateProject(projectId, { name: invocation.name }),
      );
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify(envelope)}\n`);
        return;
      }
      process.stdout.write(`Renamed ${projectId}.\n`);
      return;
    }
    if (invocation.subcommand === "set-repo") {
      const envelope = await callApi(invocation.apiUrl, () =>
        this.client.updateProject(projectId, {
          repositoryProviderDomain: invocation.repositoryProviderDomain,
          repositoryId: invocation.repositoryId,
        }),
      );
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify(envelope)}\n`);
        return;
      }
      process.stdout.write(
        invocation.clearRepository
          ? `Cleared the repository for ${projectId}.\n`
          : `Updated the repository for ${projectId}.\n`,
      );
      return;
    }
    if (invocation.subcommand === "delete") {
      if (!invocation.skipConfirm) {
        await confirmProjectDelete(invocation.reference, invocation.json);
      }
      await callApi(invocation.apiUrl, () => this.client.deleteProject(projectId));
      if (invocation.json) {
        process.stdout.write(`${JSON.stringify({ deleted: true, id: projectId })}\n`);
        return;
      }
      process.stdout.write(`Deleted ${projectId}.\n`);
      return;
    }
    const unhandled: never = invocation;
    throw new CliError("INVALID_INPUT", `Unhandled project subcommand (${String(unhandled)})`);
  }
}

function projectLine(project: ProjectDto): string {
  const repository = project.repositoryProviderDomain === null || project.repositoryId === null
    ? ""
    : `  ${project.repositoryProviderDomain}/${project.repositoryId}`;
  return `${project.id}  ${project.name}${repository}\n`;
}

async function confirmProjectDelete(reference: string, json: boolean): Promise<void> {
  if (json || !process.stdin.isTTY) {
    throw new CliError(
      "INVALID_INPUT",
      "Delete needs confirmation. Pass --yes when stdin is not a terminal or when --json is used.",
    );
  }
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const abort = new AbortController();
  const cancel = (): void => {
    abort.abort();
  };
  reader.on("close", cancel);
  process.on("SIGINT", cancel);
  try {
    const answer = await reader.question(
      `Delete project ${reference}? Its artifacts are kept but unlinked. [y/N] `,
      { signal: abort.signal },
    );
    const normalized = answer.trim().toLowerCase();
    if (normalized !== "y" && normalized !== "yes") {
      throw new CliError("INVALID_INPUT", "Delete cancelled.");
    }
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError("INVALID_INPUT", "Delete cancelled.");
  } finally {
    process.off("SIGINT", cancel);
    reader.close();
  }
}
