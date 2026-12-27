import { FactroveApiError, type FactroveProjectsClient } from "@factrove/api-client";
import type { ArtifactDto, ContextEnvelope, ProjectDto, ShareState } from "@factrove/contracts";
import { unavailableMessage } from "@/api/errors";
import { artifactReturnPath } from "@/auth/return-path";
import { isOrganizationSetupRequired } from "@/library/load-library";
import { isAccessSuspended, suspendedRedirectPath } from "@/organization/access";
import { loadProjectsOrEmpty } from "@/projects/load-projects";

export type ViewerModel =
  | {
      status: "ready";
      artifact: ArtifactDto;
      share?: ShareState | null;
      organization?: ContextEnvelope["organization"];
      owner?: boolean;
      projects?: ProjectDto[];
    }
  | { status: "missing"; message: string }
  | { status: "signed-out"; message: string; returnTo: string }
  | { status: "setup-required" }
  | { status: "suspended"; redirectTo: string | null }
  | { status: "unavailable"; message: string };

export async function loadArtifact(client: FactroveProjectsClient, id: string): Promise<ViewerModel> {
  const returnTo = artifactReturnPath(id);
  const [contextResult, artifactResult, projectsResult] = await Promise.allSettled([
    client.getContext(),
    client.getArtifact(id),
    loadProjectsOrEmpty(client)
  ]);

  if (isSetupRequired(contextResult) || isSetupRequired(artifactResult)) {
    return { status: "setup-required" };
  }
  if (isSuspended(contextResult) || isSuspended(artifactResult)) {
    return { status: "suspended", redirectTo: await suspendedRedirectPath(client, `/artifacts/${id}`) };
  }
  if (artifactResult.status === "fulfilled") {
    const artifact = artifactResult.value.artifact;
    const context = contextResult.status === "fulfilled" ? contextResult.value : null;
    const owner = context !== null && context.user.id === artifact.creatorUserId;
    const organization = context?.organization ?? null;
    const projects = projectsResult.status === "fulfilled" ? projectsResult.value : [];
    if (!owner) {
      return { status: "ready", artifact, share: null, organization, owner: false, projects };
    }
    try {
      const share = await client.getArtifactShare(artifact.id);
      return { status: "ready", artifact, share: share.share, organization, owner: true, projects };
    } catch {
      return { status: "ready", artifact, share: null, organization, owner: true, projects };
    }
  }
  if (isUnauthenticated(contextResult) || isUnauthenticated(artifactResult)) {
    return { status: "signed-out", message: "Sign in to continue.", returnTo };
  }
  if (contextResult.status === "rejected") {
    return { status: "unavailable", message: unavailableMessage(contextResult.reason) };
  }
  if (artifactResult.reason instanceof FactroveApiError && artifactResult.reason.status === 404) {
    const message = artifactResult.reason.message.trim() || "This artifact does not exist.";
    return { status: "missing", message };
  }
  return { status: "unavailable", message: unavailableMessage(artifactResult.reason) };
}

function isSetupRequired(result: PromiseSettledResult<unknown>): boolean {
  return result.status === "rejected" && isOrganizationSetupRequired(result.reason);
}

function isSuspended(result: PromiseSettledResult<unknown>): boolean {
  return result.status === "rejected" && isAccessSuspended(result.reason);
}

function isUnauthenticated(result: PromiseSettledResult<unknown>): boolean {
  return result.status === "rejected" && result.reason instanceof FactroveApiError && result.reason.status === 401;
}
