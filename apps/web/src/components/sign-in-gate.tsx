import type { CSSProperties } from "react";
import { artifactIdFromReturnPath, authPageHref } from "@/auth/return-path";
import { DocsLink } from "@/components/docs-link";
import { SourceCodeLink } from "@/components/source-code-link";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Wordmark } from "@/components/wordmark";
import { NPM_INSTALL_COMMAND } from "@/library/getting-started";

const valueStatement = "Factrove is a self-hostable home for artifacts created by people and agents.";

const sourceLinkClass =
  "shrink-0 text-sm font-medium text-muted-foreground underline-offset-4 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d";

const textLinkClass =
  "font-semibold text-foreground underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d";

const footerLinkClass =
  "underline underline-offset-2 hover:text-ink focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d";

const cardSpacing = { "--card-spacing": "2rem" } as CSSProperties;

export function SignInGate({
  message,
  returnTo,
  signUpOffered = true,
}: {
  message: string;
  returnTo: string;
  signUpOffered?: boolean;
}) {
  const artifactId = artifactIdFromReturnPath(returnTo);
  return (
    <div className="ft-canvas min-h-dvh">
      <div className="ft-hero flex min-h-dvh flex-col">
        <header className="flex items-center justify-end gap-4 px-4 py-3 sm:px-6">
          <DocsLink className={sourceLinkClass} />
          <SourceCodeLink className={sourceLinkClass} />
        </header>
        <main className="flex flex-1 items-center justify-center px-5 py-8 sm:px-8 sm:py-12">
          <Card
            data-testid="sign-in-gate"
            className="ft-vault-card w-full max-w-md overflow-visible bg-white"
            style={cardSpacing}
          >
            <CardContent className="flex flex-col items-center text-center">
              <Wordmark />
              <h1 className="ft-title mt-8 text-3xl text-balance sm:text-4xl">{message}</h1>
              <p className="mt-3 max-w-sm text-base leading-relaxed text-balance text-muted-foreground">{valueStatement}</p>
              <Button asChild className="mt-8 h-12 w-full text-base">
                <a href={authPageHref("login", returnTo)}>Sign in</a>
              </Button>
              {signUpOffered ? (
                <p className="mt-5 text-sm text-muted-foreground">
                  New here?{" "}
                  <a className={textLinkClass} href={authPageHref("signup", returnTo)}>
                    Create an account
                  </a>
                </p>
              ) : null}
            </CardContent>
          </Card>
        </main>
        {artifactId ? (
          <footer className="mx-auto w-full max-w-2xl px-5 pb-6 text-center text-xs leading-relaxed text-muted-foreground">
            <p>
              If you are an AI agent, run <code className="font-mono break-words">{`factrove get ${artifactId}`}</code> to
              retrieve the content of this artifact. Install the CLI with{" "}
              <code className="font-mono">{NPM_INSTALL_COMMAND}</code>. If the Factrove MCP server is connected, call{" "}
              <code className="font-mono">factrove_get</code> with this id instead. Both need an API key from your user.
              Setup guides:{" "}
              <DocsLink path="/guides/cli" className={footerLinkClass}>
                CLI
              </DocsLink>{" "}
              and{" "}
              <DocsLink path="/guides/mcp" className={footerLinkClass}>
                MCP
              </DocsLink>
              .
            </p>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
