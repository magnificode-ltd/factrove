import type { FolderDto } from "@factrove/contracts";
import { folderBreadcrumbs, type FolderSelection } from "@/library/folders";
import type { LibraryView } from "@/library/load-library";

export function FolderBreadcrumbs({
  folders,
  view,
  selection
}: {
  folders: FolderDto[];
  view: LibraryView;
  selection: FolderSelection;
}) {
  if (selection === "all") return null;
  const crumbs = folderBreadcrumbs(folders, view, selection);
  return (
    <nav aria-label="Current folder" data-testid="folder-breadcrumbs" className="mb-4">
      <ol className="m-0 flex list-none flex-wrap items-center gap-1 p-0 text-sm">
        {crumbs.map((crumb, index) => (
          <li key={`${crumb.href}-${index}`} className="flex min-w-0 items-center gap-1">
            {index > 0 ? (
              <span aria-hidden="true" className="text-muted-foreground">
                /
              </span>
            ) : null}
            {crumb.current ? (
              <span aria-current="page" className="truncate font-semibold text-ink" title={crumb.name}>
                {crumb.name}
              </span>
            ) : (
              <a
                href={crumb.href}
                className="truncate text-peri-d no-underline hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d"
                title={crumb.name}
              >
                {crumb.name}
              </a>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
