"use client";

import { authClient } from "@/auth/client";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function signOutAndReturnHome() {
  void authClient.signOut().then(() => {
    window.location.assign("/");
  });
}

export function SignOutButton({ className }: { className?: string }) {
  return (
    <Button variant="outline" className={cn("h-8 bg-white", className)} type="button" onClick={signOutAndReturnHome}>
      Sign out
    </Button>
  );
}
