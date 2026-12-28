"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { FactroveApiError, type FactroveProjectsClient } from "@factrove/api-client";
import {
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_REPOSITORY_ID_MAX_LENGTH,
  PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH,
  type ProjectDto
} from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { focusEnabled } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type DialogMode = "edit" | "delete" | null;

/** Creator-only edit and delete controls, with dialogs, for one project row. */
export function ProjectActions({
  project,
  client,
  onUpdated,
  onDeleted
}: {
  project: ProjectDto;
  client?: FactroveProjectsClient;
  onUpdated: (project: ProjectDto) => void;
  onDeleted: () => void;
}) {
  const [mode, setMode] = useState<DialogMode>(null);
  const [draftName, setDraftName] = useState(project.name);
  const [draftDomain, setDraftDomain] = useState(project.repositoryProviderDomain ?? "");
  const [draftRepo, setDraftRepo] = useState(project.repositoryId ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const domainRef = useRef<HTMLInputElement>(null);
  const repoRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const nameId = useId();
  const domainId = useId();
  const repoId = useId();
  const dialogId = `project-action-${project.id}`;

  useEffect(() => {
    if (mode !== null) {
      return;
    }
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    focusEnabled(target);
  }, [mode]);

  useEffect(() => {
    if (mode === null) {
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
    if (mode === "edit") {
      nameRef.current?.focus();
      nameRef.current?.select();
    } else {
      cancelRef.current?.focus();
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || pendingRef.current) {
        return;
      }
      event.preventDefault();
      returnFocusRef.current = triggerRef.current;
      setMode(null);
      setError(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      for (const element of background) {
        element.inert = false;
      }
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [mode]);

  function open(next: Exclude<DialogMode, null>, trigger: HTMLButtonElement | null) {
    triggerRef.current = trigger;
    setDraftName(project.name);
    setDraftDomain(project.repositoryProviderDomain ?? "");
    setDraftRepo(project.repositoryId ?? "");
    setError(null);
    setMode(next);
  }

  function close() {
    if (pendingRef.current) {
      return;
    }
    returnFocusRef.current = triggerRef.current;
    setMode(null);
    setError(null);
  }

  function trapTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") {
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const focusable = [
      ...dialog.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])")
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

  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRef.current) {
      return;
    }
    const name = draftName.trim();
    if (name.length === 0) {
      setError("Enter a name.");
      nameRef.current?.focus();
      return;
    }
    const domainInput = draftDomain.trim().toLowerCase();
    const repoInput = draftRepo.trim().toLowerCase();
    const repositoryProviderDomain = domainInput === "" ? null : domainInput;
    const repositoryId = repoInput === "" ? null : repoInput;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const api = client ?? createWebClient();
    try {
      const envelope = await api.updateProject(project.id, { name, repositoryProviderDomain, repositoryId });
      onUpdated(envelope.project);
      toast.success("Project updated");
      pendingRef.current = false;
      setPending(false);
      returnFocusRef.current = triggerRef.current;
      setMode(null);
      setError(null);
    } catch (caught) {
      setError(projectActionError(caught, "The project could not be updated."));
      pendingRef.current = false;
      setPending(false);
      requestAnimationFrame(() => {
        if (dialogRef.current?.isConnected) {
          if (!focusEnabled(confirmRef.current)) {
            focusEnabled(cancelRef.current);
          }
          return;
        }
        focusEnabled(triggerRef.current);
      });
    }
  }

  async function confirmDelete() {
    if (pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const api = client ?? createWebClient();
    try {
      await api.deleteProject(project.id);
      toast.success("Project deleted");
      pendingRef.current = false;
      setPending(false);
      returnFocusRef.current = triggerRef.current;
      onDeleted();
      setMode(null);
      setError(null);
    } catch (caught) {
      setError(projectActionError(caught, "The project could not be deleted."));
      pendingRef.current = false;
      setPending(false);
      requestAnimationFrame(() => {
        if (dialogRef.current?.isConnected) {
          if (!focusEnabled(confirmRef.current)) {
            focusEnabled(cancelRef.current);
          }
          return;
        }
        focusEnabled(triggerRef.current);
      });
    }
  }

  const dialog = mode ? (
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
        data-testid={mode === "edit" ? "project-edit-dialog" : "project-delete-dialog"}
        className="max-h-[min(40rem,calc(100dvh-2rem))] w-full max-w-md overflow-y-auto rounded-[14px] border border-border bg-white p-5 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)]"
        onKeyDown={trapTab}
      >
        {mode === "edit" ? (
          <form onSubmit={(event) => void submitEdit(event)}>
            <h2 id={titleId} className="break-words text-lg font-extrabold tracking-tight text-ink">
              Edit project
            </h2>
            <p id={descriptionId} className="mt-2 break-words text-sm leading-relaxed text-muted-foreground">
              Change the project name or repository binding. Only the creator can edit this project. Git host and
              repository slug must both be set or both empty.
            </p>
            <div className="mt-4 grid gap-2">
              <Label htmlFor={nameId}>Name</Label>
              <Input
                ref={nameRef}
                id={nameId}
                data-testid="project-edit-name"
                value={draftName}
                disabled={pending}
                autoComplete="off"
                maxLength={PROJECT_NAME_MAX_LENGTH}
                onChange={(event) => setDraftName(event.target.value)}
              />
            </div>
            <div className="mt-4 grid gap-2">
              <Label htmlFor={domainId}>Git host (optional)</Label>
              <Input
                ref={domainRef}
                id={domainId}
                data-testid="project-edit-repository-domain"
                value={draftDomain}
                disabled={pending}
                autoComplete="off"
                placeholder="github.com"
                maxLength={PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH}
                onChange={(event) => setDraftDomain(event.target.value)}
              />
            </div>
            <div className="mt-4 grid gap-2">
              <Label htmlFor={repoId}>Repository slug (optional)</Label>
              <Input
                ref={repoRef}
                id={repoId}
                data-testid="project-edit-repository-id"
                value={draftRepo}
                disabled={pending}
                autoComplete="off"
                placeholder="acme/acme-backend"
                maxLength={PROJECT_REPOSITORY_ID_MAX_LENGTH}
                onChange={(event) => setDraftRepo(event.target.value)}
              />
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
                type="submit"
                className="h-auto min-h-10 max-w-full min-w-0 shrink whitespace-normal px-3"
                aria-busy={pending}
                disabled={pending}
              >
                {pending ? "Saving…" : "Save project"}
              </Button>
            </div>
          </form>
        ) : (
          <>
            <h2 id={titleId} className="break-words text-lg font-extrabold tracking-tight text-ink">
              Delete this project?
            </h2>
            <p id={descriptionId} className="mt-2 break-words text-sm leading-relaxed text-muted-foreground">
              This removes the project. Artifacts linked to it stay in the organization and become unlinked. This
              can&apos;t be undone.
            </p>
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
                variant="destructive"
                className="h-auto min-h-10 max-w-full min-w-0 shrink whitespace-normal px-3"
                aria-busy={pending}
                disabled={pending}
                onClick={() => void confirmDelete()}
              >
                {pending ? "Deleting…" : "Delete project"}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="h-10 bg-white"
        aria-haspopup="dialog"
        aria-expanded={mode === "edit"}
        aria-controls={dialogId}
        data-testid="edit-project"
        onClick={(event) => open("edit", event.currentTarget)}
      >
        Edit
      </Button>
      <Button
        type="button"
        variant="destructive"
        className="h-10"
        aria-haspopup="dialog"
        aria-expanded={mode === "delete"}
        aria-controls={dialogId}
        data-testid="delete-project"
        onClick={(event) => open("delete", event.currentTarget)}
      >
        Delete
      </Button>
      {dialog && typeof document !== "undefined" ? createPortal(dialog, document.body) : null}
    </>
  );
}

function projectActionError(error: unknown, fallback: string): string {
  if (error instanceof FactroveApiError && error.status === 401) {
    window.location.assign(authPageHref("login", "/account/projects"));
    return "Sign in to continue.";
  }
  if (error instanceof FactroveApiError && error.status === 403 && error.code === "ORGANIZATION_SETUP_REQUIRED") {
    window.location.assign("/onboarding");
    return "Create an organization to continue.";
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}
