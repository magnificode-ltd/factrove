"use client";

import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { accessLabel } from "@/format";
import type { AccessType } from "@factrove/contracts";
import { cn } from "@/lib/utils";

/**
 * Who can open the artifact right now. With `sharing` it is a button that opens the sharing popover.
 * The id is a focus target after sharing with the organization.
 */
export function AccessBadge({
  artifactId,
  accessType,
  shared,
  sharing,
  variant,
  className
}: {
  artifactId: string;
  accessType: AccessType;
  shared: boolean;
  sharing?: { opener: HTMLElement | null; onOpenerChange: (opener: HTMLElement | null) => void };
  /** Renders through the library row's Badge. The viewer styles the element itself. */
  variant?: "default" | "secondary";
  className: string;
}) {
  const label = shared ? "Public" : accessLabel(accessType);
  const common = {
    id: `artifact-access-${artifactId}`,
    "data-testid": "artifact-access",
    "data-access": accessType,
    "data-public": shared ? "true" : "false",
    "aria-live": "polite" as const
  };
  const element = !sharing ? (
    <span {...common} tabIndex={-1} className={variant ? undefined : className}>
      {label}
    </span>
  ) : (
    <button
      {...common}
      type="button"
      className={cn(variant ? undefined : className, "pointer-events-auto relative z-10 cursor-pointer gap-0.5 underline-offset-2 hover:underline")}
      aria-label={`${label}. Change who can open this`}
      aria-expanded={sharing.opener !== null}
      aria-controls={`public-link-${artifactId}`}
      data-share-opener={artifactId}
      onClick={(event) => sharing.onOpenerChange(sharing.opener ? null : event.currentTarget)}
    >
      <span>{label}</span>
      <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
    </button>
  );
  return variant ? (
    <Badge asChild variant={variant} className={className}>
      {element}
    </Badge>
  ) : (
    element
  );
}
