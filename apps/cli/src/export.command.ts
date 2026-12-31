import { Inject, Injectable } from "@nestjs/common";
import { stat, writeFile } from "node:fs/promises";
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
      const targetInfo = await stat(target);
      if (targetInfo.isDirectory()) {
        throw new CliError("INVALID_INPUT", `Output path is a directory: ${target}`);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }

    await writeFile(target, exported.pdf);
    if (invocation.json) {
      process.stdout.write(`${JSON.stringify({ id: invocation.id, file: target, bytes: exported.pdf.byteLength })}\n`);
      return;
    }
    process.stdout.write(`Saved ${target} (${exported.pdf.byteLength} bytes)\n`);
  }
}

function defaultFilename(id: string, filename: string | null): string {
  return filename !== null && SAFE_PDF_FILENAME.test(filename) ? filename : `${id}.pdf`;
}
