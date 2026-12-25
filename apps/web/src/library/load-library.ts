import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import type { ArtifactDto, ArtifactView, ContextEnvelope } from "@factrove/contracts";
import { unavailableMessage } from "@/api/errors";
import { isAccessSuspended, suspendedRedirectPath } from "@/organization/access";

export type LibraryView = ArtifactView;

export type LibraryModel =
  | { status: "ready"; view: LibraryView; context: ContextEnvelope; items: ArtifactDto[]; pending?: ArtifactDto[] }
  | { status: "empty"; view: LibraryView; context: ContextEnvelope; pending?: ArtifactDto[] }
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

export async function loadLibrary(client: FactroveClient, view: LibraryView): Promise<LibraryModel> {
  try {
    const [context, list, pending] = await Promise.all([
      client.getContext(),
      client.listArtifacts({ view }),
      loadPendingDeletions(client),
    ]);
    if (view === "org" && context.organization === null) {
      return { status: "no-organization", view, context };
    }
    if (list.items.length === 0) return { status: "empty", view, context, pending };
    return { status: "ready", view, context, items: list.items, pending };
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
