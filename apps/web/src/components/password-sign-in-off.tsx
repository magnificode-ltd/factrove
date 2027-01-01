import { authPageHref } from "@/auth/return-path";
import { AuthScreen } from "@/components/auth-screen";
import { Button } from "@/components/ui/button";

// For a bookmarked or emailed password page on an instance with passwords off.
export function PasswordSignInOff({ next }: { next: string }) {
  return (
    <AuthScreen
      title="Password sign-in is off"
      lede="This Factrove does not use passwords."
      footer="There is nothing to reset here."
    >
      <Button asChild className="h-11">
        <a href={authPageHref("login", next)}>Go to sign in</a>
      </Button>
    </AuthScreen>
  );
}
