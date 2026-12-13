"use client";

import { useState } from "react";
import type { ArtifactDto } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { Button } from "@/components/ui/button";
import { artifactLabel } from "@/format";

export function PendingDeletions({ items }: { items: ArtifactDto[] }) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  if (items.length === 0) {
    return null;
  }

  async function retry(id: string) {
    if (busyId) {
      return;
    }
    setBusyId(id);
    setFailedId(null);
    try {
      await createWebClient().deleteArtifact(id);
      window.location.reload();
    } catch {
      setFailedId(id);
      setBusyId(null);
    }
  }

  return (
    <section className="mt-10" aria-labelledby="pending-deletions-heading">
      <h2 id="pending-deletions-heading" className="text-lg font-semibold tracking-tight text-ink">
        Deletion pending
      </h2>
      <ul className="mt-4 grid list-none gap-3 p-0">
        {items.map((artifact) => {
          const label = artifactLabel(artifact);
          const busy = busyId === artifact.id;
          return (
            <li key={artifact.id} className="ft-card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-base font-medium text-ink">{label}</p>
                <p className="text-sm text-muted-foreground">Deletion pending</p>
                {failedId === artifact.id ? (
                  <p className="text-sm text-destructive" role="alert">
                    Couldn't finish this deletion. Try again.
                  </p>
                ) : null}
              </div>
              <Button
                type="button"
                variant="outline"
                className="bg-white"
                disabled={busy}
                onClick={() => void retry(artifact.id)}
              >
                {busy ? "Retrying" : "Retry"}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
