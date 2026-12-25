"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { CircleHelp, Globe, KeyRound, Link2, LockKeyhole, LockKeyholeOpen, Users } from "lucide-react";
import { Popover, Switch, Tooltip } from "radix-ui";
import { toast } from "sonner";
import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import { sharePasswordSchema, type AccessType, type ArtifactDto, type ShareState } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { CopyButton } from "@/components/copy-button";
import { audienceAfterChange, shareResultMessage, type Audience } from "@/components/org-share-control";
import { toastMadePrivate } from "@/components/make-private-control";
import { PasswordInput } from "@/components/password-input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

type Pending = "load" | "share" | "revoke" | "private" | "organization" | "password" | "remove-password" | null;

const statusText: Partial<Record<NonNullable<Pending>, string>> = {
  load: "Loading the public link…",
  share: "Creating the public link…",
  revoke: "Turning the public link off…",
  private: "Making it private…",
  organization: "Sharing with the organization…"
};

export function ShareControl({
  artifactId,
  share,
  onShareChange,
  accessType,
  organizationName = null,
  organization = null,
  onAccessChange,
  onAudienceChange,
  onActiveChange,
  viewerUrl,
  showCopyLink = false,
  dense = false,
  primary = false
}: {
  artifactId: string;
  share: ShareState;
  onShareChange: (share: ShareState) => void;
  accessType: AccessType;
  /** The artifact's organization, when its name is known. */
  organizationName?: string | null;
  /** The current organization, which a private artifact would be shared with. */
  organization?: Audience | null;
  onAccessChange?: (artifact: ArtifactDto) => void;
  onAudienceChange?: (organization: Audience | null) => void;
  /** True while the panel is open or a change it started is still running. */
  onActiveChange?: (active: boolean) => void;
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
  const busyRef = useRef(false);
  const wasOpenRef = useRef(false);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const open = placement !== null;
  const panelId = `public-link-${artifactId}`;
  const link = share.shareUrl ?? viewerUrl ?? "";
  const active = open || pending !== null;

  useEffect(() => {
    onActiveChange?.(active);
  }, [active]);

  // Reads the current link each time the popover opens on a public artifact. Opening never creates one.
  useEffect(() => {
    const opened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (opened && share.shared) {
      void run("load", async (client) => {
        const next = (await client.getArtifactShare(artifactId)).share;
        onShareChange(next);
        setAlreadyOff(!next.shared);
      });
    }
    if (!open) {
      setError(null);
      setAlreadyOff(false);
    }
  }, [open]);

  async function run(
    action: "load" | "share" | "revoke" | "private" | "organization",
    task: (client: FactroveClient) => Promise<void>
  ) {
    if (busyRef.current || pending !== null) {
      return;
    }
    busyRef.current = true;
    setPending(action);
    setError(null);
    setAlreadyOff(false);
    const client = createWebClient();
    try {
      await task(client);
    } catch (caught) {
      setError(shareError(caught, artifactId, action));
      const nextAudience = action === "organization" ? await audienceAfterChange(client, caught) : undefined;
      if (nextAudience !== undefined) {
        onAudienceChange?.(nextAudience);
      }
    } finally {
      busyRef.current = false;
      setPending(null);
    }
  }

  function chooseAccess(next: AccessType) {
    if (next === accessType || (next === "org_shared" && !organization)) {
      return;
    }
    void run(next === "private" ? "private" : "organization", async (client) => {
      const { artifact } =
        next === "org_shared" && organization
          ? await client.shareArtifactWithOrganization(artifactId, organization.id)
          : await client.makeArtifactPrivate(artifactId);
      onAccessChange?.(artifact);
      if (next === "org_shared" && organization) {
        void shareResultMessage(client, artifact.organizationId, organization).then((message) => toast.success(message));
      } else {
        toastMadePrivate(artifact);
      }
      // The link may have been made or replaced on another page, so read the one that is live now.
      // The access change is already saved, so a failed read must not look like a failed change.
      if (artifact.shared) {
        try {
          onShareChange((await client.getArtifactShare(artifactId)).share);
        } catch {
          setError("Access was changed, but the public link could not be loaded. Close this panel and open it again.");
        }
      }
    });
  }

  function setPublicLink(on: boolean) {
    void run(on ? "share" : "revoke", async (client) => {
      const next = (await (on ? client.createArtifactShare(artifactId) : client.revokeArtifactShare(artifactId))).share;
      onShareChange(next);
      if (next.shared === on) {
        toast.success(on ? "Public link created" : "Public link revoked");
      }
    });
  }

  const status = (pending && statusText[pending]) ?? (alreadyOff ? "The public link was already turned off." : null);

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
              className={dense ? "h-8 border-control-line bg-white px-2.5 max-sm:size-8 max-sm:px-0" : undefined}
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
          onOpenAutoFocus={(event) => {
            // The current choice, not the first option's help button.
            const current = contentRef.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
            if (current) {
              event.preventDefault();
              current.focus({ preventScroll: true });
            }
          }}
          onEscapeKeyDown={(event) => {
            if (isSharePasswordField(event.target)) {
              event.preventDefault();
            }
          }}
        >
          <AccessOptions
            accessType={accessType}
            organizationName={accessType === "private" ? organization?.name ?? null : organizationName}
            organizationAvailable={accessType === "org_shared" || organization !== null}
            publicLink={share.shared}
            busy={pending !== null}
            onChoose={chooseAccess}
          />
          <PublicLinkSwitch share={share} busy={pending !== null} onChange={setPublicLink} />
          {share.shared ? (
            <SharePanelDetails
              artifactId={artifactId}
              share={share}
              pending={pending}
              setPending={setPending}
              onChange={(next) => {
                onShareChange(next);
                setError(null);
              }}
              onError={(caught) => setError(shareError(caught, artifactId, "password"))}
            />
          ) : null}
          {status ? (
            <p role="status" className="mt-2 text-sm text-muted-foreground">
              {status}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="mt-2 text-sm break-words text-destructive">
              {error}
            </p>
          ) : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// The panel at its tallest, with a public link or the password form, and its distance from the edges.
const PANEL_HEIGHT = 500;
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
    passwordProtected: next.passwordProtected,
    ...(next.shared && current.guessesLockedOut ? { guessesLockedOut: true } : {})
  };
}

function AccessOptions({
  accessType,
  organizationName,
  organizationAvailable,
  publicLink,
  busy,
  onChoose
}: {
  accessType: AccessType;
  organizationName: string | null;
  organizationAvailable: boolean;
  publicLink: boolean;
  busy: boolean;
  onChoose: (accessType: AccessType) => void;
}) {
  const labelId = useId();
  // One tooltip at a time.
  const [helpFor, setHelpFor] = useState<AccessType | null>(null);
  const members = organizationName ? <bdi>{organizationName}</bdi> : "your organization";
  const options = [
    {
      value: "private",
      icon: LockKeyhole,
      title: "Private",
      detail: publicLink ? "Only you, plus anyone with the public link" : "Only you",
      help: `Only you can open this when you are logged in to Factrove.${
        publicLink ? " Anyone with the public link can still open it. Turn the link off to stop that." : ""
      }`
    },
    {
      value: "org_shared",
      icon: Users,
      title: "Organization",
      detail: organizationAvailable ? <>Members of {members}</> : "You are not in an organization",
      help: <>People logged in to Factrove can open this if they are members of {members}.</>
    }
  ] as const;

  // Arrow keys only move focus. Choosing takes Space, Enter, or a click, so no key press shares by accident.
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
        Who can open this on Factrove
      </p>
      <div role="radiogroup" aria-labelledby={labelId} aria-busy={busy} className="mt-1.5 grid gap-1.5" onKeyDown={onKeyDown}>
        {options.map(({ value, icon: Icon, title, detail, help }) => {
          const checked = value === accessType;
          const disabled = busy || (value === "org_shared" && !organizationAvailable);
          const titleId = `${labelId}-${title}`;
          const detailId = `${titleId}-detail`;
          return (
            <div key={title} className="relative">
              <button
                type="button"
                role="radio"
                aria-checked={checked}
                aria-disabled={disabled || undefined}
                aria-labelledby={titleId}
                aria-describedby={detailId}
                tabIndex={checked ? 0 : -1}
                className={cn(
                  "flex w-full min-w-0 items-center gap-2.5 rounded-[10px] border bg-white px-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d aria-disabled:cursor-default aria-disabled:opacity-60",
                  checked ? "border-peri-d" : "cursor-pointer border-line hover:border-peri-d"
                )}
                onClick={() => {
                  if (!disabled) {
                    onChoose(value);
                  }
                }}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0 text-peri-d" />
                <span className="min-w-0 flex-1 pr-8">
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
              {/* Beside the radio, not in it, because a button cannot hold another one. */}
              <HelpTip
                label={`About ${title}`}
                open={helpFor === value}
                setOpen={(next) => setHelpFor((current) => (next ? value : current === value ? null : current))}
                className="absolute top-1/2 right-9 -translate-y-1/2"
              >
                {help}
              </HelpTip>
            </div>
          );
        })}
      </div>
    </>
  );
}

