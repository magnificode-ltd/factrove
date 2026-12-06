import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import type { ArtifactDto, ArtifactView, ContextEnvelope, FolderDto } from "@factrove/contracts";
import { unavailableMessage } from "@/api/errors";
import { foldersForLibrary, type FolderSelection } from "@/library/folders";

export type { FolderSelection } from "@/library/folders";
export { libraryFolderFromParam, libraryHref } from "@/library/folders";

export type LibraryView = ArtifactView;

export type LibraryModel =
  | {
      status: "ready";
      view: LibraryView;
      context: ContextEnvelope;
      items: ArtifactDto[];
      folders?: FolderDto[];
      folder?: FolderSelection;
    }
  | { status: "empty"; view: LibraryView; context: ContextEnvelope; folders?: FolderDto[]; folder?: FolderSelection }
  | { status: "no-organization"; view: "org"; context: ContextEnvelope }
  | { status: "setup-required"; view: LibraryView }
  | { status: "signed-out"; view: LibraryView }
  | { status: "unavailable"; view: LibraryView; message: string };

export function libraryViewFromParam(value: string | string[] | undefined): LibraryView {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === "org" ? "org" : "mine";
}

export async function loadLibrary(
  client: FactroveClient,
  view: LibraryView,
  folder: FolderSelection = "all"
): Promise<LibraryModel> {
  try {
    const [context, list, folderList] = await Promise.all([
      client.getContext(),
      client.listArtifacts(folder === "all" ? { view } : { view, folder }),
      client.listFolders({ view: view === "org" ? "org" : "mine" })
    ]);
    if (view === "org" && context.organization === null) {
      return { status: "no-organization", view, context };
    }
    const folders = foldersForLibrary(folderList.items, view, context.organization?.id ?? null);
    if (list.items.length === 0 && folder === "all") return { status: "empty", view, context, folders, folder };
    return { status: "ready", view, context, items: list.items, folders, folder };
  } catch (error) {
    if (error instanceof FactroveApiError && error.status === 401) {
      return { status: "signed-out", view };
    }
    if (isOrganizationSetupRequired(error)) {
      return { status: "setup-required", view };
    }
    return { status: "unavailable", view, message: unavailableMessage(error) };
  }
}

export function isOrganizationSetupRequired(error: unknown): boolean {
  return error instanceof FactroveApiError && error.status === 403 && error.code === "ORGANIZATION_SETUP_REQUIRED";
}
