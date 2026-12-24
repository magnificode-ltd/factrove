"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Globe, KeyRound, Link2, LockKeyhole, LockKeyholeOpen, Users } from "lucide-react";
import { Popover } from "radix-ui";
import { toast } from "sonner";
import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import { sharePasswordSchema, type AccessType, type ShareEnvelope, type ShareState } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { CopyButton } from "@/components/copy-button";
import { PasswordInput } from "@/components/password-input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

type Pending = "load" | "share" | "revoke" | "password" | "remove-password" | null;

export function ShareControl({
  artifactId,
  share,
  onShareChange,
  accessType,
  organizationName = null,
  viewerUrl,
  showCopyLink = false,
  dense = false,
  primary = false
}: {
  artifactId: string;
  share: ShareState;
  onShareChange: (share: ShareState) => void;
  accessType: AccessType;
  organizationName?: string | null;
  viewerUrl?: string;
  showCopyLink?: boolean;
  dense?: boolean;
  primary?: boolean;
}) {
  const [pending, setPending] = useState<Pending>(null);
  const [error, setError] = useState<string | null>(null);
  const [alreadyOff, setAlreadyOff] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const linkRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const focusCopyRef = useRef(false);
  const wasOpenRef = useRef(false);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const open = placement !== null;
  const panelId = `public-link-${artifactId}`;
  const link = share.shareUrl ?? viewerUrl ?? "";

  // Reads the current link each time the popover opens on a public artifact. Opening never creates one.
  useEffect(() => {
    const opened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (opened && share.shared) {
      void run("load", (client) => client.getArtifactShare(artifactId), (next) => setAlreadyOff(!next.shared));
    }
    if (!open) {
      setError(null);
      setAlreadyOff(false);
    }
  }, [open]);

  useEffect(() => {
    if (!focusCopyRef.current || !share.shareUrl) {
      return;
    }
    focusCopyRef.current = false;
    // Focus moves only if the person is still in the popover.
    if (contentRef.current?.contains(document.activeElement)) {
      // Scrolling here would push the options out of a short popover.
      linkRef.current?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [share.shareUrl]);

  async function run(
    action: "load" | "share" | "revoke",
    request: (client: FactroveClient) => Promise<ShareEnvelope>,
    onSuccess: (share: ShareState) => void
  ) {
    if (busyRef.current || pending !== null) {
      return;
    }
    busyRef.current = true;
    setPending(action);
    setError(null);
    setAlreadyOff(false);
    try {
      const envelope = await request(createWebClient());
      onShareChange(envelope.share);
      onSuccess(envelope.share);
    } catch (caught) {
      setError(shareError(caught, artifactId));
    } finally {
      busyRef.current = false;
      setPending(null);
    }
  }

  function choose(makePublic: boolean) {
    if (makePublic === share.shared) {
      return;
    }
    if (makePublic) {
      void run("share", (client) => client.createArtifactShare(artifactId), (next) => {
        focusCopyRef.current = Boolean(next.shareUrl);
        if (next.shared) {
          toast.success("Public link created");
        }
      });
      return;
    }
    void run("revoke", (client) => client.revokeArtifactShare(artifactId), () => {
      toast.success("Public link revoked");
    });
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => setPlacement(next ? placePanel(toggleRef.current) : null)}
    >
      <div className="pointer-events-auto relative z-10 flex w-auto flex-wrap items-center gap-2">
        <div className={cn("flex items-center", dense ? "flex-nowrap gap-1.5" : "flex-wrap gap-2")}>
          <Popover.Trigger asChild>
            <Button
              ref={toggleRef}
              type="button"
              variant={primary || share.shared ? "default" : "outline"}
              // A fixed width where the panel can sit beside the button, so a new label does not move it.
              className={cn(dense ? "h-8" : "h-10", "sm:min-w-28", primary || share.shared ? "" : "bg-white")}
              aria-controls={panelId}
            >
              {share.passwordProtected ? <LockKeyhole aria-hidden="true" /> : <Link2 aria-hidden="true" />}
              {shareToggleLabel(pending, share.shared)}
              {share.passwordProtected ? <span className="sr-only">, password protected</span> : null}
            </Button>
          </Popover.Trigger>
          {showCopyLink && link ? (
            <CopyButton
              label="Copy link"
              copiedLabel="Copied"
              message="Link copied"
              value={link}
              className={dense ? "h-8 border-border bg-white px-2.5 max-sm:size-8 max-sm:px-0" : undefined}
              labelClassName={dense ? "max-sm:sr-only" : undefined}
            />
          ) : null}
        </div>
      </div>
      <Popover.Portal>
        <Popover.Content
          ref={contentRef}
          id={panelId}
          role="region"
          aria-label="Sharing"
          side={placement?.side}
          align={placement?.align}
          alignOffset={placement?.alignOffset}
          sideOffset={8}
          collisionPadding={PANEL_MARGIN}
          // The default keeps the panel touching the button, which would shift it once it grows.
          sticky="always"
          className="z-50 max-h-[var(--radix-popover-content-available-height)] w-[min(26rem,calc(100vw-1rem))] overflow-y-auto rounded-[14px] border border-line bg-lilac p-3 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)] outline-none"
          onEscapeKeyDown={(event) => {
            if (isSharePasswordField(event.target)) {
              event.preventDefault();
            }
          }}
        >
          <AudienceOptions
            accessType={accessType}
            organizationName={organizationName}
            shared={share.shared}
            passwordProtected={share.passwordProtected}
            busy={pending !== null}
            onChoose={choose}
          />
          {pending === "load" || pending === "share" || pending === "revoke" || alreadyOff ? (
            <p role="status" className="mt-3 text-sm text-muted-foreground">
              {pending === "load"
                ? "Loading the public link…"
                : pending === "share"
                  ? "Creating the public link…"
                  : pending === "revoke"
                    ? "Turning the public link off…"
                    : "The public link was already turned off."}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="mt-3 text-sm break-words text-destructive">
              {error}
            </p>
          ) : null}
          {share.shared ? (
            <div ref={linkRef}>
              <SharePanelDetails
                artifactId={artifactId}
                share={share}
                pending={pending}
                setPending={setPending}
                onChange={(next) => {
                  onShareChange(next);
                  setError(null);
                }}
                onError={(caught) => setError(shareError(caught, artifactId))}
              />
            </div>
          ) : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// The panel at its tallest, with a public link or the password form, and its distance from the edges.
const PANEL_HEIGHT = 400;
const PANEL_WIDTH = 416;
const PANEL_MARGIN = 8;

type Placement = { side: "top" | "bottom" | "left"; align: "start" | "end"; alignOffset: number };

// Chosen when the panel opens, so it keeps its side while it grows. Below the button when the tallest
// state fits there. Otherwise beside it, with the top placed high enough for that state, so the
// options stay where they are. A narrow window has no room beside it and takes the roomier side.
function placePanel(trigger: HTMLElement | null): Placement {
  const below = { side: "bottom", align: "end", alignOffset: 0 } as const;
  if (!trigger) {
    return below;
  }
  const { top, bottom, left } = trigger.getBoundingClientRect();
  const room = window.innerHeight - bottom - 8 - PANEL_MARGIN;
  if (room >= PANEL_HEIGHT) {
    return below;
  }
  if (left >= PANEL_WIDTH + 8 + PANEL_MARGIN) {
    const panelTop = Math.max(PANEL_MARGIN, Math.min(top, window.innerHeight - PANEL_MARGIN - PANEL_HEIGHT));
    return { side: "left", align: "start", alignOffset: panelTop - top };
  }
  return top - 8 - PANEL_MARGIN > room ? { side: "top", align: "end", alignOffset: 0 } : below;
}

/** The share state after an access change. A link that survived keeps the URL that is already known. */
export function keepLink(current: ShareState, next: { shared: boolean; passwordProtected: boolean }): ShareState {
  return {
    shared: next.shared,
    shareUrl: next.shared ? current.shareUrl : null,
    passwordProtected: next.passwordProtected
  };
}

function AudienceOptions({
  accessType,
  organizationName,
  shared,
  passwordProtected,
  busy,
  onChoose
}: {
  accessType: AccessType;
  organizationName: string | null;
  shared: boolean;
  passwordProtected: boolean;
  busy: boolean;
  onChoose: (makePublic: boolean) => void;
}) {
  const labelId = useId();
  const options = [
    accessType === "private"
      ? { makePublic: false, icon: LockKeyhole, title: "Private", detail: "Only you" }
      : {
          makePublic: false,
          icon: Users,
          title: "Organization",
          detail: organizationName ? (
            <>
              Members of <bdi>{organizationName}</bdi>
            </>
          ) : (
            "Members of your organization"
          )
        },
    {
      makePublic: true,
      icon: Globe,
      title: "Public",
      detail: passwordProtected ? "Anyone with the link and its password, no account needed" : "Anyone with the link, no account needed"
    }
  ];

  // Arrow keys only move focus. Choosing takes Space, Enter, or a click, so no key press publishes by accident.
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) {
      return;
    }
    event.preventDefault();
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const index = radios.indexOf(document.activeElement as HTMLButtonElement);
    radios[(index + step + radios.length) % radios.length]?.focus();
  }

  return (
    <>
      <p id={labelId} className="text-sm font-semibold">
        Who can open this
      </p>
      <div role="radiogroup" aria-labelledby={labelId} aria-busy={busy} className="mt-1.5 grid gap-1.5" onKeyDown={onKeyDown}>
        {options.map(({ makePublic, icon: Icon, title, detail }) => {
          const checked = makePublic === shared;
          const titleId = `${labelId}-${title}`;
          const detailId = `${titleId}-detail`;
          return (
            <button
              key={title}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-disabled={busy || undefined}
              aria-labelledby={titleId}
              aria-describedby={detailId}
              tabIndex={checked ? 0 : -1}
              className={cn(
                "flex w-full min-w-0 items-center gap-2.5 rounded-[10px] border bg-white px-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d aria-disabled:cursor-default aria-disabled:opacity-60",
                checked ? "border-peri-d" : "cursor-pointer border-line hover:border-peri-d"
              )}
              onClick={() => {
                if (!busy) {
                  onChoose(makePublic);
                }
              }}
            >
              <Icon aria-hidden="true" className="size-4 shrink-0 text-peri-d" />
              <span className="min-w-0 flex-1">
                <span id={titleId} className="block text-sm font-medium">
                  {title}
                </span>
                <span id={detailId} className="block text-xs break-words text-muted-foreground">
                  {detail}
                </span>
              </span>
              <span
                aria-hidden="true"
                className={cn("size-4 shrink-0 rounded-full bg-white", checked ? "border-[5px] border-peri-d" : "border border-line")}
              />
            </button>
          );
        })}
      </div>
    </>
  );
}

function SharePanelDetails({
  artifactId,
  share,
  pending,
  setPending,
  onChange,
  onError
}: {
  artifactId: string;
  share: ShareState;
  pending: Pending;
  setPending: (pending: Pending) => void;
  onChange: (share: ShareState) => void;
  onError: (error: unknown) => void;
}) {
  const shareUrl = share.shareUrl;
  // The password form takes the place of the link, so the panel does not outgrow the window.
  const [editing, setEditing] = useState(false);
  return (
    <>
      {editing ? null : (
        <>
          {shareUrl ? (
            <div className="mt-2 flex items-center gap-2">
              <code
                className="min-w-0 flex-1 truncate rounded-lg bg-white px-2.5 py-2 font-mono text-xs"
                title={shareUrl}
                data-testid="share-url"
              >
                {shareUrl}
              </code>
              <CopyButton
                label="Copy link"
                copiedLabel="Copied"
                message="Link copied"
                value={shareUrl}
                className="h-8 shrink-0 px-2.5"
              />
            </div>
          ) : null}
          <p className="mt-1.5 text-xs text-muted-foreground">
            {share.passwordProtected
              ? "Switching back turns this link and its password off for good. Going public again creates a new link without a password."
              : "Switching back turns this link off for good. Going public again creates a new link."}
          </p>
        </>
      )}
      {shareUrl ? (
        <SharePassword
          artifactId={artifactId}
          share={share}
          editing={editing}
          setEditing={setEditing}
          pending={pending}
          setPending={setPending}
          onChange={onChange}
          onError={onError}
        />
      ) : null}
    </>
  );
}

function isSharePasswordField(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement && target.name === "share-password";
}

function SharePassword({
  artifactId,
  share,
  editing,
  setEditing,
  pending,
  setPending,
  onChange,
  onError
}: {
  artifactId: string;
  share: ShareState;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  pending: Pending;
  setPending: (pending: Pending) => void;
  onChange: (share: ShareState) => void;
  onError: (error: unknown) => void;
}) {
  const [password, setPassword] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const protectedLink = share.passwordProtected;

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      editRef.current?.focus();
    }
  }, [editing, protectedLink]);

  function close() {
    restoreFocus.current = true;
    setEditing(false);
    setPassword("");
    setInvalid(null);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = sharePasswordSchema.safeParse(password);
    if (!parsed.success) {
      setInvalid(parsed.error.issues[0]?.message ?? "Use 10 to 128 characters.");
      inputRef.current?.focus();
      return;
    }
    setPending("password");
    try {
      const envelope = await createWebClient().createArtifactShare(artifactId, { password: parsed.data });
      onChange(envelope.share);
      toast.success(protectedLink ? "Password changed" : "Password set", {
        description: "Anyone who unlocked the old password has to unlock again."
      });
      close();
    } catch (caught) {
      onError(caught);
    } finally {
      setPending(null);
    }
  }

  async function onRemove() {
    setPending("remove-password");
    try {
      const envelope = await createWebClient().removeArtifactSharePassword(artifactId);
      restoreFocus.current = true;
      onChange(envelope.share);
      toast.success("Password removed");
    } catch (caught) {
      onError(caught);
    } finally {
      setPending(null);
    }
  }

  return (
    <section
      aria-label="Link password"
      data-testid="share-password"
      data-protected={protectedLink ? "true" : "false"}
      className="mt-2 rounded-[10px] border border-line bg-white p-2.5"
    >
      <div
        data-testid="share-password-layout"
        className={
          protectedLink
            ? "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 gap-y-2"
            : "flex flex-wrap items-center gap-2.5"
        }
      >
        <span
          key={protectedLink ? "locked" : "open"}
          aria-hidden="true"
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-full",
            protectedLink ? "bg-peri-d text-white" : "bg-lilac text-ink"
          )}
        >
          {protectedLink ? <LockKeyhole className="size-4" /> : <LockKeyholeOpen className="size-4" />}
        </span>
        <p
          data-testid="share-password-copy"
          className="min-w-0 flex-1 basis-40 text-xs"
          role={share.guessesLockedOut ? "alert" : "status"}
        >
          <span className="text-sm font-semibold">{protectedLink ? "Password protected" : "No password"}</span>
          <span className={share.guessesLockedOut ? "block text-destructive" : "block text-muted-foreground"}>
            {share.guessesLockedOut
              ? "Too many wrong guesses: revoke and share again for a fresh link"
              : protectedLink
                ? "Visitors unlock it once per tab. Access lasts 15 minutes."
                : "Add one so only people you tell can open it."}
          </span>
        </p>
        {editing ? null : (
          <div
            data-testid="share-password-actions"
            className={cn("flex flex-wrap gap-2", protectedLink && "col-start-2")}
          >
            <Button
              ref={editRef}
              type="button"
              variant="outline"
              className="h-8 bg-white"
              disabled={pending !== null}
              onClick={() => setEditing(true)}
            >
              <KeyRound aria-hidden="true" />
              {protectedLink ? "Change password" : "Add password"}
            </Button>
            {protectedLink ? (
              <Button
                type="button"
                variant="ghost"
                className="h-8 text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={pending !== null}
                onClick={() => void onRemove()}
              >
                {pending === "remove-password" ? "Removing…" : "Remove password"}
              </Button>
            ) : null}
          </div>
        )}
      </div>
      {editing ? (
        <form className="mt-2 grid gap-1.5" noValidate onSubmit={(event) => void onSubmit(event)}>
          <Label htmlFor={inputId}>{protectedLink ? "New link password" : "Link password"}</Label>
          <PasswordInput
            ref={inputRef}
            id={inputId}
            name="share-password"
            autoComplete="new-password"
            value={password}
            aria-invalid={invalid ? true : undefined}
            aria-describedby={invalid ? `${hintId} ${errorId}` : hintId}
            onChange={(event) => {
              setPassword(event.target.value);
              setInvalid(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                close();
              }
            }}
          />
          <p id={hintId} className="text-xs text-muted-foreground">
            10 to 128 characters. Avoid common passwords. Share it separately from the link. Factrove stores only a hash.
          </p>
          {invalid ? (
            <p id={errorId} role="alert" className="text-sm text-destructive">
              {invalid}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="h-8" disabled={pending !== null}>
              <LockKeyhole aria-hidden="true" />
              {pending === "password" ? "Saving…" : protectedLink ? "Save new password" : "Set password"}
            </Button>
            <Button type="button" variant="ghost" className="h-8" disabled={pending === "password"} onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

export function shareToggleLabel(pending: Pending, shared: boolean): string {
  if (pending === "revoke") {
    return "Stopping…";
  }
  if (pending === "share") {
    return "Sharing…";
  }
  return shared ? "Sharing" : "Share";
}

function shareError(error: unknown, artifactId: string): string {
  if (error instanceof FactroveApiError && error.status === 401) {
    window.location.assign(authPageHref("login", `/artifacts/${artifactId}`));
    return "Sign in to continue.";
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return "The public link could not be updated.";
}
