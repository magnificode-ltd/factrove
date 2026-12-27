"use client";

import { useEffect, useState } from "react";
import type { ArtifactDto, ContextEnvelope, ProjectDto } from "@factrove/contracts";
import { ArtifactCard } from "@/components/artifact-card";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { filterArtifactsByProject, type LibraryProjectFilter } from "@/library/project-filter";
import { useSharedSwitch } from "@/library/shared-switch";

const SWITCH_ID = "org-shared-switch";

const listHeadingClass = "text-lg font-semibold tracking-tight text-ink";

type Moves = { source: ArtifactDto[]; byId: Record<string, ArtifactDto>; lastId: string | null };

/**
 * Private artifacts, and on request a second list of the ones the caller shared with the organization.
 * A row whose access changes on this page moves to the other list without a reload, so its toast stays.
 */
export function MyArtifacts({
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
  const { on, setOn } = useSharedSwitch();
  const [moves, setMoves] = useState<Moves>({ source: items, byId: {}, lastId: null });
  // Moves made on an earlier list from the server are out of date.
  const current = moves.source === items ? moves : { source: items, byId: {}, lastId: null };
  const artifacts = filterArtifactsByProject(
    items.map((artifact) => current.byId[artifact.id] ?? artifact),
    filter
  );
  const privateItems = artifacts.filter((artifact) => artifact.accessType === "private");
  const sharedItems = artifacts.filter((artifact) => artifact.accessType === "org_shared");
  const hasShared = sharedItems.length > 0;
  const bothLists = on && hasShared;
  const listSpacing = bothLists ? "mt-4" : hasShared ? "mt-6" : "mt-10";

  function move(next: ArtifactDto) {
    setMoves((previous) => ({
      source: items,
      byId: { ...(previous.source === items ? previous.byId : {}), [next.id]: next },
      lastId: next.id
    }));
  }

  function changeProject(next: ArtifactDto) {
    setMoves((previous) => ({
      source: items,
      byId: { ...(previous.source === items ? previous.byId : {}), [next.id]: next },
      lastId: next.id
    }));
  }

  // The row that had focus is gone. Follow it, or go to the switch when it is now hidden.
  useEffect(() => {
    const id = moves.lastId;
    if (!id) {
      return;
    }
    // After the closing panel has tried to return focus to its old button.
    const timer = window.setTimeout(() => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && focused.isConnected) {
        return;
      }
      const target = document.getElementById(`artifact-access-${id}`)
        ?? document.getElementById(SWITCH_ID)
        ?? document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [aria-current="page"]')
        ?? document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [data-filter="all"]');
      // The reader stays where they are. Without this the page jumps to the focused element.
      target?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [moves]);

  // Each part keeps its position when another appears, so the rows that stay are not remounted.
  const list = (rows: ArtifactDto[], className: string, labelledBy?: string) => (
    <ul className={cn("grid list-none gap-3 p-0", className)} aria-labelledby={labelledBy}>
      {rows.map((artifact) => (
        <ArtifactCard
          key={artifact.id}
          artifact={artifact}
          now={now}
          canShare={artifact.creatorUserId === context.user.id}
          organization={context.organization}
          onMove={move}
          projects={projects}
          onProjectChanged={changeProject}
        />
      ))}
    </ul>
  );

  return (
    <>
      {hasShared ? (
        <div className="mt-10 flex items-start gap-3">
          <Switch id={SWITCH_ID} checked={on} onCheckedChange={setOn} />
          <Label htmlFor={SWITCH_ID} className="block cursor-pointer leading-5 text-ink">
            Show artifacts I shared with the organization
            <Badge variant="secondary" className="ml-2 align-top text-muted-foreground tabular-nums">
              {sharedItems.length}
            </Badge>
          </Label>
        </div>
      ) : null}
      {bothLists ? (
        <h2 id="private-artifacts-heading" className={cn("mt-8", listHeadingClass)}>
          Private
        </h2>
      ) : null}
      {privateItems.length > 0 ? (
        list(privateItems, listSpacing, bothLists ? "private-artifacts-heading" : undefined)
      ) : (
        <Card role="status" className={cn("max-w-xl bg-white", listSpacing)}>
          <CardContent>
            <p className="text-lg leading-relaxed">You have no private artifacts.</p>
          </CardContent>
        </Card>
      )}
      {bothLists ? (
        <section id="org-shared" className="mt-10" aria-labelledby="org-shared-heading">
          <h2 id="org-shared-heading" className={listHeadingClass}>
            Shared with the organization
          </h2>
          {list(sharedItems, "mt-4", "org-shared-heading")}
        </section>
      ) : null}
    </>
  );
}
