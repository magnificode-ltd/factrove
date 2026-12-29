import { Badge } from "@/components/ui/badge";

const viewerProjectBadgeClass =
  "inline-flex h-5 shrink-0 items-center rounded-md bg-lilac px-1.5 text-xs font-medium text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-peri-d";

export function ProjectBadge({
  projectId,
  projectName,
  variant,
  className
}: {
  projectId: string | null | undefined;
  projectName?: string | null;
  /** Renders through the library row's Badge. The viewer styles the element itself. */
  variant?: "outline" | "secondary";
  className?: string;
}) {
  if (!projectId) {
    return null;
  }
  const label = projectName ?? projectId.slice(0, 8);
  const title = projectName ? `Project: ${projectName}` : projectId;
  return variant ? (
    <Badge
      variant={variant}
      className={className ?? "ft-project"}
      data-testid="artifact-project"
      data-project={projectId}
      title={title}
    >
      {label}
    </Badge>
  ) : (
    <span className={className ?? viewerProjectBadgeClass} data-testid="artifact-project" data-project={projectId} title={title}>
      {label}
    </span>
  );
}
