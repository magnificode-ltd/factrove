"use client";

import { useEffect, useState } from "react";
import type { ArtifactDto, ContextEnvelope } from "@factrove/contracts";
import { ArtifactCard } from "@/components/artifact-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const TOGGLE_ID = "org-shared-toggle";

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
  showShared
}: {
  context: ContextEnvelope;
  now: number;
  items: ArtifactDto[];
  showShared: boolean;
}) {
  const [moves, setMoves] = useState<Moves>({ source: items, byId: {}, lastId: null });
  // Moves made on an earlier list from the server are out of date.
  const current = moves.source === items ? moves : { source: items, byId: {}, lastId: null };
  const artifacts = items.map((artifact) => current.byId[artifact.id] ?? artifact);
  const privateItems = artifacts.filter((artifact) => artifact.accessType === "private");
  const sharedItems = artifacts.filter((artifact) => artifact.accessType === "org_shared");
  const bothLists = showShared && sharedItems.length > 0;

  function move(next: ArtifactDto) {
    setMoves((previous) => ({
      source: items,
      byId: { ...(previous.source === items ? previous.byId : {}), [next.id]: next },
      lastId: next.id
    }));
  }

  // The row that had focus is gone. Follow it, or go to the toggle when it is now hidden.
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
      (document.getElementById(`artifact-access-${id}`) ?? document.getElementById(TOGGLE_ID))?.focus();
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
        />
      ))}
    </ul>
  );

  return (
    <>
      {sharedItems.length > 0 ? (
        <div className="mt-10">
          <Button asChild variant="outline" className="h-auto min-h-10 max-w-full bg-white px-3 py-2 whitespace-normal">
            <a id={TOGGLE_ID} className="scroll-mt-28" href={showShared ? "/" : "/?shared=1#org-shared"}>
              {`${showShared ? "Hide" : "Show"} artifacts I shared with the organization (${sharedItems.length})`}
            </a>
          </Button>
        </div>
      ) : null}
      {bothLists ? (
        <h2 id="private-artifacts-heading" className={cn("mt-8", listHeadingClass)}>
          Private
        </h2>
      ) : null}
      {privateItems.length > 0 ? (
        list(privateItems, bothLists ? "mt-4" : "mt-6", bothLists ? "private-artifacts-heading" : undefined)
      ) : (
        <Card role="status" className={cn("max-w-xl bg-white", bothLists ? "mt-4" : "mt-6")}>
          <CardContent>
            <p className="text-lg leading-relaxed">You have no private artifacts.</p>
          </CardContent>
        </Card>
      )}
      {bothLists ? (
        <section id="org-shared" className="mt-10 scroll-mt-28" aria-labelledby="org-shared-heading">
          <h2 id="org-shared-heading" className={listHeadingClass}>
            Shared with the organization
          </h2>
          {list(sharedItems, "mt-4", "org-shared-heading")}
        </section>
      ) : null}
    </>
  );
}
