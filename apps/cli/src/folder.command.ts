import { createInterface } from "node:readline/promises";
import { Inject, Injectable } from "@nestjs/common";
import type { FactroveClient } from "@factrove/api-client";
import { callApi } from "./api-call.js";
import { CliConfigService } from "./cli-config.service.js";
import { CliError } from "./cli-error.js";
import { FACTROVE_CLIENT } from "./factrove-client.token.js";
import { formatFolderTree } from "./folder-tree.js";
import type {
  FolderCreateInvocation,
  FolderDeleteInvocation,
  FolderListInvocation,
  FolderMoveInvocation,
  FolderRenameInvocation,
} from "./parse-args.js";

@Injectable()
export class FolderCommand {
  constructor(
    @Inject(CliConfigService) private readonly config: CliConfigService,
    @Inject(FACTROVE_CLIENT) private readonly client: FactroveClient,
  ) {}

  async execute(): Promise<void> {
    const invocation = this.config.load();
    switch (invocation.kind) {
      case "folder-create":
        await this.create(invocation);
        return;
      case "folder-list":
        await this.list(invocation);
        return;
      case "folder-rename":
        await this.rename(invocation);
        return;
      case "folder-move":
        await this.move(invocation);
        return;
      case "folder-delete":
        await this.remove(invocation);
        return;
      default:
        throw new CliError("INVALID_INPUT", "Missing folder command. Run: factrove folder --help");
    }
  }

  private async create(invocation: FolderCreateInvocation): Promise<void> {
    const envelope = await callApi(invocation.apiUrl, () =>
      this.client.createFolder({
        name: invocation.name,
        accessType: invocation.access,
        ...(invocation.parentId === null ? {} : { parentId: invocation.parentId }),
      }),
    );
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify(envelope)}\n`);
      return;
    }
    process.stdout.write(`${envelope.folder.id}\n`);
  }

  private async list(invocation: FolderListInvocation): Promise<void> {
    const envelope = await callApi(invocation.apiUrl, () => this.client.listFolders({ view: invocation.view }));
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify(envelope)}\n`);
      return;
    }
    process.stdout.write(formatFolderTree(envelope.items));
  }

  private async rename(invocation: FolderRenameInvocation): Promise<void> {
    const envelope = await callApi(invocation.apiUrl, () => this.client.renameFolder(invocation.id, invocation.name));
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify(envelope)}\n`);
      return;
    }
    process.stdout.write(`Renamed ${invocation.id}.\n`);
  }

  private async move(invocation: FolderMoveInvocation): Promise<void> {
    const envelope = await callApi(invocation.apiUrl, () => this.client.moveFolder(invocation.id, invocation.parentId));
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify(envelope)}\n`);
      return;
    }
    process.stdout.write(`Moved ${invocation.id}.\n`);
  }

  private async remove(invocation: FolderDeleteInvocation): Promise<void> {
    if (!invocation.skipConfirm) {
      await confirmFolderDelete(invocation.id);
    }
    await callApi(invocation.apiUrl, () => this.client.deleteFolder(invocation.id));
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify({ deleted: true, id: invocation.id })}\n`);
      return;
    }
    process.stdout.write(`Deleted ${invocation.id}.\n`);
  }
}

async function confirmFolderDelete(id: string): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new CliError("INVALID_INPUT", "Delete needs confirmation. Pass --yes when stdin is not a terminal.");
  }
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const abort = new AbortController();
  const cancel = (): void => {
    abort.abort();
  };
  reader.on("close", cancel);
  process.on("SIGINT", cancel);
  try {
    const answer = await reader.question(`Delete folder ${id}? [y/N] `, { signal: abort.signal });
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
