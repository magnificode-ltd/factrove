import type { FactroveProjectsClient } from "@factrove/api-client";
import { ARTIFACT_ID } from "./command-spec.js";
import { CliError } from "./cli-error.js";

/** Resolves a project UUID or exact project name (case-insensitive) to a project id. */
export async function resolveProjectRef(
  client: FactroveProjectsClient,
  reference: string,
): Promise<string> {
  if (ARTIFACT_ID.test(reference)) {
    return reference;
  }
  const wanted = reference.trim().normalize("NFC").toLowerCase();
  const envelope = await client.listProjects();
  const matches = envelope.items.filter((project) =>
    project.name.trim().normalize("NFC").toLowerCase() === wanted,
  );
  const match = matches[0];
  if (match === undefined) {
    throw new CliError("INVALID_INPUT", `No project named "${reference}". Use the project id instead.`);
  }
  const duplicate = matches[1];
  if (duplicate !== undefined) {
    throw new CliError("INVALID_INPUT", `More than one project is named "${reference}". Use the project id instead.`);
  }
  return match.id;
}
