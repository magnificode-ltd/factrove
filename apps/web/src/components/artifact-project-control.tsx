"use client";

import { useEffect, useId, useImperativeHandle, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { FactroveApiError, type FactroveProjectsClient } from "@factrove/api-client";
import type { ArtifactDto, ProjectDto } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { focusEnabled } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { projectNameFor, projectOptionLabel } from "@/projects/format";

export type ArtifactProjectHandle = {
  open: (returnFocus?: HTMLButtonElement | null) => void;
};

const projectLinkClass =
  "font-semibold text-peri-d underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d";

/** The dialog behind "Link to project" / "Change project" on an artifact. */
export function ArtifactProjectControl({
  artifactId,
  projectId,
  projectName = null,
  projects,
  organizationName,
  onProjectChanged,
  returnTo,
  client,
  ref
}: {
  artifactId: string;
  projectId: string | null;
  projectName?: string | null;
  projects: readonly ProjectDto[];
  organizationName: string | null;
  onProjectChanged: (artifact: ArtifactDto) => void;
  returnTo?: string;
  client?: FactroveProjectsClient;
  ref?: Ref<ArtifactProjectHandle>;
}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState(projectId ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const selectId = useId();
  const dialogId = `artifact-project-${artifactId}`;
  const destination = returnTo ?? `/artifacts/${encodeURIComponent(artifactId)}`;
  const currentProjectName = projectNameFor(projects, projectId) ?? projectName;
  const currentSelection = projectId ?? "";
  const confirmDisabled = pending || selection === currentSelection;

  function focusFilterTab() {
    if (!focusEnabled(document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [aria-current="page"]'))) {
      focusEnabled(document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [data-filter="all"]'));
    }
  }

  useEffect(() => {
    if (open) {
      return;
    }
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (!target) {
      return;
    }
    if (!focusEnabled(target)) {
      if (!focusEnabled(document.getElementById(`artifact-access-${artifactId}`))) {
        focusFilterTab();
      }
    }
  }, [artifactId, open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const overlay = overlayRef.current;
    const background: HTMLElement[] = [];
    if (overlay) {
      for (const child of document.body.children) {
        if (child instanceof HTMLElement && child !== overlay && !child.inert) {
          child.inert = true;
          background.push(child);
        }
      }
    }
    selectRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || pendingRef.current) {
        return;
      }
      event.preventDefault();
      returnFocusRef.current = triggerRef.current;
      setOpen(false);
      setError(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      for (const element of background) {
        element.inert = false;
      }
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function openDialog(returnFocus?: HTMLButtonElement | null) {
    if (returnFocus) {
      triggerRef.current = returnFocus;
    }
    setSelection(projectId ?? "");
    setError(null);
    setOpen(true);
  }

  function close() {
    if (pendingRef.current) {
      return;
    }
    returnFocusRef.current = triggerRef.current;
    setOpen(false);
    setError(null);
  }

  useImperativeHandle(ref, () => ({
    open(returnFocus) {
      openDialog(returnFocus);
    }
  }));

  function trapTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") {
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const focusable = [
      ...dialog.querySelectorAll<HTMLElement>("select:not([disabled]), button:not([disabled])")
    ].filter((element) => element.getAttribute("aria-disabled") !== "true");
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      event.preventDefault();
      return;
    }
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async function confirm() {
    if (pendingRef.current || selection === currentSelection) {
      return;
    }
    const targetId = selection === "" ? null : selection;
    const targetProject = targetId === null ? null : projects.find((project) => project.id === targetId) ?? null;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    confirmRef.current?.focus();
    const api = client ?? createWebClient();
    try {
      const envelope = await api.updateArtifactProject(artifactId, targetId);
      toast.success(
        artifactProjectToast(targetId, projectId, targetProject?.name ?? null, currentProjectName)
      );
      returnFocusRef.current = triggerRef.current;
      onProjectChanged(envelope.artifact);
      pendingRef.current = false;
      setPending(false);
      setOpen(false);
    } catch (caught) {
      setError(artifactProjectError(caught, destination));
      pendingRef.current = false;
      setPending(false);
      requestAnimationFrame(() => {
        if (dialogRef.current?.isConnected) {
          if (!focusEnabled(confirmRef.current)) {
            focusEnabled(cancelRef.current);
          }
          return;
        }
        if (!focusEnabled(triggerRef.current)) {
          if (!focusEnabled(document.getElementById(`artifact-access-${artifactId}`))) {
            focusFilterTab();
          }
        }
      });
    }
  }

  const title = projectId ? "Change project" : "Link to project";
  const description =
    projects.length === 0 && projectId === null ? (
      <>
        No projects yet.{" "}
        <a href="/account/projects" className={projectLinkClass}>
          Create a project
        </a>
        , then link this artifact.
      </>
    ) : (
      <>
        Choose a project in <bdi>{organizationName ?? "this organization"}</bdi>, or unlinked. Only the artifact creator
        can change this link.
      </>
    );
  const confirmLabel = pending
    ? "Saving…"
    : selection === "" && projectId !== null
      ? "Unlink"
      : projectId === null
        ? "Link to project"
        : "Change project";
  const dialog = open ? (
    <div
      ref={overlayRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[color-mix(in_srgb,var(--ink)_32%,transparent)] p-4"
    >
      <div
        ref={dialogRef}
        id={dialogId}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid="artifact-project-dialog"
        className="w-full max-w-md overflow-hidden rounded-[14px] border border-border bg-white p-5 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)]"
        onKeyDown={trapTab}
      >
        <h2 id={titleId} className="break-words text-lg font-extrabold tracking-tight text-ink">
          {title}
        </h2>
        <p id={descriptionId} className="mt-2 break-words text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
        <div className="mt-4 grid gap-2">
          <Label htmlFor={selectId}>Project</Label>
          <select
            ref={selectRef}
            id={selectId}
            data-testid="artifact-project-select"
            value={selection}
            disabled={pending}
            onChange={(event) => setSelection(event.target.value)}
            className="h-11 rounded-lg border border-input bg-white px-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-peri-d disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50"
          >
            <option value="">Unlinked</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {projectOptionLabel(project)}
              </option>
            ))}
            {projectId !== null && !projects.some((project) => project.id === projectId) ? (
              <option value={projectId}>{projectName ?? "Current project"}</option>
            ) : null}
          </select>
        </div>
        {error ? (
          <p role="alert" className="mt-3 break-words text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} type="button" variant="outline" className="h-10 bg-white" onClick={close}>
            Cancel
          </Button>
          <Button
            ref={confirmRef}
            type="button"
            className="h-auto min-h-10 max-w-full min-w-0 shrink whitespace-normal px-3"
            aria-busy={pending}
            disabled={confirmDisabled}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  ) : null;

  return dialog && typeof document !== "undefined" ? createPortal(dialog, document.body) : null;
}

function artifactProjectToast(
  targetId: string | null,
  previousId: string | null,
  targetName: string | null,
  previousName: string | null
): string {
  if (targetId === null) {
    return previousName ? `Unlinked from ${previousName}` : "Unlinked from project";
  }
  if (targetName === null) {
    return previousId === null ? "Linked to project" : "Changed project";
  }
  return previousId === null ? `Linked to ${targetName}` : `Changed to ${targetName}`;
}

function artifactProjectError(error: unknown, destination: string): string {
  if (error instanceof FactroveApiError && error.status === 401) {
    window.location.assign(authPageHref("login", destination));
    return "Sign in to continue.";
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return "The artifact's project could not be updated.";
}
