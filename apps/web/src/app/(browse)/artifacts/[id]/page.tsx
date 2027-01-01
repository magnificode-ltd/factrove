import { redirect } from "next/navigation";
import { createRequestClient } from "@/api/server-client";
import { pendingInvitationPath } from "@/auth/pending-invitation";
import { offersSignUp } from "@/auth/sign-in-options";
import { serverSignInOptions } from "@/auth/sign-in-options-layout";
import { loadArtifact } from "@/viewer/load-artifact";
import { ViewerScreen } from "@/viewer/viewer-screen";

export const dynamic = "force-dynamic";

export default async function ArtifactPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const state = await loadArtifact(await createRequestClient(), id);
  if (state.status === "setup-required") {
    redirect((await pendingInvitationPath()) ?? "/onboarding");
  }
  if (state.status === "suspended" && state.redirectTo) {
    redirect(state.redirectTo);
  }
  const signUpOffered = state.status !== "signed-out" || offersSignUp(await serverSignInOptions());
  return <ViewerScreen state={state} signUpOffered={signUpOffered} />;
}
