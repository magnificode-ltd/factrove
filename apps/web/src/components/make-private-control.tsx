"use client";

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { LockKeyhole } from "lucide-react";
import { toast } from "sonner";
import { FactroveApiError } from "@factrove/api-client";
import type { ArtifactDto } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { ConfirmDialog, focusEnabled } from "@/components/confirm-dialog";

export type MakePrivateHandle = {
  open: (returnFocus?: HTMLButtonElement | null) => void;
};

/** Says so when a public link still opens the artifact. */
export function toastMadePrivate(artifact: Pick<ArtifactDto, "shared">) {
  if (artifact.shared) {
    toast.success("Made private", { description: "The public link still works." });
  } else {
    toast.success("Made private");
  }
}

/** The confirmation behind the "Make private" menu item. */
export function MakePrivateControl({
  artifactId,
  organizationName,
  shared,
  passwordProtected,
  onMadePrivate,
  ref
}: {
  artifactId: string;
  organizationName: string | null;
  shared: boolean;
  passwordProtected: boolean;
  onMadePrivate: (artifact: ArtifactDto) => void;
  ref?: Ref<MakePrivateHandle>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusAccessOnCloseRef = useRef(false);

  useEffect(() => {
    if (open) {
      return;
    }
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    focusEnabled(target);
  }, [open]);

  useImperativeHandle(ref, () => ({
    open(returnFocus) {
      triggerRef.current = returnFocus ?? triggerRef.current;
      setError(null);
      setOpen(true);
    }
  }));

  function close() {
    returnFocusRef.current = triggerRef.current;
    setOpen(false);
    setError(null);
  }

  async function confirm() {
    if (pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    confirmRef.current?.focus();
    try {
      const envelope = await createWebClient().makeArtifactPrivate(artifactId);
      focusAccessOnCloseRef.current = true;
      toastMadePrivate(envelope.artifact);
      setOpen(false);
      onMadePrivate(envelope.artifact);
    } catch (caught) {
      setError(makePrivateError(caught, artifactId));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  if (!open) {
    return null;
  }
  const members = organizationName ? <bdi>{organizationName}</bdi> : "your organization";
  return (
    <ConfirmDialog
      id={`make-private-${artifactId}`}
      testId="make-private-dialog"
      title="Make private"
      description={
        <>
          Members of {members} will no longer be able to open it.
          {shared
            ? passwordProtected
              ? " Its public link stays on, so anyone with the link and its password can still open it. You can turn the link off in Share."
              : " Its public link stays on, so anyone with the link can still open it. You can turn the link off in Share."
            : null}
        </>
      }
      error={error}
      pending={pending}
      confirmChildren={
        <>
          <LockKeyhole aria-hidden="true" />
          {pending ? "Making private…" : "Make private"}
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
  );
}

function makePrivateError(error: unknown, artifactId: string): string {
  if (error instanceof FactroveApiError && error.status === 401) {
    window.location.assign(authPageHref("login", `/artifacts/${artifactId}`));
    return "Sign in to continue.";
  }
  if (error instanceof FactroveApiError && error.message.trim().length > 0) {
    return error.message;
  }
  return "The artifact could not be made private.";
}
