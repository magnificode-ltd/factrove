import type { ContextEnvelope } from "@factrove/contracts";
import { AccountMenu } from "@/components/account-menu";
import { CliTerminal } from "@/components/cli-terminal";
import { AppBar, headerLinkClass, LibraryTabs, ModeNote } from "@/components/chrome";
import { DocsLink } from "@/components/docs-link";
import { SourceCodeLink } from "@/components/source-code-link";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { gettingStartedCopy } from "@/library/getting-started";
import { GettingStarted, OrganizationEmpty } from "@/library/getting-started-card";
import type { LibraryModel } from "@/library/load-library";
import { MyArtifacts } from "@/library/my-artifacts";
import { OrganizationArtifacts } from "@/library/organization-artifacts";
import { ProjectFilterTabs } from "@/library/project-filter-tabs";
import { LibraryRefreshLink, SharedSwitchProvider } from "@/library/shared-switch";
import { PendingDeletions } from "@/library/pending-deletions";
import { cliApiOrigin } from "@/public-config";

function contextLabel(context: ContextEnvelope): string {
  return `${context.user.name} · ${context.organization?.name ?? "No organization"}`;
}

function accountContext(state: LibraryModel): ContextEnvelope | null {
  if (state.status === "ready" || state.status === "empty" || state.status === "no-organization") {
    return state.context;
  }
  return null;
}

const textControlClass =
  "inline-flex h-8 shrink-0 items-center rounded-lg px-3 text-sm font-medium no-underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d";

export function LibraryScreen({
  state,
  showShared = false,
  signUpOffered = true,
}: {
  state: LibraryModel;
  showShared?: boolean;
  signUpOffered?: boolean;
}) {
  const title = state.view === "mine" ? "My artifacts" : "Organization artifacts";
  const now = Date.now();
  const account = accountContext(state);
  const filter = state.status === "ready" || state.status === "empty" ? state.filter ?? "all" : "all";
  const projects = state.status === "ready" || state.status === "empty" ? state.projects ?? [] : [];
  const filterUnavailable = state.status === "ready" || state.status === "empty"
    ? state.filterUnavailable
    : undefined;
  const filterProjects = filterUnavailable === undefined
    ? projects
    : projects.filter((project) => project.id !== filterUnavailable);
  const showProjectFilter =
    (state.status === "ready" || state.status === "empty")
      && (filterProjects.length > 0 || filter !== "all" || filterUnavailable !== undefined);
  return (
    <SharedSwitchProvider initial={showShared} filter={filter}>
      <div className="ft-canvas min-h-dvh">
        <div className="ft-hero">
          <AppBar
            end={
              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-0.5 sm:gap-1">
                <DocsLink className={headerLinkClass} />
                <SourceCodeLink className={headerLinkClass} />
                <LibraryRefreshLink view={state.view} />
                {account ? (
                  <a href="/account/projects" className={cn(headerLinkClass, "hidden sm:inline-flex")}>
                    Projects
                  </a>
                ) : null}
                {account ? (
                  <a href="/account/members" className={cn(headerLinkClass, "hidden sm:inline-flex")}>
                    Members
                  </a>
                ) : null}
                {account ? (
                  <a href="/account/api-keys" className={cn(headerLinkClass, "hidden sm:inline-flex")}>
                    API keys
                  </a>
                ) : null}
                {state.status === "signed-out" ? (
                  <>
                    <a href="/login" className={cn(textControlClass, "bg-primary text-primary-foreground hover:bg-peri-press")}>
                      Sign in
                    </a>
                    {signUpOffered ? (
                      <a href="/signup" className={cn(textControlClass, "border border-control-line bg-white text-ink hover:border-peri-d hover:bg-lilac")}>
                        Create account
                      </a>
                    ) : null}
                  </>
                ) : null}
                {account ? (
                  <AccountMenu name={account.user.name} organization={account.organization?.name ?? null} />
                ) : null}
              </div>
            }
          >
            <div className="order-last w-full sm:order-none sm:w-auto">
              <LibraryTabs view={state.view} filter={filter} />
            </div>
          </AppBar>
          <main className="mx-auto w-full max-w-6xl px-5 py-10 sm:px-8 sm:py-14">
            <p className="text-sm font-semibold tracking-[0.16em] text-peri-d uppercase">Library</p>
            <h1 className="ft-title mt-2 text-4xl sm:text-5xl">{title}</h1>
            {account ? <ModeNote /> : null}
            {account ? <p className="mt-4 text-sm font-medium text-muted-foreground">{contextLabel(account)}</p> : null}
            {filterUnavailable ? (
              <Alert className="mt-4 max-w-2xl bg-white">
                <AlertDescription className="text-base text-ink">
                  That project filter is unavailable. Showing all artifacts instead.
                </AlertDescription>
              </Alert>
            ) : null}
            {showProjectFilter ? <ProjectFilterTabs view={state.view} filter={filter} projects={filterProjects} /> : null}
            <LibraryBody state={state} now={now} />
          </main>
        </div>
      </div>
    </SharedSwitchProvider>
  );
}

