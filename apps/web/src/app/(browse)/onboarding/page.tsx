import { redirect } from "next/navigation";
import { FactroveApiError } from "@factrove/api-client";
import type { OnboardingStatus } from "@factrove/contracts";
import { createRequestClient } from "@/api/server-client";
import { pendingInvitationPath } from "@/auth/pending-invitation";
import { AuthScreen } from "@/components/auth-screen";
import { CreateOrganizationForm } from "@/components/create-organization-form";
import { GoogleSignIn } from "@/components/google-sign-in";
import { JoinOrganization } from "@/components/join-organization";
import { SignOutButton } from "@/components/sign-out-button";

export const dynamic = "force-dynamic";

// An API from before this route existed, during a rolling deploy, always allows creating.
async function readOnboarding(
  client: Awaited<ReturnType<typeof createRequestClient>>,
): Promise<OnboardingStatus> {
  try {
    return await client.getOnboarding();
  } catch (error) {
    if (error instanceof FactroveApiError && error.status === 404) {
      return { creation: "open", join: null, signInAgain: false };
    }
    throw error;
  }
}

export default async function OnboardingPage() {
  const client = await createRequestClient();
  try {
    const context = await client.getContext();
    if (context.organization) {
      redirect("/");
    }
  } catch (error) {
    if (error instanceof FactroveApiError && error.status === 401) {
      redirect("/login?next=/onboarding");
    }
    if (!(error instanceof FactroveApiError && error.status === 403 && error.code === "ORGANIZATION_SETUP_REQUIRED")) {
      throw error;
    }
  }

  const invite = await pendingInvitationPath();
  if (invite) {
    redirect(invite);
  }

  const onboarding = await readOnboarding(client);
  if (onboarding.signInAgain) {
    return (
      <AuthScreen
        title="Continue with Google again"
        lede="It has been more than a day since you signed in with Google. Sign in again to join your organization."
        footer="You can sign out if you want to use a different account."
      >
        <GoogleSignIn next="/" errorPath="/login" enabled divider={false} />
        <div className="flex justify-end">
          <SignOutButton />
        </div>
      </AuthScreen>
    );
  }
  if (onboarding.join) {
    return (
      <AuthScreen
        title={`Join ${onboarding.join.organization.name}`}
        lede="Your Google account can join this organization."
        footer="You can sign out if you want to use a different account."
      >
        <JoinOrganization />
      </AuthScreen>
    );
  }
  if (onboarding.creation === "closed") {
    return (
      <AuthScreen
        title="Ask an owner to invite you"
        lede="This Factrove already has its organization. An owner can send an invitation to your email address."
        footer="Sign out to use a different account."
      >
        <div className="flex">
          <SignOutButton className="h-11 px-5" />
        </div>
      </AuthScreen>
    );
  }

  return (
    <AuthScreen
      title="Name your organization"
      lede="Every account belongs to an organization. This is the one you will use."
      footer="You can sign out if you want to use a different account."
    >
      <CreateOrganizationForm />
    </AuthScreen>
  );
}
