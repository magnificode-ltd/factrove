import type { AccessType } from "@factrove/contracts";
import { Badge } from "@/components/ui/badge";
import { accessLabel } from "@/format";

/**
 * Who can open the artifact right now, as text. The id is a focus target after the
 * organization access changes.
 */
export function AccessBadge({
  artifactId,
  accessType,
  shared,
  variant,
  className
}: {
  artifactId: string;
  accessType: AccessType;
  shared: boolean;
  /** Renders through the library row's Badge. The viewer styles the element itself. */
  variant?: "default" | "secondary";
  className: string;
}) {
  const element = (
    <span
      id={`artifact-access-${artifactId}`}
      tabIndex={-1}
      data-testid="artifact-access"
      data-access={accessType}
      data-public={shared ? "true" : "false"}
      aria-live="polite"
      className={variant ? undefined : className}
    >
      {shared ? `${accessType === "private" ? "Private" : "Organization"} + public link` : accessLabel(accessType)}
    </span>
  );
  return variant ? (
    <Badge asChild variant={variant} className={className}>
      {element}
    </Badge>
  ) : (
    element
  );
}
