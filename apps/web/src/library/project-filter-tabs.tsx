"use client";

import type { ProjectDto } from "@factrove/contracts";
import { cn } from "@/lib/utils";
import type { LibraryView } from "@/library/load-library";
import type { LibraryProjectFilter } from "@/library/project-filter";
import { libraryHref, useSharedSwitch } from "@/library/shared-switch";

const filterTabClass = (current: boolean) =>
  cn(
    "relative inline-flex min-h-8 h-auto max-w-full min-w-0 shrink items-center justify-center rounded-md px-3 text-sm font-medium whitespace-normal no-underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d",
    current
      ? "text-ink"
      : "text-muted-foreground hover:bg-[color-mix(in_srgb,white_72%,transparent)] hover:text-ink"
  );

function FilterLink({
  href,
  filter,
  current,
  label
}: {
  href: string;
  filter: LibraryProjectFilter;
  current: boolean;
  label: string;
}) {
  return (
    <a href={href} data-filter={filter} aria-current={current ? "page" : undefined} className={filterTabClass(current)}>
      {current ? <span aria-hidden="true" className="ft-tab-pill" /> : null}
      <span className="relative min-w-0 max-w-full break-words">{label}</span>
    </a>
  );
}

/** Filter the library by one project, keep everything visible, or show only unlinked artifacts. */
export function ProjectFilterTabs({
  view,
  filter,
  projects
}: {
  view: LibraryView;
  filter: LibraryProjectFilter;
  projects: readonly ProjectDto[];
}) {
  const { on } = useSharedSwitch();
  const projectFilter = filter === "all" || filter === "unlinked" ? null : filter;
  const hasProjectTab = projectFilter !== null && projects.some((project) => project.id === projectFilter);
  return (
    <nav className="mt-6 inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-lilac p-0.5" aria-label="Filter artifacts by project">
      <FilterLink href={libraryHref(view, on, "all")} filter="all" current={filter === "all"} label="All artifacts" />
      <FilterLink href={libraryHref(view, on, "unlinked")} filter="unlinked" current={filter === "unlinked"} label="Unlinked artifacts" />
      {projects.map((project) => (
        <FilterLink
          key={project.id}
          href={libraryHref(view, on, project.id)}
          filter={project.id}
          current={filter === project.id}
          label={project.name}
        />
      ))}
      {projectFilter !== null && !hasProjectTab ? (
        <FilterLink
          href={libraryHref(view, on, projectFilter)}
          filter={projectFilter}
          current
          label="Current project"
        />
      ) : null}
    </nav>
  );
}
