"use client";

import { useState } from "react";
import type { ArtifactDto, ContextEnvelope, ProjectDto } from "@factrove/contracts";
import { ArtifactCard } from "@/components/artifact-card";
import type { LibraryProjectFilter } from "@/library/project-filter";
import { filterArtifactsByProject } from "@/library/project-filter";

type Moves = { source: ArtifactDto[]; byId: Record<string, ArtifactDto> };

/** The organization-shared artifact list, kept in step when a row's project link changes. */
export function OrganizationArtifacts({
  context,
  now,
  items,
  projects = [],
  filter = "all"
}: {
  context: ContextEnvelope;
  now: number;
  items: ArtifactDto[];
  projects?: ProjectDto[];
  filter?: LibraryProjectFilter;
}) {
  const [moves, setMoves] = useState<Moves>({ source: items, byId: {} });
  const current = moves.source === items ? moves : { source: items, byId: {} };
  const artifacts = filterArtifactsByProject(
    items.map((artifact) => current.byId[artifact.id] ?? artifact),
    filter
  );

  function changeProject(next: ArtifactDto) {
    setMoves((previous) => ({
      source: items,
      byId: { ...(previous.source === items ? previous.byId : {}), [next.id]: next }
    }));
  }

  return (
    <ul className="mt-10 grid list-none gap-3 p-0">
      {artifacts.map((artifact) => (
        <ArtifactCard
          key={artifact.id}
          artifact={artifact}
          now={now}
          canShare={artifact.creatorUserId === context.user.id}
          organization={context.organization}
          organizationList
          projects={projects}
          onProjectChanged={changeProject}
        />
      ))}
    </ul>
  );
}
