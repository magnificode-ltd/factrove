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
import { projectNameFor, projectOptionLabel, projectRepositoryLabel } from "@/projects/format";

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
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeOption, setActiveOption] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const typeAheadRef = useRef("");
  const typeAheadTimerRef = useRef<number | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const labelId = useId();
  const selectId = useId();
  const listboxId = `${selectId}-listbox`;
  const dialogId = `artifact-project-${artifactId}`;
  const destination = returnTo ?? `/artifacts/${encodeURIComponent(artifactId)}`;
  const currentProjectName = projectNameFor(projects, projectId) ?? projectName;
  const currentSelection = projectId ?? "";
  const confirmDisabled = pending || selection === currentSelection;
  const unlinkedChoice = { value: "", name: "Unlinked", repository: null, label: "Unlinked" };
  const choices = open
    ? [
        unlinkedChoice,
        ...projects.map((project) => ({
          value: project.id,
          name: project.name,
          repository: projectRepositoryLabel(project),
          label: projectOptionLabel(project)
        })),
        ...(projectId !== null && !projects.some((project) => project.id === projectId)
          ? [
              {
                value: projectId,
                name: projectName ?? "Current project",
                repository: null,
                label: projectName ?? "Current project"
              }
            ]
          : [])
      ]
    : [];
  const selectedIndex = Math.max(
    choices.findIndex((choice) => choice.value === selection),
    0
  );
  const activeIndex = Math.min(activeOption, choices.length - 1);
  const selectedChoice = choices.find((choice) => choice.value === selection) ?? unlinkedChoice;

  function focusFilterTab() {
    if (!focusEnabled(document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [aria-current="page"]'))) {
      focusEnabled(document.querySelector<HTMLElement>('nav[aria-label="Filter artifacts by project"] [data-filter="all"]'));
    }
  }

  function clearTypeAhead() {
    typeAheadRef.current = "";
    if (typeAheadTimerRef.current !== null) {
      window.clearTimeout(typeAheadTimerRef.current);
      typeAheadTimerRef.current = null;
    }
  }

  function scheduleTypeAheadReset() {
    if (typeAheadTimerRef.current !== null) {
      window.clearTimeout(typeAheadTimerRef.current);
    }
    typeAheadTimerRef.current = window.setTimeout(() => {
      typeAheadRef.current = "";
      typeAheadTimerRef.current = null;
    }, 500);
  }

  useEffect(() => () => clearTypeAhead(), []);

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
    if (!open || !pickerOpen) {
      return;
    }
    document.getElementById(`${listboxId}-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listboxId, open, pickerOpen]);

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
    const dismissOutsidePicker = (event: Event) => {
      const listbox = document.getElementById(listboxId);
      if (!listbox || listbox.hidden || !(event.target instanceof Node)) {
        return;
      }
      if (selectRef.current?.contains(event.target) || listbox.contains(event.target)) {
        return;
      }
      setPickerOpen(false);
      clearTypeAhead();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || pendingRef.current) {
        return;
      }
      event.preventDefault();
      if (selectRef.current?.getAttribute("aria-expanded") === "true") {
        setPickerOpen(false);
        clearTypeAhead();
        selectRef.current?.focus();
        return;
      }
      returnFocusRef.current = triggerRef.current;
      setPickerOpen(false);
      clearTypeAhead();
      setOpen(false);
      setError(null);
    };
    document.addEventListener("pointerdown", dismissOutsidePicker);
    document.addEventListener("click", dismissOutsidePicker);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      for (const element of background) {
        element.inert = false;
      }
      document.removeEventListener("pointerdown", dismissOutsidePicker);
      document.removeEventListener("click", dismissOutsidePicker);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function openDialog(returnFocus?: HTMLButtonElement | null) {
    if (returnFocus) {
      triggerRef.current = returnFocus;
    }
    clearTypeAhead();
    setSelection(projectId ?? "");
    setActiveOption(0);
    setPickerOpen(false);
    setError(null);
    setOpen(true);
  }

  function close() {
    if (pendingRef.current) {
      return;
    }
    returnFocusRef.current = triggerRef.current;
    clearTypeAhead();
    setPickerOpen(false);
    setOpen(false);
    setError(null);
  }

  useImperativeHandle(ref, () => ({
    open(returnFocus) {
      openDialog(returnFocus);
    }
  }));

  function optionId(index: number) {
    return `${listboxId}-option-${index}`;
  }

  function findChoiceByPrefix(prefix: string, startIndex = 0) {
    const normalized = prefix.toLowerCase();
    for (let offset = 0; offset < choices.length; offset += 1) {
      const index = (startIndex + offset) % choices.length;
      if (choices[index]?.name.toLowerCase().startsWith(normalized)) {
        return index;
      }
    }
    return -1;
  }

  function choose(value: string) {
    if (pendingRef.current) {
      return;
    }
    clearTypeAhead();
    setSelection(value);
    setPickerOpen(false);
    selectRef.current?.focus();
  }

  function togglePicker() {
    if (pendingRef.current) {
      return;
    }
    clearTypeAhead();
    if (pickerOpen) {
      setPickerOpen(false);
      return;
    }
    setActiveOption(selectedIndex);
    setPickerOpen(true);
  }

  function onSelectBlur() {
    if (pickerOpen) {
      setPickerOpen(false);
      clearTypeAhead();
    }
  }

  function onSelectKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (pendingRef.current) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      clearTypeAhead();
      if (!pickerOpen) {
        setActiveOption(selectedIndex);
        setPickerOpen(true);
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveOption((activeOption + step + choices.length) % choices.length);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      clearTypeAhead();
      if (pickerOpen) {
        choose(choices[activeIndex]?.value ?? "");
      } else {
        togglePicker();
      }
      return;
    }
    if (event.key === "Home") {
      if (!pickerOpen) {
        return;
      }
      event.preventDefault();
      clearTypeAhead();
      setActiveOption(0);
      return;
    }
    if (event.key === "End") {
      if (!pickerOpen) {
        return;
      }
      event.preventDefault();
      clearTypeAhead();
      setActiveOption(choices.length - 1);
      return;
    }
    if (event.key === "Escape") {
      if (!pickerOpen) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setPickerOpen(false);
      clearTypeAhead();
      return;
    }
    if (event.key === "Tab") {
      if (!pickerOpen) {
        return;
      }
      setSelection(choices[activeIndex]?.value ?? "");
      setPickerOpen(false);
      clearTypeAhead();
      return;
    }
    if (
      event.key.length !== 1 ||
      event.key === " " ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    let match = -1;
    if (
      typeAheadRef.current.length === 1 &&
      typeAheadRef.current.toLowerCase() === event.key.toLowerCase()
    ) {
      match = findChoiceByPrefix(event.key, activeIndex + 1);
      typeAheadRef.current = event.key;
    } else {
      const prefix = `${typeAheadRef.current}${event.key}`;
      match = findChoiceByPrefix(prefix);
      if (match === -1 && prefix.length > 1) {
        match = findChoiceByPrefix(event.key);
        typeAheadRef.current = match === -1 ? prefix : event.key;
      } else {
        typeAheadRef.current = prefix;
      }
    }
    if (match !== -1) {
      setActiveOption(match);
    } else if (!pickerOpen) {
      setActiveOption(selectedIndex);
    }
    setPickerOpen(true);
    scheduleTypeAheadReset();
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
    setPickerOpen(false);
    clearTypeAhead();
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
      setPickerOpen(false);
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
        className="w-full min-w-0 max-w-md max-h-[min(40rem,calc(100dvh-2rem))] overflow-y-auto rounded-[14px] border border-border bg-white p-5 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)]"
        onKeyDown={trapTab}
      >
        <h2 id={titleId} className="break-words text-lg font-extrabold tracking-tight text-ink">
          {title}
        </h2>
        <p id={descriptionId} className="mt-2 break-words text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
        <div className="mt-4 grid w-full min-w-0 max-w-full gap-2">
          <Label id={labelId} htmlFor={selectId} className="w-full min-w-0 max-w-full">
            Project
          </Label>
          <button
            ref={selectRef}
            type="button"
            id={selectId}
            role="combobox"
            aria-haspopup="listbox"
            aria-expanded={pickerOpen}
            aria-controls={listboxId}
            aria-activedescendant={pickerOpen ? optionId(activeIndex) : undefined}
            aria-labelledby={labelId}
            title={selectedChoice.label}
            data-testid="artifact-project-select"
            disabled={pending}
            onClick={togglePicker}
            onKeyDown={onSelectKeyDown}
            onBlur={onSelectBlur}
            className="flex w-full min-w-0 max-w-full min-h-11 flex-col justify-center gap-0.5 rounded-lg border border-input bg-white px-3 py-1 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-peri-d disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50"
          >
            <span
              className="min-w-0 max-w-full truncate text-sm font-medium text-ink"
              title={selectedChoice.name}
            >
              {selectedChoice.name}
            </span>
            {selectedChoice.repository ? (
              <span
                className="min-w-0 max-w-full truncate text-xs text-muted-foreground"
                title={selectedChoice.repository}
              >
                {selectedChoice.repository}
              </span>
            ) : null}
          </button>
          <div
            id={listboxId}
            role="listbox"
            aria-labelledby={labelId}
            hidden={!pickerOpen}
            className="flex w-full min-w-0 max-w-full flex-col gap-0.5 overflow-y-auto rounded-lg border border-border bg-white px-1 py-1 shadow-sm max-h-[min(20rem,calc(100dvh-2rem))]"
          >
            {choices.map((choice, index) => (
              <div
                key={choice.value}
                id={optionId(index)}
                role="option"
                aria-selected={choice.value === selection}
                aria-label={choice.label}
                tabIndex={-1}
                data-value={choice.value}
                data-active={pickerOpen && index === activeIndex ? "true" : undefined}
                title={choice.label}
                onClick={() => choose(choice.value)}
                onPointerDown={(event) => event.preventDefault()}
                className="flex w-full min-w-0 max-w-full flex-col gap-0.5 rounded-md px-3 py-1.5 text-left cursor-pointer hover:bg-lilac aria-selected:bg-lilac data-[active=true]:outline-2 data-[active=true]:outline-solid data-[active=true]:outline-peri-d"
              >
                <span
                  className="min-w-0 max-w-full break-words text-sm font-medium text-ink"
                  title={choice.name}
                >
                  {choice.name}
                </span>
                {choice.repository ? (
                  <span
                    className="min-w-0 max-w-full break-words text-xs text-muted-foreground"
                    title={choice.repository}
                  >
                    {choice.repository}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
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
