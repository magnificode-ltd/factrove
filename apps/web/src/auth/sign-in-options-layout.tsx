import type { ReactNode } from "react";
import { fetchSignInOptions } from "@/auth/sign-in-options";
import { SignInOptionsProvider } from "@/auth/sign-in-options-context";
import { serverApiUrl } from "@/public-config";

export async function SignInOptionsLayout({ children }: { children: ReactNode }) {
  const options = await fetchSignInOptions(serverApiUrl(), AbortSignal.timeout(3_000));
  return <SignInOptionsProvider options={options}>{children}</SignInOptionsProvider>;
}
