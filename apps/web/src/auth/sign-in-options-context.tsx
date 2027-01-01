"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { SignInOptions } from "@factrove/contracts";
import { fetchSignInOptions } from "@/auth/sign-in-options";
import { browserApiUrl } from "@/public-config";

const Provided = createContext<SignInOptions | null>(null);

export function SignInOptionsProvider({ options, children }: { options: SignInOptions | null; children: ReactNode }) {
  return <Provided.Provider value={options}>{children}</Provided.Provider>;
}

// The server normally provides the answer, so a hidden form is never painted first.
// When it could not, the browser asks. Until then, and if that fails too, options is null
// and the email form stays, which the API still refuses when passwords are off.
export function useSignInOptions(): { options: SignInOptions | null; failed: boolean } {
  const provided = useContext(Provided);
  const [fetched, setFetched] = useState<{ options: SignInOptions | null; failed: boolean }>({
    options: null,
    failed: false,
  });

  useEffect(() => {
    if (provided) {
      return;
    }
    let cancelled = false;
    void fetchSignInOptions(browserApiUrl()).then((options) => {
      if (!cancelled) {
        setFetched({ options, failed: options === null });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [provided]);

  return provided ? { options: provided, failed: false } : fetched;
}
