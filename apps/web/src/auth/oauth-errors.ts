// Better Auth returns a failed Google sign-in as ?error=<code>. Only these fixed
// messages are shown. The query text is never rendered.
const MESSAGES: Readonly<Record<string, string>> = {
  account_not_linked:
    "An account already uses that email address. Sign in with your password, or use Forgot password to set one. Confirm the address, then you can continue with Google.",
  domain_not_allowed:
    "That Google account's domain is not allowed here. Continue with the Google account your organization gave you.",
  email_not_verified:
    "Google has not verified that email address. Verify it with Google, or create an account with email and password.",
  email_not_found: "Google did not share an email address. Use another Google account, or sign in with email.",
  state_mismatch: "That Google sign-in expired or was started in another browser. Try again.",
  state_not_found: "That Google sign-in expired or was started in another browser. Try again.",
};

// With passwords off, none of these may point at a password or an email sign-in.
const WITHOUT_PASSWORD: Readonly<Record<string, string>> = {
  account_not_linked:
    "An account already uses that email address, and the address is not confirmed, so Google cannot be connected to it. If you are still signed in on another browser, use Resend on the verify notice there and open the link. Otherwise ask the person who runs this server.",
  email_not_verified: "Google has not verified that email address. Verify it with Google, then try again.",
  email_not_found: "Google did not share an email address. Use another Google account.",
};

const FALLBACK = "Google sign-in did not finish. Try again, or sign in with email.";
const FALLBACK_WITHOUT_PASSWORD = "Google sign-in did not finish. Try again.";

export function oauthErrorMessage(code: string | null, passwordSignIn = true): string | null {
  // access_denied is the person cancelling on Google's consent screen.
  if (!code || code === "access_denied") {
    return null;
  }
  if (!passwordSignIn && Object.hasOwn(WITHOUT_PASSWORD, code)) {
    return WITHOUT_PASSWORD[code] ?? FALLBACK_WITHOUT_PASSWORD;
  }
  const fallback = passwordSignIn ? FALLBACK : FALLBACK_WITHOUT_PASSWORD;
  return Object.hasOwn(MESSAGES, code) ? (MESSAGES[code] ?? fallback) : fallback;
}
