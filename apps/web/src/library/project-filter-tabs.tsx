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

const wrapClass =
  "min-w-0 max-w-full h-auto whitespace-normal break-words wrap-anywhere";
// Only keyboard use gets an outline. Radix focuses rows on hover too, so :focus-visible cannot tell them apart.
// It sits inside the row because the popover clips anything drawn outside it.
const optionClass = `${wrapClass} *:[span]:last:min-w-0 *:[span]:last:max-w-full *:[span]:last:h-auto *:[span]:last:whitespace-normal *:[span]:last:break-words *:[span]:last:wrap-anywhere in-data-keyboard:focus:outline-2 in-data-keyboard:focus:outline-solid in-data-keyboard:focus:-outline-offset-2 in-data-keyboard:focus:outline-peri-d`;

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
  const [usingKeyboard, setUsingKeyboard] = useState(false);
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
          onKeyDown={() => setUsingKeyboard(true)}
          onPointerDown={() => setUsingKeyboard(false)}
          className="w-full min-w-0 max-w-full truncate *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:max-w-full *:data-[slot=select-value]:truncate"
        >
          <SelectValue className="min-w-0 max-w-full truncate" placeholder="All projects">
            {selectedLabel}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          position="popper"
          sideOffset={4}
          data-keyboard={usingKeyboard ? "" : undefined}
          onKeyDown={() => setUsingKeyboard(true)}
          onPointerMove={() => setUsingKeyboard(false)}
          className="min-w-[var(--radix-select-trigger-width)] max-w-[min(28rem,calc(100vw-2rem))] max-h-[min(var(--radix-select-content-available-height),calc(100dvh-2rem))]! overflow-y-auto"
        >
          {/* Radix points every group at a label id; this group has no visible label. */}
          <SelectGroup aria-labelledby={undefined} aria-label="Library scope">
            <SelectItem value="all" className={optionClass}>All projects</SelectItem>
            <SelectItem value="unlinked" className={optionClass}>Unlinked</SelectItem>
          </SelectGroup>
          <SelectSeparator className="mx-0" />
          <SelectGroup className="min-w-0 max-w-full">
            <SelectLabel className={wrapClass}>Projects</SelectLabel>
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
