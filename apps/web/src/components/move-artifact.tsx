"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import type { FactroveClient } from "@factrove/api-client";
import type { AccessType, FolderDto } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { Button } from "@/components/ui/button";
import { folderMutationMessage, isUnauthenticated, moveTargets, type MoveTarget } from "@/library/folders";

export function MoveArtifactDialog({
  open,
  artifactId,
  accessType,
  folderId,
  organizationId,
  returnTo,
  client,
  navigate,
  onClose
}: {
  open: boolean;
  artifactId: string;
  accessType: AccessType;
  folderId: string | null;
  organizationId: string | null;
  returnTo: string;
  client?: FactroveClient;
  navigate?: (href: string) => void;
  onClose: () => void;
}) {
  const [targets, setTargets] = useState<MoveTarget[] | null>(null);
  const [chosen, setChosen] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setChosen("");
    setTargets(null);
    const api = client ?? createWebClient();
    const request: Promise<[{ items: FolderDto[] }, { items: FolderDto[] }]> = accessType === "org_shared"
      ? Promise.all([api.listFolders({ view: "mine" }), api.listFolders({ view: "org" })])
      : api.listFolders({ view: "mine" }).then((mine) => [mine, { items: [] }]);
    request
      .then(([mine, org]) => {
        if (cancelled) return;
        setTargets(
          moveTargets({
            accessType,
            currentFolderId: folderId,
            organizationId,
            privateFolders: mine.items,
            orgFolders: org.items
          })
        );
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setLoading(false);
        if (isUnauthenticated(caught)) {
          const href = authPageHref("login", returnTo);
          if (navigate) navigate(href);
          else window.location.assign(href);
          return;
        }
        setError(folderMutationMessage(caught, "Folders could not be loaded."));
      });
    return () => {
      cancelled = true;
    };
  }, [open, accessType, artifactId, folderId, organizationId, returnTo, client, navigate]);

  useEffect(() => {
    if (!open) return;
    const background: HTMLElement[] = [];
    for (const child of document.body.children) {
      if (child instanceof HTMLElement && child.dataset.moveOverlay !== "true" && !child.inert) {
        child.inert = true;
        background.push(child);
      }
    }
    cancelRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || pendingRef.current) return;
      event.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      for (const element of background) element.inert = false;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pendingRef.current || chosen === "") return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const api = client ?? createWebClient();
    try {
      await api.moveArtifact(artifactId, chosen === "root" ? null : chosen);
      toast.success("Moved");
      pendingRef.current = false;
      setPending(false);
      onClose();
      if (navigate) navigate(returnTo);
      else window.location.assign(returnTo);
    } catch (caught) {
      pendingRef.current = false;
      setPending(false);
      if (isUnauthenticated(caught)) {
        const href = authPageHref("login", returnTo);
        if (navigate) navigate(href);
        else window.location.assign(href);
        return;
      }
      setError(folderMutationMessage(caught, "The artifact could not be moved."));
    }
  }

  if (!open || typeof document === "undefined") return null;

  const organization = targets?.filter((target) => target.group === "organization") ?? [];
  const personal = targets?.filter((target) => target.group === "private") ?? [];
  const root = targets?.filter((target) => target.group === "root") ?? [];

  return createPortal(
    <div
      data-move-overlay="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[color-mix(in_srgb,var(--ink)_32%,transparent)] p-4"
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid="move-dialog"
        className="flex max-h-[min(32rem,calc(100dvh-2rem))] w-full max-w-md flex-col overflow-hidden rounded-[14px] border border-border bg-white p-5 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)]"
        onSubmit={(event) => void submit(event)}
      >
        <h2 id={titleId} className="text-lg font-extrabold tracking-tight text-ink">
          Move to folder
        </h2>
        <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Choose where this artifact should sit.
        </p>
        <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
          {loading ? <p className="text-sm text-muted-foreground">Loading folders…</p> : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {targets && targets.length === 0 ? (
            <p className="text-sm text-muted-foreground">Create a folder first.</p>
          ) : null}
          {targets && targets.length > 0 ? (
            <fieldset className="grid gap-1">
              <legend className="sr-only">Destination</legend>
              <TargetRadios targets={root} chosen={chosen} pending={pending} onChoose={setChosen} />
              {organization.length > 0 ? (
                <TargetGroup label="Organization" targets={organization} chosen={chosen} pending={pending} onChoose={setChosen} />
              ) : null}
              {personal.length > 0 ? (
                <TargetGroup
                  label={accessType === "org_shared" ? "Private" : "Folders"}
                  targets={personal}
                  chosen={chosen}
                  pending={pending}
                  onChoose={setChosen}
                />
              ) : null}
            </fieldset>
          ) : null}
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} type="button" variant="outline" className="h-10 bg-white" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="h-10" aria-busy={pending} disabled={pending || chosen === "" || loading}>
            {pending ? "Moving…" : "Move"}
          </Button>
        </div>
      </form>
    </div>,
    document.body
  );
}

function TargetGroup({
  label,
  targets,
  chosen,
  pending,
  onChoose
}: {
  label: string;
  targets: MoveTarget[];
  chosen: string;
  pending: boolean;
  onChoose: (value: string) => void;
}) {
  return (
    <div className="mt-3 grid gap-1">
      <div className="px-1 text-sm font-semibold text-ink">{label}</div>
      <TargetRadios targets={targets} chosen={chosen} pending={pending} onChoose={onChoose} />
    </div>
  );
}

function TargetRadios({
  targets,
  chosen,
  pending,
  onChoose
}: {
  targets: MoveTarget[];
  chosen: string;
  pending: boolean;
  onChoose: (value: string) => void;
}) {
  return (
    <>
      {targets.map((target) => {
        const value = target.id ?? "root";
        return (
          <label
            key={value}
            className="flex min-w-0 items-center gap-2 rounded-md py-1 pr-2 text-sm text-ink"
            style={{ paddingLeft: `${8 + target.depth * 16}px` }}
          >
            <input
              type="radio"
              name="move-folder"
              value={value}
              checked={chosen === value}
              disabled={pending}
              data-testid="move-target"
              data-folder={value}
              className="size-4 shrink-0 accent-peri-d"
              onChange={() => onChoose(value)}
            />
            <span className="truncate">{target.name}</span>
          </label>
        );
      })}
    </>
  );
}
