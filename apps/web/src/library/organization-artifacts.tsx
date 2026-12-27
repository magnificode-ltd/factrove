"use client";

import { useEffect, useState } from "react";
import type { ArtifactDto, ContextEnvelope, ProjectDto } from "@factrove/contracts";
import { ArtifactCard } from "@/components/artifact-card";
import { Card, CardContent } from "@/components/ui/card";
import type { LibraryProjectFilter } from "@/library/project-filter";
import { filterArtifactsByProject } from "@/library/project-filter";

type Moves = { source: ArtifactDto[]; byId: Record<string, ArtifactDto>; lastId: string | null };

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
  const [moves, setMoves] = useState<Moves>({ source: items, byId: {}, lastId: null });
  const current = moves.source === items ? moves : { source: items, byId: {}, lastId: null };
  const artifacts = filterArtifactsByProject(
    items.map((artifact) => current.byId[artifact.id] ?? artifact),
    filter
  );

  function changeProject(next: ArtifactDto) {
    setMoves((previous) => ({
      source: items,
      byId: { ...(previous.source === items ? previous.byId : {}), [next.id]: next },
      lastId: next.id
    }));
  }

  useEffect(() => {
    const id = moves.lastId;
    if (!id) {
      return;
    }
    const timer = window.setTimeout(() => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && focused.isConnected) {
        return;
      }
      const target = document.getElementById(`artifact-access-${id}`)
        ?? document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [aria-current="page"]')
        ?? document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [data-filter="all"]');
      target?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [moves]);

  if (artifacts.length === 0) {
    const project = filter !== "all" && filter !== "unlinked"
      ? projects.find((item) => item.id === filter)
      : undefined;
    const message = filter === "all"
      ? "No organization artifacts."
      : filter === "unlinked"
        ? "No unlinked artifacts."
        : project
          ? `No artifacts linked to ${project.name}.`
          : "No artifacts linked to this project.";
    return (
      <Card role="status" className="mt-10 max-w-xl bg-white">
        <CardContent>
          <p className="text-lg leading-relaxed">{message}</p>
        </CardContent>
      </Card>
    );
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
