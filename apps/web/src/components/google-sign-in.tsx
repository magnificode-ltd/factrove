"use client";

import { useEffect, useState } from "react";
import { authClient } from "@/auth/client";
import { oauthErrorMessage } from "@/auth/oauth-errors";
import { Button } from "@/components/ui/button";

const START_FAILED = "Could not reach Google sign-in. Try again.";

export function OAuthErrorNotice({ code, passwordSignIn = true }: { code: string | null; passwordSignIn?: boolean }) {
  const message = oauthErrorMessage(code, passwordSignIn);
  if (!message) {
    return null;
  }
  return (
    <p role="alert" className="text-sm font-medium text-destructive">
      {message}
    </p>
  );
}

// next is a safe same-origin path. errorPath is the auth page that started this,
// so a failure returns there with the same return path. divider separates it from the email form.
export function GoogleSignIn({ next, errorPath, enabled, divider }: {
  next: string;
  errorPath: string;
  enabled: boolean;
  divider: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Coming back from Google with the browser's back button can restore this
    // page as it was left, with the button still pending.
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setPending(false);
      }
    };
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  if (!enabled) {
    return null;
  }

  async function start() {
    setPending(true);
    setError(null);
    // The redirect runs on the API host, so both return URLs are absolute.
    const origin = window.location.origin;
    const result = await authClient.signIn
      .social({
        provider: "google",
        callbackURL: `${origin}${next}`,
        errorCallbackURL: `${origin}${errorPath}`,
      })
      .catch(() => null);
    if (result === null || result.error) {
      setPending(false);
      setError(result?.error?.status === 429 ? "Too many requests. Please try again in a minute." : START_FAILED);
    }
  }

  return (
    <div className="grid gap-4">
      {divider ? (
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
          <span aria-hidden="true" className="h-px flex-1 bg-border" />
          or
          <span aria-hidden="true" className="h-px flex-1 bg-border" />
        </div>
      ) : null}
      <Button
        type="button"
        variant="outline"
        className="h-11 w-full gap-3 bg-white"
        disabled={pending}
        onClick={() => void start()}
      >
        <GoogleLogo />
        {pending ? "Opening Google…" : "Continue with Google"}
      </Button>
      {error ? (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Shown only when neither the server nor the browser could read the sign-in options.
export function SignInOptionsUnavailable() {
  return (
    <p role="status" className="text-sm text-muted-foreground">
      Could not load every sign-in option.{" "}
      <button
        type="button"
        className="font-semibold text-foreground underline-offset-4 hover:underline"
        onClick={() => window.location.reload()}
      >
        Try again
      </button>
    </p>
  );
}

// Google's "G" mark in its own colors, as its branding guidelines require.
function GoogleLogo() {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 48 48" className="size-[18px]">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
