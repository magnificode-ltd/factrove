import type { StoredFormat } from "@factrove/contracts";
import { Badge } from "@/components/ui/badge";
import { artifactStoredFormat, storedFormatLabel } from "@/format";

export function FormatBadge({
  artifact
}: {
  artifact: { storedFormat?: StoredFormat | null; mimeType?: string | null };
}) {
  const format = artifactStoredFormat(artifact);
  return (
    <Badge
      variant="outline"
      data-testid="artifact-format"
      data-format={format}
      title={format === "markdown" ? "Stored as Markdown" : "Stored as HTML"}
      className="ft-format"
    >
      {storedFormatLabel(artifact)}
    </Badge>
  );
}
