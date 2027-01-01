"use client";

import { useState } from "react";
import { Tooltip } from "radix-ui";
import type { AccessType } from "@factrove/contracts";
import { Badge } from "@/components/ui/badge";
import { accessLabel } from "@/format";
import { cn } from "@/lib/utils";

/**
 * Who can open the artifact right now, as text. The id is a focus target after the
 * organization access changes. A private artifact says who can open it in a tooltip.
 */
export function AccessBadge({
  artifactId,
  accessType,
  shared,
  passwordProtected,
  variant,
  className
}: {
  artifactId: string;
  accessType: AccessType;
  shared: boolean;
  /** Whether the public link asks for a password. Ignored while there is no link. */
  passwordProtected: boolean;
  /** Renders through the library row's Badge. The viewer styles the element itself. */
  variant?: "default" | "secondary";
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const help = accessType === "private" ? privateHelp(shared, passwordProtected) : null;
  // With nothing to say, a hover or focus must not stay pending and show up once the artifact is private.
  if (open && help === null) setOpen(false);
  // Above the row link, so the pointer reaches the badge. The dotted underline says there is help to read.
  const classes = cn(className, help && "pointer-events-auto relative z-10 cursor-help underline decoration-dotted decoration-1 underline-offset-[3px]");
  const element = (
    <span
      id={`artifact-access-${artifactId}`}
      tabIndex={help ? 0 : -1}
      data-testid="artifact-access"
      data-access={accessType}
      data-public={shared ? "true" : "false"}
      aria-live="polite"
      className={variant ? undefined : classes}
      // Keyboard focus opens the tooltip. Focus moved here after a mouse-made access change does not.
      onFocus={(event) => {
        if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
      }}
      // Radix closes a tooltip on press. A tap has no hover, so a press opens it here.
      onPointerDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        setOpen(true);
      }}
    >
      {shared ? publicLinkLabel(accessType, passwordProtected) : accessLabel(accessType)}
    </span>
  );
  // The wrapper stays when there is no help, so a change never remounts the badge and drops its focus.
  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger asChild>
          {variant ? (
            <Badge asChild variant={variant} className={classes}>
              {element}
            </Badge>
          ) : (
            element
          )}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side="top"
            sideOffset={4}
            collisionPadding={8}
            className="z-[60] max-w-64 rounded-lg bg-ink px-3 py-2 text-xs leading-4 text-white"
          >
            {help}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function privateHelp(shared: boolean, passwordProtected: boolean): string {
  if (!shared) return "Only you can open this artifact.";
  return `People in your organization can't open this artifact with their Factrove login. Only you or anyone with the direct link${passwordProtected ? " and its password" : ""} can open it.`;
}

/** An organization-shared artifact keeps naming the organization, because its members can open it too. */
function publicLinkLabel(accessType: AccessType, passwordProtected: boolean): string {
  if (accessType === "private") return passwordProtected ? "Public password protected link" : "Public link";
  return passwordProtected ? "Organization + password link" : "Organization + public link";
}
