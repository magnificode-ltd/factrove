"use client";

import { useId, useState } from "react";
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

const optionClass =
  "min-w-0 max-w-full h-auto whitespace-normal break-words wrap-anywhere *:[span]:last:min-w-0 *:[span]:last:max-w-full *:[span]:last:h-auto *:[span]:last:whitespace-normal *:[span]:last:break-words *:[span]:last:wrap-anywhere data-[highlighted]:outline-2 data-[highlighted]:outline-solid data-[highlighted]:outline-offset-2 data-[highlighted]:outline-peri-d";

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
  const [selectOpen, setSelectOpen] = useState(false);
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
        open={selectOpen}
        onOpenChange={setSelectOpen}
        onValueChange={(nextFilter) => {
          if (!selectOpen) return;
          window.location.assign(libraryHref(view, on, nextFilter));
        }}
      >
        <SelectTrigger
          id={triggerId}
          aria-labelledby={labelId}
          data-testid="library-project-filter"
          className="w-full min-w-0 max-w-full truncate *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:max-w-full *:data-[slot=select-value]:truncate"
        >
          <SelectValue className="min-w-0 max-w-full truncate" placeholder="All projects">
            {selectedLabel}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          position="popper"
          sideOffset={4}
          className="min-w-[var(--radix-select-trigger-width)] max-w-[min(28rem,calc(100vw-2rem))] max-h-[min(var(--radix-select-content-available-height),calc(100dvh-2rem))]! overflow-y-auto"
        >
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
