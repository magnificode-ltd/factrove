import { FactroveApiError, type FactroveClient, type FactroveProjectsClient } from "@factrove/api-client";
import type { ArtifactDto, ArtifactView, ContextEnvelope, ProjectDto } from "@factrove/contracts";
import { unavailableMessage } from "@/api/errors";
import { filterArtifactsByProject, type LibraryProjectFilter } from "@/library/project-filter";
import { isAccessSuspended, suspendedRedirectPath } from "@/organization/access";
import { loadProjectsOrEmpty } from "@/projects/load-projects";

export type LibraryView = ArtifactView;

export type LibraryModel =
  | {
      status: "ready";
      view: LibraryView;
      context: ContextEnvelope;
      items: ArtifactDto[];
      pending?: ArtifactDto[];
      projects?: ProjectDto[];
      filter?: LibraryProjectFilter;
      filterUnavailable?: LibraryProjectFilter;
    }
  | {
      status: "empty";
      view: LibraryView;
      context: ContextEnvelope;
      pending?: ArtifactDto[];
      projects?: ProjectDto[];
      filter?: LibraryProjectFilter;
      filterUnavailable?: LibraryProjectFilter;
    }
  | { status: "no-organization"; view: "org"; context: ContextEnvelope }
  | { status: "setup-required"; view: LibraryView }
  | { status: "suspended"; view: LibraryView; redirectTo: string | null }
  | { status: "signed-out"; view: LibraryView }
  | { status: "unavailable"; view: LibraryView; message: string };

export function libraryViewFromParam(value: string | string[] | undefined): LibraryView {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === "org" ? "org" : "mine";
}

/** Whether My artifacts also lists what the caller shared with the organization. Only `?shared=1` turns it on. */
export function showSharedFromParam(value: string | string[] | undefined): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === "1";
}

export async function loadLibrary(
  client: FactroveProjectsClient,
  view: LibraryView,
  filter: LibraryProjectFilter = "all"
): Promise<LibraryModel> {
  try {
    const query = filter !== "all" && filter !== "unlinked" ? { view, projectId: filter } : { view };
    const [context, list, pending, projects] = await Promise.all([
      client.getContext(),
      client.listArtifacts(query),
      loadPendingDeletions(client),
      loadProjectsOrEmpty(client),
    ]);
    if (view === "org" && context.organization === null) {
      return { status: "no-organization", view, context };
    }
    const items = filterArtifactsByProject(list.items, filter);
    if (items.length === 0) return { status: "empty", view, context, pending, projects, filter };
    return { status: "ready", view, context, items, pending, projects, filter };
  } catch (error) {
    if (error instanceof FactroveApiError && error.status === 401) {
      return { status: "signed-out", view };
    }
    if (isOrganizationSetupRequired(error)) {
      return { status: "setup-required", view };
    }
    if (isAccessSuspended(error)) {
      return { status: "suspended", view, redirectTo: await suspendedRedirectPath(client, "/") };
    }
    if (
      filter !== "all"
      && filter !== "unlinked"
      && error instanceof FactroveApiError
      && error.status === 404
      && error.code === "PROJECT_NOT_FOUND"
    ) {
      const fallback = await loadLibrary(client, view, "all");
      if (fallback.status === "ready" || fallback.status === "empty") {
        return { ...fallback, filterUnavailable: filter };
      }
      return fallback;
    }
    return { status: "unavailable", view, message: unavailableMessage(error) };
  }
}

async function loadPendingDeletions(client: FactroveClient): Promise<ArtifactDto[]> {
  try {
    const list = await client.listArtifacts({ state: "deletion_pending" });
    return list.items;
  } catch (error) {
    if (error instanceof FactroveApiError && (error.status === 401 || error.status === 403)) {
      return [];
    }
    return [];
  }
}

export function isOrganizationSetupRequired(error: unknown): boolean {
  return error instanceof FactroveApiError && error.status === 403 && error.code === "ORGANIZATION_SETUP_REQUIRED";
}
