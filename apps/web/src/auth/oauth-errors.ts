// Better Auth returns a failed Google sign-in as ?error=<code>. Only these fixed
// messages are shown. The query text is never rendered.
const MESSAGES: Readonly<Record<string, string>> = {
  account_not_linked:
    "An account already uses that email address. Sign in with your password, or use Forgot password to set one. Confirm the address, then you can continue with Google.",
  email_not_verified:
    "Google has not verified that email address. Verify it with Google, or create an account with email and password.",
  email_not_found: "Google did not share an email address. Use another Google account, or sign in with email.",
  state_mismatch: "That Google sign-in expired or was started in another browser. Try again.",
  state_not_found: "That Google sign-in expired or was started in another browser. Try again.",
};

const FALLBACK = "Google sign-in did not finish. Try again, or sign in with email.";

export function oauthErrorMessage(code: string | null): string | null {
  // access_denied is the person cancelling on Google's consent screen.
  if (!code || code === "access_denied") {
    return null;
  }
  return Object.hasOwn(MESSAGES, code) ? (MESSAGES[code] ?? FALLBACK) : FALLBACK;
}
