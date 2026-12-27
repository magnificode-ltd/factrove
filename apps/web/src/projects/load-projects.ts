import type { FactroveProjectsClient } from "@factrove/api-client";
import type { ProjectDto } from "@factrove/contracts";

/** Loads projects for library and viewer enrichment, keeping the page usable without them. */
export async function loadProjectsOrEmpty(
  client: Pick<FactroveProjectsClient, "listProjects">
): Promise<ProjectDto[]> {
  try {
    return (await client.listProjects()).items;
  } catch {
    return [];
  }
}
