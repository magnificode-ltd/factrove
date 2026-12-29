"use client";

import { useId } from "react";
import type { ProjectDto } from "@factrove/contracts";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import type { LibraryView } from "@/library/load-library";
import type { LibraryProjectFilter } from "@/library/project-filter";
import { libraryHref, useSharedSwitch } from "@/library/shared-switch";

const optionClass = "min-w-0 max-w-full break-words";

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
  const labelId = useId();
  const triggerId = useId();
  const projectFilter = filter === "all" || filter === "unlinked" ? null : filter;
  const selectedProject = projectFilter === null
    ? null
    : projects.find((project) => project.id === projectFilter) ?? null;
  const selectedLabel = filter === "all"
    ? "All projects"
    : filter === "unlinked"
      ? "Unlinked"
      : selectedProject?.name ?? "Current project";
  const hasProjectOption = projectFilter !== null && selectedProject !== null;
  return (
    <div className="mt-6 flex w-full min-w-0 max-w-full flex-col gap-1">
      <Label id={labelId} htmlFor={triggerId} className="block w-full min-w-0 max-w-full">
        Project
      </Label>
      <Select
        value={filter}
        onValueChange={(nextFilter) => window.location.assign(libraryHref(view, on, nextFilter))}
      >
        <SelectTrigger
          id={triggerId}
          aria-labelledby={labelId}
          data-testid="library-project-filter"
          className="w-full min-w-0 max-w-full whitespace-normal"
        >
          <SelectValue className="min-w-0 max-w-full" placeholder="All projects">
            {selectedLabel}
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="max-w-full min-w-0">
          <SelectItem value="all" className={optionClass}>All projects</SelectItem>
          <SelectItem value="unlinked" className={optionClass}>Unlinked</SelectItem>
          <SelectSeparator />
          <SelectGroup className="min-w-0 max-w-full">
            <SelectLabel className={optionClass}>Projects</SelectLabel>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id} className={optionClass}>
                {project.name}
              </SelectItem>
            ))}
            {projectFilter !== null && !hasProjectOption ? (
              <SelectItem value={projectFilter} className={optionClass}>Current project</SelectItem>
            ) : null}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}
