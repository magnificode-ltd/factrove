import { redirect } from "next/navigation";
import { createRequestClient } from "@/api/server-client";
import { pendingInvitationPath } from "@/auth/pending-invitation";
import { libraryFolderFromParam, libraryViewFromParam, loadLibrary } from "@/library/load-library";
import { LibraryScreen } from "@/library/library-screen";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams
}: {
  searchParams: Promise<{ view?: string | string[]; folder?: string | string[] }>;
}) {
  const params = await searchParams;
  const state = await loadLibrary(
    await createRequestClient(),
    libraryViewFromParam(params.view),
    libraryFolderFromParam(params.folder)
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
  return <LibraryScreen state={state} />;
}
