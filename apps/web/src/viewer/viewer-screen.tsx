"use client";

import { useState } from "react";
import type { AccessType, ArtifactDto, ArtifactType, ContextEnvelope, ProjectDto, ShareState } from "@factrove/contracts";
import { AccessBadge } from "@/components/access-badge";
import { ArtifactFrame, artifactAllowsScripts, CONTENT_LOAD_FAILURE } from "@/components/artifact-frame";
import { ViewerBar } from "@/components/chrome";
import { CopyButton } from "@/components/copy-button";
import { FormatBadge } from "@/components/format-badge";
import { NotFoundNotice, signedInArtifactNotFound } from "@/components/not-found-notice";
import { ProjectBadge } from "@/components/project-badge";
import { keepLink, ShareControl } from "@/components/share-control";
import { SignInGate } from "@/components/sign-in-gate";
import { artifactLabel, artifactTypeLabel, formatBytes, formatRelativeTime, formatUploadedAt, isEmbeddableContentUrl } from "@/format";
import { projectNameFor } from "@/projects/format";
import type { ViewerModel } from "@/viewer/load-artifact";
import { ViewerMenu } from "@/viewer/viewer-menu";

export function ViewerScreen({ state, signUpOffered = true }: { state: ViewerModel; signUpOffered?: boolean }) {
  const initialAccess = state.status === "ready" ? state.artifact.accessType : "private";
  const [accessType, setAccessType] = useState<AccessType>(initialAccess);
  const [name, setName] = useState<string | null>(state.status === "ready" ? state.artifact.name : null);
  const [artifactType, setArtifactType] = useState<ArtifactType>(state.status === "ready" ? state.artifact.type : "general");
  const [organization, setOrganization] = useState<ContextEnvelope["organization"]>(
    state.status === "ready" ? state.organization ?? null : null
  );
  const [organizationId, setOrganizationId] = useState(state.status === "ready" ? state.artifact.organizationId : null);
  const [projectId, setProjectId] = useState<string | null>(state.status === "ready" ? state.artifact.projectId ?? null : null);
  const [share, setShare] = useState<ShareState | null>(state.status === "ready" ? state.share ?? null : null);
  // Set once the owner changes access, for the flags when the share state could not be read.
  const [changed, setChanged] = useState<ArtifactDto | null>(null);
  const projects = state.status === "ready" ? state.projects ?? [] : [];
  if (state.status === "setup-required") {
    return null;
  }
  if (state.status === "suspended") {
    return (
      <div className="flex h-full items-center px-6 sm:px-10">
        <p role="alert" className="text-lg text-destructive">
          Access to this organization is suspended.
        </p>
      </div>
    );
  }
  if (state.status === "signed-out") {
    return <SignInGate message={state.message} returnTo={state.returnTo} signUpOffered={signUpOffered} />;
  }
  const title =
    state.status === "ready"
      ? artifactLabel({ ...state.artifact, name })
      : state.status === "unavailable"
        ? "Artifact unavailable"
        : undefined;
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <ViewerBar
        title={title}
        badge={state.status === "ready" ? <FormatBadge artifact={state.artifact} /> : null}
        showAppLinks={false}
        meta={
          state.status === "ready" ? (
            <ViewerFacts
              state={state}
              accessType={accessType}
              artifactType={artifactType}
              shared={share ? share.shared : changed?.shared ?? state.artifact.shared}
              passwordProtected={share ? share.passwordProtected : changed?.passwordProtected ?? state.artifact.passwordProtected}
              projectId={projectId}
              projectName={projectNameFor(projects, projectId)}
            />
          ) : null
        }
        tools={
          state.status === "ready" ? (
            <ViewerTools
              state={state}
              accessType={accessType}
              organization={organization}
              artifactOrganizationId={organizationId}
              name={name}
              artifactType={artifactType}
              share={share}
              projectId={projectId}
              projects={projects}
              onShareChange={setShare}
              organizationName={organization && organization.id === organizationId ? organization.name : null}
              onShared={(next) => {
                setAccessType(next.accessType);
                setOrganizationId(next.organizationId);
                setProjectId(next.projectId ?? null);
              }}
              onAccessChange={(next) => {
                setAccessType(next.accessType);
                setOrganizationId(next.organizationId);
                setProjectId(next.projectId ?? null);
                setShare((current) => (current ? keepLink(current, next) : current));
                setChanged(next);
              }}
              shared={share ? share.shared : changed?.shared ?? state.artifact.shared}
              passwordProtected={share ? share.passwordProtected : changed?.passwordProtected ?? state.artifact.passwordProtected}
              onAudienceChange={setOrganization}
              onRenamed={(next) => setName(next.name)}
              onTypeChanged={(next) => setArtifactType(next.type)}
              onProjectChanged={(next) => setProjectId(next.projectId ?? null)}
            />
          ) : (
            <ViewerMenu />
          )
        }
      />
      <main className="min-h-0 flex-1 bg-white">
        {state.status === "ready" ? (
          <ReadyArtifact state={state} />
        ) : state.status === "missing" ? (
          <NotFoundNotice
            heading={signedInArtifactNotFound.heading}
            body={signedInArtifactNotFound.body}
            statusLine={signedInArtifactNotFound.statusLine}
            action={{ href: signedInArtifactNotFound.libraryHref, label: signedInArtifactNotFound.libraryLabel }}
          />
        ) : (
          <ViewerNotice state={state} />
        )}
      </main>
    </div>
  );
}

