"use client";

import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { FactroveApiError, type FactroveProjectsClient } from "@factrove/api-client";
import {
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_REPOSITORY_ID_MAX_LENGTH,
  PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH,
  type ProjectDto
} from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { AuthField } from "@/components/auth-field";
import { SecondaryPageShell, secondaryPageMainClassWide } from "@/components/chrome";
import { focusEnabled } from "@/components/confirm-dialog";
import { ProjectActions } from "@/components/project-actions";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { suspendedRedirectPath } from "@/organization/access";
import { projectRepositoryLabel } from "@/projects/format";

const loginHref = authPageHref("login", "/account/projects");

async function redirectFor(client: FactroveProjectsClient, error: FactroveApiError): Promise<boolean> {
  if (error.status === 401) {
    window.location.assign(loginHref);
    return true;
  }
  if (error.status === 403 && error.code === "ORGANIZATION_SETUP_REQUIRED") {
    window.location.assign("/onboarding");
    return true;
  }
  if (error.status === 403 && error.code === "ACCESS_SUSPENDED") {
    const path = await suspendedRedirectPath(client, window.location.pathname);
    if (path) {
      window.location.assign(path);
      return true;
    }
  }
  return false;
}

export default function ProjectsPage() {
  const [callerId, setCallerId] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [focusAfterDelete, setFocusAfterDelete] = useState(false);

  async function refreshProjects(client: FactroveProjectsClient) {
    try {
      const list = await client.listProjects();
      setProjects(list.items);
      setLoadError(null);
    } catch (caught) {
      if (caught instanceof FactroveApiError && await redirectFor(client, caught)) {
        return;
      }
      setLoadError(caught instanceof FactroveApiError ? caught.message : "Projects could not be loaded.");
    }
  }

  async function load() {
    const client = createWebClient();
    try {
      const [context, list] = await Promise.all([client.getContext(), client.listProjects()]);
      setCallerId(context.user.id);
      setProjects(list.items);
      setLoadError(null);
    } catch (caught) {
      if (caught instanceof FactroveApiError && await redirectFor(client, caught)) {
        return;
      }
      setLoadError(caught instanceof FactroveApiError ? caught.message : "Projects could not be loaded.");
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!focusAfterDelete) {
      return;
    }
    setFocusAfterDelete(false);
    if (!focusEnabled(document.querySelector<HTMLElement>('[data-testid="edit-project"]'))) {
      focusEnabled(document.querySelector<HTMLElement>('button[type="submit"]'));
    }
  }, [focusAfterDelete]);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }
    const form = event.currentTarget;
    const fields = new FormData(form);
    const name = String(fields.get("name") ?? "").trim();
    const domainInput = String(fields.get("repositoryProviderDomain") ?? "").trim().toLowerCase();
    const repoInput = String(fields.get("repositoryId") ?? "").trim().toLowerCase();
    const repositoryProviderDomain = domainInput === "" ? null : domainInput;
    const repositoryId = repoInput === "" ? null : repoInput;
    setPending(true);
    setFormError(null);
    const client = createWebClient();
    try {
      await client.createProject({ name, repositoryProviderDomain, repositoryId });
      form.reset();
      toast.success("Project created");
      await refreshProjects(client);
    } catch (caught) {
      if (caught instanceof FactroveApiError && await redirectFor(client, caught)) {
        return;
      }
      setFormError(caught instanceof FactroveApiError ? caught.message : "The project could not be created.");
    } finally {
      setPending(false);
    }
  }

  const ownerOf = (project: ProjectDto) => callerId !== null && project.createdByUserId === callerId;

  return (
    <SecondaryPageShell
      back={{ href: "/", label: "Back to library" }}
      mainClassName={secondaryPageMainClassWide}
    >
      <p className="text-sm font-semibold tracking-[0.16em] text-peri-d uppercase">Account</p>
      <h1 className="ft-title mt-2 text-4xl sm:text-5xl">Projects</h1>
      <p className="mt-3 max-w-2xl text-base leading-relaxed text-muted-foreground">
        Projects belong to this organization. Any member can create one. Only the creator can edit or delete it.
        Link artifacts to projects from the library or the artifact viewer.
      </p>
      <div className="mt-8 grid items-start gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <Card className="bg-white">
          <CardContent>
            <form className="grid gap-5" onSubmit={(event) => void onCreate(event)}>
              <AuthField
                id="project-name"
                name="name"
                label="Project name"
                autoComplete="off"
                required
                maxLength={PROJECT_NAME_MAX_LENGTH}
              />
              <AuthField
                id="project-repository-domain"
                name="repositoryProviderDomain"
                label="Git host (optional)"
                autoComplete="off"
                placeholder="github.com"
                maxLength={PROJECT_REPOSITORY_PROVIDER_DOMAIN_MAX_LENGTH}
              />
              <AuthField
                id="project-repository-id"
                name="repositoryId"
                label="Repository slug (optional)"
                autoComplete="off"
                placeholder="acme/acme-backend"
                maxLength={PROJECT_REPOSITORY_ID_MAX_LENGTH}
              />
              <p className="text-sm text-muted-foreground">
                Git host and repository slug must both be set or both left empty.
              </p>
              {formError ? (
                <p role="alert" className="text-sm font-medium text-destructive">
                  {formError}
                </p>
              ) : null}
              <Button className="h-11" type="submit" aria-busy={pending} disabled={pending}>
                Create project
              </Button>
            </form>
          </CardContent>
        </Card>
        <div className="grid gap-8">
          {loadError ? (
            <Alert variant="destructive" className="mt-6 bg-white">
              <AlertDescription className="text-base text-destructive">{loadError}</AlertDescription>
            </Alert>
          ) : null}
          {!loaded ? (
            <div className="grid gap-3" aria-hidden="true">
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
            </div>
          ) : null}
          {loaded && !loadError && projects.length === 0 ? (
            <p role="status" className="rounded-2xl bg-white px-5 py-4 text-base shadow-sm ring-1 ring-foreground/10">
              No projects yet.
            </p>
          ) : null}
          {projects.length > 0 ? (
            <section aria-labelledby="project-list">
              <h2 id="project-list" className="text-lg font-semibold text-ink">
                Organization projects
              </h2>
              <ul className="mt-3 grid list-none gap-3 p-0" data-testid="project-list">
                {projects.map((project) => {
                  const owner = ownerOf(project);
                  const repository = projectRepositoryLabel(project);
                  return (
                    <li
                      key={project.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm ring-1 ring-foreground/10"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-ink">{project.name}</p>
                        {repository ? (
                          <p className="mt-0.5 text-sm text-muted-foreground">{repository}</p>
                        ) : null}
                        <p className="mt-0.5 text-sm text-muted-foreground">
                          {owner
                            ? "Created by you. You can edit or delete it."
                            : "Created by another member. Only its creator can edit or delete it."}
                        </p>
                      </div>
                      {owner ? (
                        <div className="flex flex-wrap gap-2">
                          <ProjectActions
                            project={project}
                            onUpdated={(next) => {
                              setProjects((current) =>
                                current.map((item) => (item.id === next.id ? next : item))
                              );
                            }}
                            onDeleted={() => {
                              setProjects((current) => current.filter((item) => item.id !== project.id));
                              setFocusAfterDelete(true);
                            }}
                          />
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
        </div>
      </div>
    </SecondaryPageShell>
  );
}
