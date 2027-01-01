import { redirect } from "next/navigation";
import { createRequestClient } from "@/api/server-client";
import { pendingInvitationPath } from "@/auth/pending-invitation";
import { offersSignUp } from "@/auth/sign-in-options";
import { serverSignInOptions } from "@/auth/sign-in-options-layout";
import { libraryViewFromParam, loadLibrary, showSharedFromParam } from "@/library/load-library";
import { libraryProjectFilterFromParam } from "@/library/project-filter";
import { LibraryScreen } from "@/library/library-screen";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams
}: {
  searchParams: Promise<{ view?: string | string[]; shared?: string | string[]; project?: string | string[] }>;
}) {
  const params = await searchParams;
  const state = await loadLibrary(
    await createRequestClient(),
    libraryViewFromParam(params.view),
    libraryProjectFilterFromParam(params.project)
  );
  if (state.status === "setup-required") {
    redirect((await pendingInvitationPath()) ?? "/onboarding");
  }
  if (state.status === "suspended" && state.redirectTo) {
    redirect(state.redirectTo);
  }
  if (
    (state.status === "ready" || state.status === "empty" || state.status === "no-organization") &&
    state.context.organization === null
  ) {
    redirect((await pendingInvitationPath()) ?? "/onboarding");
  }
  // Only a signed-out header has the link, so signed-in page loads do not wait for this.
  const signUpOffered = state.status !== "signed-out" || offersSignUp(await serverSignInOptions());
  return <LibraryScreen state={state} showShared={showSharedFromParam(params.shared)} signUpOffered={signUpOffered} />;
}