function HelpTip({
  label,
  open,
  setOpen,
  className,
  children
}: {
  label: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger asChild>
          <button
            type="button"
            aria-label={label}
            className={cn(
              "grid size-6 cursor-help place-items-center rounded-full text-muted-foreground hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-peri-d",
              className
            )}
            // Radix closes a tooltip on press. A tap has no hover, so a press opens it here.
            onPointerDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.preventDefault();
              setOpen(true);
            }}
          >
            <CircleHelp aria-hidden="true" className="size-4" />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side="top"
            sideOffset={4}
            collisionPadding={PANEL_MARGIN}
            className="z-[60] max-w-64 rounded-lg bg-ink px-3 py-2 text-xs leading-4 text-white"
          >
            {children}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function PublicLinkSwitch({ share, busy, onChange }: { share: ShareState; busy: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <div className="mt-3 flex items-center gap-2.5 border-t border-line pt-3">
      <Globe aria-hidden="true" className="ml-2.5 size-4 shrink-0 text-peri-d" />
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block cursor-pointer text-sm font-semibold">
          Public link
        </label>
        <p id={`${id}-detail`} className="text-xs text-muted-foreground">
          {share.passwordProtected
            ? "Anyone with the link and its password can open this, no account needed"
            : "Anyone with the link can open this, no account needed"}
        </p>
      </div>
      <Switch.Root
        id={id}
        checked={share.shared}
        aria-describedby={`${id}-detail`}
        // Not "disabled", which would drop keyboard focus while the change is saved.
        aria-disabled={busy || undefined}
        className="mr-2.5 inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-muted-foreground bg-white px-0.5 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d aria-disabled:cursor-default aria-disabled:opacity-60 data-[state=checked]:border-peri-d data-[state=checked]:bg-peri-d"
        onCheckedChange={(on) => {
          if (!busy) {
            onChange(on);
          }
        }}
      >
        <Switch.Thumb className="block size-4 rounded-full bg-muted-foreground data-[state=checked]:translate-x-[18px] data-[state=checked]:bg-white" />
      </Switch.Root>
    </div>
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
              ? "Turning this off ends this link and its password for good."
              : "Turning this off ends this link for good."}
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

function shareError(error: unknown, artifactId: string, action: NonNullable<Pending>): string {
  if (error instanceof FactroveApiError && error.status === 401) {
    window.location.assign(authPageHref("login", `/artifacts/${artifactId}`));
    return "Sign in to continue.";
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return action === "private" || action === "organization"
    ? "Access could not be changed."
    : "The public link could not be updated.";
}
