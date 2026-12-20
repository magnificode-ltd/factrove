import type { CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

const cardSpacing = { "--card-spacing": "2rem" } as CSSProperties;

export const signedInArtifactNotFound = {
  heading: "Artifact not found",
  body: "This artifact may have been deleted, or it may belong to an organization you're not signed in to.",
  statusLine: "artifact not found",
  libraryHref: "/",
  libraryLabel: "Back to library"
} as const;

export const publicShareNotFound = {
  heading: "This link isn't available",
  body: "The link may be wrong, or the owner may have stopped sharing or deleted the artifact.",
  statusLine: "link unavailable"
} as const;

export function NotFoundNotice({
  heading,
  body,
  statusLine,
  action
}: {
  heading: string;
  body: string;
  statusLine: string;
  action?: { href: string; label: string };
}) {
  return (
    <div className="flex h-full min-h-0 justify-center overflow-y-auto bg-background px-5 py-10 sm:px-8">
      <Card
        data-testid="not-found-notice"
        className="ft-vault-card my-auto w-full max-w-md overflow-visible bg-white"
        style={cardSpacing}
      >
        <CardContent className="flex flex-col items-center text-center">
          <div className="ft-term w-full text-left" aria-hidden="true">
            <p className="px-4 py-4 font-mono text-sm">
              <span className="text-peri">$ </span>
              factrove open
              <span className="mt-2 block text-[var(--term-miss)]">{statusLine}</span>
            </p>
          </div>
          <h1 className="ft-title mt-6 text-3xl text-balance sm:text-4xl">{heading}</h1>
          <p role="status" className="mt-3 max-w-sm text-base leading-relaxed text-balance text-muted-foreground">
            {body}
          </p>
          {action ? (
            <Button asChild className="mt-8 h-12 w-full text-base">
              <a href={action.href}>{action.label}</a>
            </Button>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
