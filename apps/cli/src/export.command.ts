import { randomBytes } from "node:crypto";
import { lstat, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Inject, Injectable } from "@nestjs/common";
import type { FactroveClient } from "@factrove/api-client";
import { callApi } from "./api-call.js";
import { CliConfigService } from "./cli-config.service.js";
import { CliError } from "./cli-error.js";
import { FACTROVE_CLIENT } from "./factrove-client.token.js";

const SAFE_PDF_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.pdf$/;

@Injectable()
export class ExportCommand {
  constructor(
    @Inject(CliConfigService) private readonly config: CliConfigService,
    @Inject(FACTROVE_CLIENT) private readonly client: FactroveClient,
  ) {}

  async execute(): Promise<void> {
    const invocation = this.config.load();
    if (invocation.kind !== "export") {
      throw new CliError("INVALID_INPUT", "Missing command. Run: factrove --help");
    }

    if (invocation.outputFile === "-" && invocation.json) {
      throw new CliError("INVALID_INPUT", "--json cannot be used with -o -.");
    }

    const exported = await callApi(invocation.apiUrl, () => this.client.exportArtifactPdf(invocation.id));
    const target = invocation.outputFile ?? defaultFilename(invocation.id, exported.filename);

    if (target === "-") {
      process.stdout.write(exported.pdf);
      return;
    }

    try {
      const targetInfo = await lstat(target);
      if (targetInfo.isDirectory()) {
        throw new CliError("INVALID_INPUT", `Output path is a directory: ${target}`);
      }
      if (!targetInfo.isFile() && !targetInfo.isSymbolicLink()) {
        throw new CliError("INVALID_INPUT", `Output path is not a regular file: ${target}`);
      }
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }

    await writeFileAtomically(target, exported.pdf);
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify({ id: invocation.id, file: target, bytes: exported.pdf.byteLength })}\n`);
      return;
    }
    process.stdout.write(`Saved ${target} (${exported.pdf.byteLength} bytes)\n`);
  }
}

export async function writeFileAtomically(
  destination: string,
  contents: Uint8Array,
  write: (handle: FileHandle, bytes: Uint8Array) => Promise<void> = (handle, bytes) => handle.writeFile(bytes),
): Promise<void> {
  const temporary = join(dirname(destination), `.${basename(destination)}.${randomBytes(8).toString("hex")}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await write(handle, contents);
    await handle.close();
    handle = undefined;
    await rename(temporary, destination);
  } catch (error) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    try {
      await unlink(temporary);
    } catch (cleanupError) {
      if (!isEnoent(cleanupError)) {
        throw cleanupError;
      }
    }
    throw error;
  }
}

function defaultFilename(id: string, filename: string | null): string {
  return filename !== null && SAFE_PDF_FILENAME.test(filename) ? filename : `${id}.pdf`;
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
