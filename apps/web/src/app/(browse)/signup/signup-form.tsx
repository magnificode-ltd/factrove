"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { AuthField } from "@/components/auth-field";
import { AuthScreen } from "@/components/auth-screen";
import { GoogleSignIn, OAuthErrorNotice, SignInOptionsUnavailable } from "@/components/google-sign-in";
import { TurnstileWidget } from "@/components/turnstile-widget";
import { Button } from "@/components/ui/button";
import { AUTH_PASSWORD_MAX_LENGTH, AUTH_PASSWORD_MIN_LENGTH, invitationEmailSchema } from "@factrove/contracts";
import { authClient } from "@/auth/client";
import { parseAuthError, type AuthError, type AuthFieldErrors, type ParsedAuthError } from "@/auth/form-errors";
import { invitationReturnPath, forgetInvitationReturn, rememberInvitationReturn, authPageHref, safeNextPath } from "@/auth/return-path";
import { useSignInOptions } from "@/auth/sign-in-options-context";

const CAPTCHA_FAILED_MESSAGE = "Complete the check and try again.";
const CAPTCHA_UNAVAILABLE_MESSAGE = "The signup check could not be completed. Try again.";

export function SignupForm({ siteKey }: { siteKey?: string }) {
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const inviteNext = invitationReturnPath(next);
  const invited = invitationEmailSchema.safeParse(params.get("email") ?? "");
  const emailDefault = invited.success ? invited.data : "";
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const { options, failed } = useSignInOptions();
  const passwordSignIn = options?.password !== false;

  useEffect(() => {
    if (inviteNext) {
      rememberInvitationReturn(inviteNext);
      return;
    }
    forgetInvitationReturn();
  }, [inviteNext]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const clientErrors: AuthFieldErrors = {};
    if (name.length === 0) {
      clientErrors.name = "Enter a name.";
    }
    if (!email.includes("@") || email.startsWith("@") || email.endsWith("@") || /\s/.test(email)) {
      clientErrors.email = "Enter a valid email address.";
    }
    if (password.length < AUTH_PASSWORD_MIN_LENGTH) {
      clientErrors.password = `Use at least ${AUTH_PASSWORD_MIN_LENGTH} characters.`;
    } else if (password.length > AUTH_PASSWORD_MAX_LENGTH) {
      clientErrors.password = `Use at most ${AUTH_PASSWORD_MAX_LENGTH} characters.`;
    }
    setError(null);
    setFieldErrors(clientErrors);
    if (Object.keys(clientErrors).length > 0) {
      return;
    }
    if (siteKey && !token) {
      setError(CAPTCHA_FAILED_MESSAGE);
      return;
    }
    setPending(true);
    const result = await authClient.signUp.email({
      name,
      email,
      password,
      ...(inviteNext ? { callbackURL: inviteNext } : {}),
      ...(siteKey && token ? { turnstileToken: token } : {}),
    }).catch(() => null);
    if (result === null) {
      setPending(false);
      setError("Could not create the account. Try again.");
      if (siteKey) {
        setResetKey((value) => value + 1);
      }
      return;
    }
    if (result.error) {
      setPending(false);
      const failure = signupFailure(result.error);
      setFieldErrors(failure.fields);
      setError(failure.form);
      if (siteKey) {
        setResetKey((value) => value + 1);
      }
      return;
    }
    window.location.assign(next);
  }

  return (
    <AuthScreen
      title="Create account"
      lede="A library for the pages you and your agents keep."
      footer={
        <>
          Already have an account?{" "}
          <a className="font-semibold text-foreground underline-offset-4 hover:underline" href={authPageHref("login", next)}>
            Sign in
          </a>
        </>
      }
    >
      <OAuthErrorNotice code={params.get("error")} passwordSignIn={passwordSignIn} />
      {passwordSignIn ? <form className="grid gap-5" onSubmit={onSubmit} noValidate>
        <AuthField id="name" name="name" label="Name" autoComplete="name" required error={fieldErrors.name} />
        <AuthField
          id="email"
          name="email"
          label="Email"
          type="email"
          autoComplete="email"
          required
          defaultValue={emailDefault}
          error={fieldErrors.email}
        />
        <AuthField
          id="password"
          name="password"
          label="Password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          required
          error={fieldErrors.password}
        />
        {siteKey ? (
          <TurnstileWidget
            siteKey={siteKey}
            resetKey={resetKey}
            onToken={setToken}
            onError={() => setError(CAPTCHA_UNAVAILABLE_MESSAGE)}
          />
        ) : null}
        {error ? (
          <p role="alert" className="text-sm font-medium text-destructive">
            {error}
          </p>
        ) : null}
        <Button className="h-11" type="submit" disabled={pending}>
          Create account
        </Button>
      </form> : null}
      <GoogleSignIn
        next={next}
        errorPath={signupErrorPath(next, emailDefault)}
        enabled={options?.google === true}
        divider={passwordSignIn}
      />
      {failed ? <SignInOptionsUnavailable /> : null}
    </AuthScreen>
  );
}

// Keeps the invited address filled in when Google sends the person back.
function signupErrorPath(next: string, email: string): string {
  const path = authPageHref("signup", next);
  if (!email) {
    return path;
  }
  return `${path}${path.includes("?") ? "&" : "?"}email=${encodeURIComponent(email)}`;
}

function signupFailure(error: AuthError): ParsedAuthError {
  if (error.code === "CAPTCHA_FAILED") {
    return { fields: {}, form: CAPTCHA_FAILED_MESSAGE };
  }
  if (error.code === "CAPTCHA_UNAVAILABLE") {
    return { fields: {}, form: CAPTCHA_UNAVAILABLE_MESSAGE };
  }
  const parsed = parseAuthError(error, { fields: ["name", "email", "password"] });
  if (Object.keys(parsed.fields).length === 0 && parsed.form === null) {
    return { fields: {}, form: "Could not create the account." };
  }
  return parsed;
}
