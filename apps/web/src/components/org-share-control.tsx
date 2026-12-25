"use client";

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Users } from "lucide-react";
import { toast } from "sonner";
import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import type { ArtifactDto, ContextEnvelope } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { ConfirmDialog, focusEnabled } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type Audience = NonNullable<ContextEnvelope["organization"]>;

export type OrgShareHandle = {
  open: (returnFocus?: HTMLButtonElement | null) => void;
};

export function OrgShareControl({
  artifactId,
  organizationId,
  organizationName,
  compact = false,
  button = true,
  onShared,
  onAudienceChange,
  client,
  ref
}: {
  artifactId: string;
  organizationId: string;
  organizationName: string;
  compact?: boolean;
  button?: boolean;
  onShared: (artifact: ArtifactDto) => void;
  onAudienceChange?: (organization: ContextEnvelope["organization"]) => void;
  client?: FactroveClient;
  ref?: Ref<OrgShareHandle>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [audience, setAudience] = useState<Audience>({ id: organizationId, name: organizationName });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusAccessOnCloseRef = useRef(false);
  const dialogId = `share-with-org-${artifactId}`;

  useEffect(() => {
    setAudience({ id: organizationId, name: organizationName });
  }, [organizationId, organizationName]);

  useEffect(() => {
    if (open) {
      return;
    }
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    focusEnabled(target);
  }, [open]);

  function close() {
    returnFocusRef.current = triggerRef.current;
    setOpen(false);
    setError(null);
  }

  async function confirm() {
    if (pendingRef.current) {
      return;
    }
    const confirmed = audience;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    confirmRef.current?.focus();
    const api = client ?? createWebClient();
    let succeeded = false;
    try {
      const envelope = await api.shareArtifactWithOrganization(artifactId, confirmed.id);
      focusAccessOnCloseRef.current = true;
      onShared(envelope.artifact);
      toast.success(await shareResultMessage(api, envelope.artifact.organizationId, confirmed));
      succeeded = true;
      setOpen(false);
    } catch (caught) {
      const nextAudience = await audienceAfterChange(api, caught);
      if (nextAudience !== undefined) {
        if (nextAudience === null) {
          onAudienceChange?.(null);
          setOpen(false);
        } else {
          setAudience(nextAudience);
          onAudienceChange?.(nextAudience);
          setError(caught instanceof FactroveApiError ? caught.message : null);
        }
      } else {
        setError(shareWithOrganizationError(caught, artifactId));
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
      const access = document.getElementById(`artifact-access-${artifactId}`);
      requestAnimationFrame(() => {
        if (succeeded) {
          return;
        }
        if (dialogRef.current?.isConnected) {
          if (!focusEnabled(confirmRef.current)) {
            focusEnabled(cancelRef.current);
          }
          return;
        }
        if (!focusEnabled(access)) {
          focusEnabled(triggerRef.current);
        }
      });
    }
  }

  function openDialog(returnFocus?: HTMLButtonElement | null) {
    if (returnFocus) {
      triggerRef.current = returnFocus;
    }
    setError(null);
    setAudience({ id: organizationId, name: organizationName });
    setOpen(true);
  }

  useImperativeHandle(ref, () => ({
    open(returnFocus) {
      openDialog(returnFocus);
    }
  }));

  const label = `Share with ${audience.name}`;
  const dialog = open ? (
    <ConfirmDialog
      id={dialogId}
      testId="org-share-dialog"
      title={
        <>
          Share with <bdi>{audience.name}</bdi>
        </>
      }
      description={
        <>
          Members of <bdi>{audience.name}</bdi> will be able to view this artifact. You can make it private again later.
        </>
      }
      error={error}
      pending={pending}
      confirmChildren={
        <>
          <Users aria-hidden="true" />
          <span className="min-w-0 truncate">{pending ? "Sharing…" : <>Share with <bdi>{audience.name}</bdi></>}</span>
        </>
      }
      onCancel={close}
      onConfirm={() => void confirm()}
      onClosed={() => {
        if (focusAccessOnCloseRef.current) {
          focusAccessOnCloseRef.current = false;
          focusEnabled(document.getElementById(`artifact-access-${artifactId}`));
        }
      }}
      dialogRef={dialogRef}
      cancelRef={cancelRef}
      confirmRef={confirmRef}
    />
  ) : null;

  return (
    <>
      {button ? (
        <Button
          ref={triggerRef}
          type="button"
          variant="outline"
          className={cn(
            "h-auto max-w-full min-w-0 shrink whitespace-normal bg-white px-3",
            compact ? "min-h-8" : "min-h-10"
          )}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={dialogId}
          data-testid="org-share-trigger"
          title={isolate(label)}
          onClick={() => openDialog()}
        >
          <Users aria-hidden="true" />
          <span className="min-w-0 truncate">
            Share with <bdi>{organizationName}</bdi>
          </span>
        </Button>
      ) : null}
      {dialog}
    </>
  );
}

function isolate(value: string): string {
  return `\u2068${value}\u2069`;
}

export async function shareResultMessage(
  client: FactroveClient,
  organizationId: string | null,
  confirmed: Audience
): Promise<string> {
  const storedName = await knownOrganizationName(client, organizationId);
  if (organizationId === confirmed.id) {
    return `Shared with ${isolate(storedName ?? confirmed.name)}`;
  }
  if (storedName) {
    return `Already shared with ${isolate(storedName)}`;
  }
  return "Already shared with another organization";
}

async function knownOrganizationName(client: FactroveClient, organizationId: string | null): Promise<string | null> {
  if (!organizationId) {
    return null;
  }
  try {
    const context = await client.getContext();
    if (context.organization && context.organization.id === organizationId) {
      return context.organization.name;
    }
  } catch {
    // The stored organization name is used only when this context identifies it.
  }
  return null;
}

export async function audienceAfterChange(
  client: FactroveClient,
  error: unknown
): Promise<ContextEnvelope["organization"] | undefined> {
  if (!(error instanceof FactroveApiError) || error.code !== "ORGANIZATION_CHANGED") {
    return undefined;
  }
  try {
    const context = await client.getContext();
    return context.organization;
  } catch {
    return undefined;
  }
}

function shareWithOrganizationError(error: unknown, artifactId: string): string {
  if (error instanceof FactroveApiError && error.status === 401) {
    window.location.assign(authPageHref("login", `/artifacts/${artifactId}`));
    return "Sign in to continue.";
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return "The artifact could not be shared with the organization.";
}
