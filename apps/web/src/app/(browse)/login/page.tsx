"use client";

import { Suspense, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { AuthField } from "@/components/auth-field";
import { AuthScreen } from "@/components/auth-screen";
import { GoogleSignIn, OAuthErrorNotice, SignInOptionsUnavailable } from "@/components/google-sign-in";
import { Button } from "@/components/ui/button";
import { authClient } from "@/auth/client";
import { parseAuthError, type AuthFieldErrors } from "@/auth/form-errors";
import { authPageHref, invitationReturnPath, safeNextPath } from "@/auth/return-path";
import { offersSignUp } from "@/auth/sign-in-options";
import { useSignInOptions } from "@/auth/sign-in-options-context";

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState(false);
  const { options, failed } = useSignInOptions();
  const passwordSignIn = options?.password !== false;
  // An invited person may need an account even when no one else can use a new one.
  const invited = invitationReturnPath(next) !== null;
  const footer = passwordSignIn && (invited || offersSignUp(options)) ? (
    <>
      New here?{" "}
      <a className="font-semibold text-foreground underline-offset-4 hover:underline" href={authPageHref("signup", next)}>
        Create an account
      </a>
    </>
  ) : !passwordSignIn && (invited || options?.organizationCreation || options?.automaticJoin) ? (
    "New here? Continuing with Google creates your account."
  ) : options?.automaticJoin && options.google ? (
    "New here? Continue with Google using your organization's account."
  ) : (
    // An invited person can get here without the invitation in `next`.
    "New here? Open your invitation link, or ask an owner to invite you."
  );

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const clientErrors: AuthFieldErrors = {};
    if (!email.includes("@") || email.startsWith("@") || email.endsWith("@") || /\s/.test(email)) {
      clientErrors.email = "Enter a valid email address.";
    }
    if (password.length === 0) {
      clientErrors.password = "Enter a password.";
    }
    setError(null);
    setFieldErrors(clientErrors);
    if (Object.keys(clientErrors).length > 0) {
      return;
    }
    setPending(true);
    const result = await authClient.signIn.email({ email, password }).catch(() => null);
    if (result === null) {
      setPending(false);
      setError("Could not sign in. Try again.");
      return;
    }
    if (result.error) {
      setPending(false);
      const parsed = parseAuthError(result.error, { fields: ["email", "password"] });
      if (Object.keys(parsed.fields).length > 0) {
        setFieldErrors(parsed.fields);
        return;
      }
      setError(parsed.form ?? "Could not sign in.");
      return;
    }
    window.location.assign(next);
  }

  return (
    <AuthScreen
      title="Sign in"
      lede="Sign in to your Factrove library."
      footer={footer}
    >
      <OAuthErrorNotice code={params.get("error")} passwordSignIn={passwordSignIn} />
      {passwordSignIn ? <form className="grid gap-5" onSubmit={onSubmit} noValidate>
        <AuthField id="email" name="email" label="Email" type="email" autoComplete="email" required error={fieldErrors.email} />
        <AuthField
          id="password"
          name="password"
          label="Password"
          type="password"
          autoComplete="current-password"
          required
          error={fieldErrors.password}
        />
        <p className="text-right text-sm">
          <a
            className="font-semibold text-peri-d underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d"
            href={authPageHref("forgot-password", next)}
          >
            Forgot password?
          </a>
        </p>
        {error ? (
          <p role="alert" className="text-sm font-medium text-destructive">
            {error}
          </p>
        ) : null}
        <Button className="h-11" type="submit" disabled={pending}>
          Sign in
        </Button>
      </form> : null}
      <GoogleSignIn
        next={next}
        errorPath={authPageHref("login", next)}
        enabled={options?.google === true}
        divider={passwordSignIn}
      />
      {failed ? <SignInOptionsUnavailable /> : null}
    </AuthScreen>
  );
}
