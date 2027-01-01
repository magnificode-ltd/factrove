"use client";

import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";

/**
 * A modal confirmation. The page behind it is inert, focus starts on Cancel and stays inside, and
 * Escape cancels unless cancellation is blocked while pending. The confirm button stays focusable
 * while the request is pending.
 */
export function ConfirmDialog({
  id,
  testId,
  title,
  description,
  children,
  error,
  confirmChildren,
  pending,
  pendingBlocksCancel = false,
  scrollable = false,
  onCancel,
  onConfirm,
  onClosed,
  dialogRef,
  cancelRef,
  confirmRef
}: {
  id: string;
  testId: string;
  title: ReactNode;
  description: ReactNode;
  /** Block content, such as a list, under the description. */
  children?: ReactNode;
  error: string | null;
  confirmChildren: ReactNode;
  pending: boolean;
  pendingBlocksCancel?: boolean;
  scrollable?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  /** Runs after the page is interactive again, including when the caller unmounts the dialog. */
  onClosed: () => void;
  dialogRef: RefObject<HTMLDivElement | null>;
  cancelRef: Ref<HTMLButtonElement> & RefObject<HTMLButtonElement | null>;
  confirmRef: Ref<HTMLButtonElement> & RefObject<HTMLButtonElement | null>;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onCancel, onClosed, cancelBlocked: false });
  handlers.current = {
    onCancel,
    onClosed,
    cancelBlocked: pendingBlocksCancel && pending,
  };
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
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
    cancelRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      if (handlers.current.cancelBlocked) {
        return;
      }
      handlers.current.onCancel();
    };
    const onFocusIn = (event: FocusEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      if (event.target instanceof Node && dialog.contains(event.target)) {
        return;
      }
      if (!focusEnabled(confirmRef.current)) {
        focusEnabled(cancelRef.current);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      for (const element of background) {
        element.inert = false;
      }
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      if (overlay !== null && !overlay.isConnected) {
        handlers.current.onClosed();
      }
    };
  }, [cancelRef, confirmRef, dialogRef]);

  function trapTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") {
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const focusable = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled])")];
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

  return createPortal(
    <div
      ref={overlayRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[color-mix(in_srgb,var(--ink)_32%,transparent)] p-4"
    >
      <div
        ref={dialogRef}
        id={id}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid={testId}
        className={`${scrollable ? "max-h-[min(40rem,calc(100dvh-2rem))] overflow-y-auto" : "overflow-hidden"} w-full max-w-md rounded-[14px] border border-border bg-white p-5 shadow-[0_24px_48px_-24px_color-mix(in_srgb,var(--peri-d)_60%,transparent)]`}
        onKeyDown={trapTab}
      >
        <h2 id={titleId} className="break-words text-lg font-extrabold tracking-tight text-ink">
          {title}
        </h2>
        <p id={descriptionId} className="mt-2 break-words text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
        {children}
        {error ? (
          <p role="alert" className="mt-3 break-words text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} type="button" variant="outline" className="h-10 max-w-full bg-white" disabled={pendingBlocksCancel && pending} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            ref={confirmRef}
            type="button"
            className="h-auto min-h-10 max-w-full min-w-0 shrink whitespace-normal px-3"
            aria-busy={pending}
            aria-disabled={pending || undefined}
            onClick={onConfirm}
          >
            {confirmChildren}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function focusEnabled(element: HTMLElement | null | undefined): boolean {
  if (!element?.isConnected || element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true") {
    return false;
  }
  element.focus();
  return document.activeElement === element;
}