function LibraryBody({ state, now }: { state: LibraryModel; now: number }) {
  if (state.status === "setup-required") {
    return null;
  }
  if (state.status === "signed-out") {
    return (
      <Card role="status" className="mt-10 max-w-xl bg-white">
        <CardContent className="flex flex-col items-start gap-4">
          <CliTerminal />
          <p className="text-lg leading-relaxed">Sign in to see your artifacts.</p>
        </CardContent>
      </Card>
    );
  }
  if (state.status === "suspended") {
    return (
      <Alert variant="destructive" className="mt-10 max-w-2xl bg-white">
        <AlertDescription className="text-base text-destructive">Access to this organization is suspended.</AlertDescription>
      </Alert>
    );
  }
  if (state.status === "unavailable") {
    return (
      <Alert variant="destructive" className="mt-10 max-w-2xl bg-white">
        <AlertDescription className="text-base text-destructive">{state.message}</AlertDescription>
      </Alert>
    );
  }
  if (state.status === "no-organization") {
    return (
      <Card role="status" className="mt-10 max-w-xl bg-white">
        <CardContent>
          <p className="text-lg leading-relaxed">
            {state.context.user.name} has no configured organization. Organization artifacts stay empty until one is set.
          </p>
        </CardContent>
      </Card>
    );
  }
  if (state.status === "empty") {
    const filter = state.filter ?? "all";
    if (filter !== "all") {
      const projects = state.projects ?? [];
      const project = projects.find((item) => item.id === filter);
      const message = filter === "unlinked"
        ? "No unlinked artifacts."
        : project
          ? `No artifacts linked to ${project.name}.`
          : "No artifacts linked to this project.";
      return (
        <>
          <PendingDeletions items={state.pending ?? []} />
          <Card role="status" className="mt-10 max-w-xl bg-white">
            <CardContent>
              <p className="text-lg leading-relaxed">{message}</p>
            </CardContent>
          </Card>
        </>
      );
    }
    const copy = gettingStartedCopy({ apiOrigin: cliApiOrigin() });
    const empty = state.view === "mine" ? (
      <GettingStarted copy={copy} />
    ) : (
      <OrganizationEmpty
        organizationName={state.context.organization?.name ?? "this organization"}
        copy={copy}
      />
    );
    return (
      <>
        <PendingDeletions items={state.pending ?? []} />
        {empty}
      </>
    );
  }

  const filter = state.filter ?? "all";
  const projects = state.projects ?? [];
  return (
    <>
      <PendingDeletions items={state.pending ?? []} />
      {state.view === "mine" ? (
        <MyArtifacts context={state.context} now={now} items={state.items} projects={projects} filter={filter} />
      ) : (
        <OrganizationArtifacts
          context={state.context}
          now={now}
          items={state.items}
          projects={projects}
          filter={filter}
        />
      )}
    </>
  );
}
