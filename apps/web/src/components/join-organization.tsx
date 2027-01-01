"use client";

import { useState } from "react";
import { FactroveApiError } from "@factrove/api-client";
import { createWebClient } from "@/api/client";
import { SignOutButton } from "@/components/sign-out-button";
import { Button } from "@/components/ui/button";

export function JoinOrganization() {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function join() {
    setPending(true);
    setError(null);
    try {
      await createWebClient().joinOrganization();
      window.location.assign("/");
    } catch (caught) {
      setPending(false);
      if (caught instanceof FactroveApiError && caught.code === "ORGANIZATION_EXISTS") {
        window.location.assign("/");
        return;
      }
      if (caught instanceof FactroveApiError && caught.code === "ORGANIZATION_CREATION_CLOSED") {
        window.location.assign("/onboarding");
        return;
      }
      setError(caught instanceof FactroveApiError ? caught.message : "Could not join the organization.");
    }
  }

  return (
    <div className="grid gap-5">
      {error ? (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
      <Button className="h-11" type="button" disabled={pending} onClick={() => void join()}>
        Join organization
      </Button>
      <div className="flex justify-end">
        <SignOutButton />
      </div>
    </div>
  );
}