function ViewerFacts({
  state,
  accessType,
  artifactType,
  shared,
  passwordProtected,
  projectId,
  projectName
}: {
  state: Extract<ViewerModel, { status: "ready" }>;
  accessType: AccessType;
  artifactType: ArtifactType;
  shared: boolean;
  passwordProtected: boolean;
  projectId: string | null;
  projectName: string | null;
}) {
  const { artifact } = state;
  const uploaded = formatUploadedAt(artifact.uploadedAt);
  return (
    <div className="flex min-w-0 items-center gap-x-2.5 overflow-hidden text-[13px] leading-5 whitespace-nowrap text-muted-foreground">
      <span data-testid="artifact-type" data-type={artifactType} className="shrink-0 text-ink">
        {artifactTypeLabel(artifactType)}
      </span>
      <AccessBadge
        artifactId={artifact.id}
        accessType={accessType}
        shared={shared}
        passwordProtected={passwordProtected}
        className="inline-flex h-5 shrink-0 items-center rounded-md bg-lilac px-1.5 text-xs font-medium text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-peri-d"
      />
      <ProjectBadge projectId={projectId} projectName={projectName} />
      <time className="min-w-0 shrink truncate" dateTime={artifact.uploadedAt} title={uploaded}>
        <span className="sr-only">{uploaded}</span>
        <span aria-hidden="true">{formatRelativeTime(artifact.uploadedAt)}</span>
      </time>
      <span className="shrink-0">{formatBytes(artifact.sizeBytes)}</span>
      <span className="hidden shrink-0 items-center gap-0.5 sm:inline-flex">
        <code className="font-mono text-[12px] tracking-tight text-ink" title={artifact.id} aria-label={artifact.id}>
          {artifact.id.slice(0, 8)}
        </code>
        <CopyButton
          iconOnly
          label="Copy ID"
          copiedLabel="Copied"
          message="Artifact ID copied"
          value={artifact.id}
          className="size-6"
        />
      </span>
    </div>
  );
}

function ViewerTools({
  state,
  accessType,
  organization,
  artifactOrganizationId,
  name,
  artifactType,
  share,
  projectId,
  projects,
  onShareChange,
  organizationName,
  onShared,
  onAccessChange,
  shared,
  passwordProtected,
  onAudienceChange,
  onRenamed,
  onTypeChanged,
  onProjectChanged
}: {
  state: Extract<ViewerModel, { status: "ready" }>;
  accessType: AccessType;
  organization: ContextEnvelope["organization"];
  artifactOrganizationId: string | null;
  name: string | null;
  artifactType: ArtifactType;
  share: ShareState | null;
  projectId: string | null;
  projects: readonly ProjectDto[];
  onShareChange: (share: ShareState) => void;
  organizationName: string | null;
  onShared: (artifact: ArtifactDto) => void;
  onAccessChange: (artifact: ArtifactDto) => void;
  shared: boolean;
  passwordProtected: boolean;
  onAudienceChange: (organization: ContextEnvelope["organization"]) => void;
  onRenamed: (artifact: { name: string | null }) => void;
  onTypeChanged: (artifact: { type: ArtifactType }) => void;
  onProjectChanged: (artifact: ArtifactDto) => void;
}) {
  const { artifact } = state;
  const showOrgShare = state.owner === true && accessType === "private" && organization !== null;
  return (
    <div className="flex shrink-0 flex-nowrap items-center gap-1.5">
      {share ? (
        <ShareControl
          artifactId={artifact.id}
          share={share}
          onShareChange={onShareChange}
          accessType={accessType}
          organizationName={organizationName}
          organization={organization}
          onAccessChange={onAccessChange}
          onAudienceChange={onAudienceChange}
          viewerUrl={artifact.viewerUrl}
          showCopyLink
          dense
          primary
        />
      ) : (
        <CopyButton
          label="Copy link"
          copiedLabel="Copied"
          message="Link copied"
          value={artifact.viewerUrl}
          className="h-8 border-control-line bg-white px-2.5 max-sm:size-8 max-sm:px-0"
          labelClassName="max-sm:sr-only"
        />
      )}
      <ViewerMenu
        artifactId={artifact.id}
        name={name}
        artifactType={artifactType}
        contentUrl={artifact.contentUrl}
        filename={artifact.filename}
        mimeType={artifact.mimeType}
        storedFormat={artifact.storedFormat}
        owner={state.owner === true}
        organization={organization}
        artifactOrganizationId={artifactOrganizationId}
        projectId={projectId}
        projects={projects}
        showOrgShare={showOrgShare}
        makePrivate={
          state.owner === true && accessType === "org_shared"
            ? { organizationName, shared, passwordProtected, onMadePrivate: onAccessChange }
            : null
        }
        onRenamed={onRenamed}
        onTypeChanged={onTypeChanged}
        onDeleted={() => {
          window.location.assign("/");
        }}
        onShared={onShared}
        onAudienceChange={onAudienceChange}
        onProjectChanged={onProjectChanged}
      />
    </div>
  );
}

function ReadyArtifact({ state }: { state: Extract<ViewerModel, { status: "ready" }> }) {
  const { artifact } = state;
  if (!isEmbeddableContentUrl(artifact.contentUrl)) {
    return (
      <div className="flex h-full items-center px-6 sm:px-10">
        <p role="alert" className="max-w-xl text-base text-destructive">
          {CONTENT_LOAD_FAILURE}
        </p>
      </div>
    );
  }
  return (
    <ArtifactFrame
      key={artifact.contentUrl}
      contentUrl={artifact.contentUrl}
      allowScripts={artifactAllowsScripts(artifact)}
    />
  );
}

function ViewerNotice({ state }: { state: Extract<ViewerModel, { status: "unavailable" }> }) {
  return (
    <div className="flex h-full items-center px-6 sm:px-10">
      <div className="max-w-xl">
        <p role="alert" className="text-lg text-destructive">
          {state.message}
        </p>
      </div>
    </div>
  );
}
