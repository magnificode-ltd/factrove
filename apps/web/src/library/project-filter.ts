import { projectDtoSchema, type ArtifactDto } from "@factrove/contracts";

/** `all` shows every artifact. `unlinked` is filtered in the web app. Other values are project ids. */
export type LibraryProjectFilter = "all" | "unlinked" | string;

export function libraryProjectFilterFromParam(value: string | string[] | undefined): LibraryProjectFilter {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === "unlinked") {
    return "unlinked";
  }
  if (raw !== undefined && raw !== "" && raw !== "all" && projectDtoSchema.shape.id.safeParse(raw).success) {
    return raw.toLowerCase();
  }
  return "all";
}

export function filterArtifactsByProject(items: readonly ArtifactDto[], filter: LibraryProjectFilter): ArtifactDto[] {
  if (filter === "all") {
    return [...items];
  }
  if (filter === "unlinked") {
    return items.filter((artifact) => !artifact.projectId);
  }
  return items.filter((artifact) => artifact.projectId === filter);
}
