"use client";

import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { CodeXml, File, MoreHorizontal, Pilcrow, type LucideIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { AccessType, ArtifactDto, ArtifactType, ContextEnvelope, ProjectDto, ShareState } from "@factrove/contracts";
import { AccessBadge } from "@/components/access-badge";
import { ArtifactActions, type ArtifactActionHandle } from "@/components/artifact-actions";
import { ArtifactProjectControl, type ArtifactProjectHandle } from "@/components/artifact-project-control";
import { copyToClipboard, CopyButton } from "@/components/copy-button";
import { FormatBadge } from "@/components/format-badge";
import { MakePrivateControl, type MakePrivateHandle } from "@/components/make-private-control";
import { OrgShareControl, type OrgShareHandle } from "@/components/org-share-control";
import { ProjectBadge } from "@/components/project-badge";
import { keepLink, ShareControl } from "@/components/share-control";
import { Button } from "@/components/ui/button";
import { artifactLabel, artifactTypeLabel, formatBytes, formatRelativeTime, formatUploadedAt } from "@/format";
import { cn } from "@/lib/utils";
import { projectNameFor } from "@/projects/format";

const menuItemClass =
  "flex h-8 min-w-0 cursor-pointer items-center rounded-md px-2.5 text-sm text-ink outline-none data-highlighted:bg-lilac";

type FileKind = "html" | "markdown" | "file";

const fileIcons: Record<FileKind, LucideIcon> = {
  html: CodeXml,
  markdown: Pilcrow,
  file: File
};

function artifactFileKind(artifact: { storedFormat?: string | null; mimeType?: string | null }): FileKind {
  if (artifact.storedFormat === "html" || artifact.storedFormat === "markdown") {
    return artifact.storedFormat;
  }
  if (artifact.storedFormat) return "file";
  if (artifact.mimeType === "text/html") return "html";
  if (artifact.mimeType === "text/markdown" || artifact.mimeType === "text/x-markdown") return "markdown";
  return "file";
}

function ArtifactFileMark({ artifact }: { artifact: { storedFormat?: string | null; mimeType?: string | null } }) {
  const kind = artifactFileKind(artifact);
  const Icon = fileIcons[kind];
  return (
    <div className="ft-file" aria-hidden="true">
      <span className="ft-file-page">
        <span className="ft-file-line" />
        <span className="ft-file-line" />
        <span className="ft-file-line" />
      </span>
      <span className="ft-file-tile" data-testid="artifact-file" data-file={kind}>
        <Icon strokeWidth={1.75} />
      </span>
    </div>
  );
}

function MetaPart({ lead = true, children }: { lead?: boolean; children: ReactNode }) {
  return (
    <span className="ft-meta-part">
      {lead ? (
        <span className="ft-meta-sep" aria-hidden="true">
          ·
        </span>
      ) : null}
      {children}
    </span>
  );
}

export function ArtifactCard({
  artifact,
  now,
  canShare = false,
  organization = null,
  organizationList = false,
  onMove,
  projects = [],
  onProjectChanged
}: {
  artifact: ArtifactDto;
  now: number;
  canShare?: boolean;
  organization?: ContextEnvelope["organization"];
  /** The "Organization artifacts" list, which a private artifact does not belong to. */
  organizationList?: boolean;
  /** For lists split by access: called once the row's access differs from the one it was listed with. */
  onMove?: (artifact: ArtifactDto) => void;
  projects?: readonly ProjectDto[];
  onProjectChanged?: (artifact: ArtifactDto) => void;
}) {
  const [accessType, setAccessType] = useState<AccessType>(artifact.accessType);
  const [organizationId, setOrganizationId] = useState(artifact.organizationId);
  const [projectId, setProjectId] = useState<string | null>(artifact.projectId ?? null);
  useEffect(() => {
    setProjectId(artifact.projectId ?? null);
  }, [artifact.projectId]);
  const [share, setShare] = useState<ShareState>({
    shared: artifact.shared,
    shareUrl: null,
    passwordProtected: artifact.passwordProtected
  });
  const [name, setName] = useState(artifact.name);
  const [artifactType, setArtifactType] = useState<ArtifactType>(artifact.type);
  const [audience, setAudience] = useState(organization);
  useEffect(() => {
    setAudience(organization);
  }, [organization]);
  const uploaded = formatUploadedAt(artifact.uploadedAt);
  const label = artifactLabel({ ...artifact, name });
  const showOrgShare = canShare && accessType === "private" && audience !== null;
  const organizationName = audience && audience.id === organizationId ? audience.name : null;
  const projectOrganization = audience && audience.id === organizationId ? audience : null;

  // A private artifact is not in the organization list. The row stays until the sharing panel is
  // closed, so the owner can still choose something else there.
  const [sharingActive, setSharingActive] = useState(false);
  const leavesList = organizationList && accessType === "private" && !sharingActive;
  useEffect(() => {
    if (leavesList) {
      window.location.reload();
    }
  }, [leavesList]);

  // Waits for the sharing panel too. The next list mounts a new row, so it gets everything changed here.
  const movesList = onMove !== undefined && accessType !== artifact.accessType && !sharingActive;
  useEffect(() => {
    if (movesList) {
      onMove({
        ...artifact,
        accessType,
        organizationId,
        name,
        type: artifactType,
        shared: share.shared,
        passwordProtected: share.passwordProtected,
        projectId
      });
    }
  }, [movesList]);

  function onAccessChange(next: ArtifactDto) {
    setAccessType(next.accessType);
    setOrganizationId(next.organizationId);
    setProjectId(next.projectId ?? null);
    setShare((current) => keepLink(current, next));
  }

  return (
    <li className="ft-card ft-artifact-card relative">
      <div className="ft-artifact-row">
        <ArtifactFileMark artifact={artifact} />
        <div className="ft-artifact-title flex min-w-0 items-center">
          <a
            className="line-clamp-2 min-w-0 text-base font-medium leading-5 tracking-[-0.012em] text-ink no-underline after:absolute after:inset-0 after:rounded-[14px] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d"
            href={`/artifacts/${encodeURIComponent(artifact.id)}`}
            title={label}
          >
            {label}
          </a>
        </div>
        <div className="ft-artifact-meta text-[13px] leading-5 text-muted-foreground">
          <MetaPart lead={false}>
            <span data-testid="artifact-type" data-type={artifactType} className="whitespace-nowrap">
              {artifactTypeLabel(artifactType)}
            </span>
          </MetaPart>
          <MetaPart>
            <FormatBadge artifact={artifact} />
          </MetaPart>
          <MetaPart>
            <AccessBadge
              artifactId={artifact.id}
              accessType={accessType}
              shared={share.shared}
              passwordProtected={share.passwordProtected}
              variant={accessType === "private" && !share.shared ? "secondary" : "default"}
              className="ft-access h-6 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d"
            />
          </MetaPart>
          <MetaPart>
            <time className="ft-meta-time whitespace-nowrap" dateTime={artifact.uploadedAt} title={uploaded}>
              <span className="sr-only">{uploaded}</span>
              <span aria-hidden="true">{formatRelativeTime(artifact.uploadedAt, now)}</span>
            </time>
          </MetaPart>
          <MetaPart>
            <span className="ft-meta-size whitespace-nowrap">{formatBytes(artifact.sizeBytes)}</span>
          </MetaPart>
          {projectId ? (
            <MetaPart>
              <ProjectBadge
                projectId={projectId}
                projectName={projectNameFor(projects, projectId)}
                variant="outline"
                className="ft-project"
              />
            </MetaPart>
          ) : null}
          <MetaPart>
            <span className="inline-flex min-w-0 items-center gap-0.5 whitespace-nowrap">
              <code className="ft-meta-id truncate font-mono text-[13px]" title={artifact.id} aria-label={artifact.id}>
                {artifact.id.slice(0, 8)}
              </code>
              <span className="ft-meta-copy pointer-events-auto relative z-10">
                <CopyButton
                  iconOnly
                  label="Copy ID"
                  copiedLabel="Copied"
                  message="Artifact ID copied"
                  value={artifact.id}
                />
              </span>
            </span>
          </MetaPart>
        </div>
        <div className="ft-artifact-actions pointer-events-auto relative z-10">
          {canShare ? (
            <ShareControl
              artifactId={artifact.id}
              share={share}
              onShareChange={setShare}
              accessType={accessType}
              organizationName={organizationName}
              organization={audience}
              onAccessChange={onAccessChange}
              onAudienceChange={setAudience}
              onActiveChange={setSharingActive}
              dense
            />
          ) : null}
          <RowMenu
            artifactId={artifact.id}
            name={name}
            artifactType={artifactType}
            canShare={canShare}
            audience={showOrgShare ? audience : null}
            projectId={projectId}
            projects={projects}
            projectOrganization={projectOrganization}
            makePrivate={
              canShare && accessType === "org_shared"
                ? { organizationName, shared: share.shared, passwordProtected: share.passwordProtected, onMadePrivate: onAccessChange }
                : null
            }
            onRenamed={(next) => setName(next.name)}
            onTypeChanged={(next) => setArtifactType(next.type)}
            onDeleted={() => {
              window.location.reload();
            }}
            onShared={(next) => {
              setAccessType(next.accessType);
              setOrganizationId(next.organizationId);
              setProjectId(next.projectId ?? null);
            }}
            onAudienceChange={setAudience}
            onProjectChanged={(next) => {
              setProjectId(next.projectId ?? null);
              onProjectChanged?.({
                ...artifact,
                accessType,
                organizationId,
                name,
                type: artifactType,
                shared: share.shared,
                passwordProtected: share.passwordProtected,
                projectId: next.projectId ?? null
              });
            }}
          />
        </div>
      </div>
    </li>
  );
}

function RowMenu({
  artifactId,
  name,
  artifactType,
  canShare,
  audience,
  projectId,
  projects,
  projectOrganization,
  makePrivate,
  onRenamed,
  onTypeChanged,
  onDeleted,
  onShared,
  onAudienceChange,
  onProjectChanged
}: {
  artifactId: string;
  name: string | null;
  artifactType: ArtifactType;
  canShare: boolean;
  audience: ContextEnvelope["organization"];
  projectId: string | null;
  projects: readonly ProjectDto[];
  projectOrganization: ContextEnvelope["organization"] | null;
  makePrivate: Omit<ComponentProps<typeof MakePrivateControl>, "artifactId" | "ref"> | null;
  onRenamed: (artifact: ArtifactDto) => void;
  onTypeChanged: (artifact: ArtifactDto) => void;
  onDeleted: () => void;
  onShared: (artifact: ArtifactDto) => void;
  onAudienceChange: (organization: ContextEnvelope["organization"]) => void;
  onProjectChanged: (artifact: ArtifactDto) => void;
}) {
  const menuRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ArtifactActionHandle>(null);
  const orgRef = useRef<OrgShareHandle>(null);
  const privateRef = useRef<MakePrivateHandle>(null);
  const projectRef = useRef<ArtifactProjectHandle>(null);
  const canManageProject = canShare && projectOrganization !== null && (projects.length > 0 || projectId !== null);

  function openFromMenu(run: (trigger: HTMLButtonElement | null) => void) {
    const trigger = menuRef.current;
    window.setTimeout(() => run(trigger), 0);
  }

  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button ref={menuRef} type="button" variant="outline" size="icon" className="bg-white" aria-label="More actions">
            <MoreHorizontal aria-hidden="true" />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={8}
            className="z-50 w-64 rounded-xl border border-border bg-white p-1 shadow-[0_12px_32px_-16px_color-mix(in_srgb,var(--ink)_35%,transparent)]"
          >
            {canShare ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => actionsRef.current?.openRename(trigger))}
              >
                Rename
              </DropdownMenu.Item>
            ) : null}
            {canShare ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => actionsRef.current?.openChangeType(trigger))}
              >
                Change type
              </DropdownMenu.Item>
            ) : null}
            <DropdownMenu.Item
              className={menuItemClass}
              onSelect={() => {
                void copyToClipboard(artifactId, "Artifact ID copied");
              }}
            >
              Copy ID
            </DropdownMenu.Item>
            {canManageProject ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => projectRef.current?.open(trigger))}
              >
                {projectId ? "Change project" : "Link to project"}
              </DropdownMenu.Item>
            ) : null}
            {audience ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => orgRef.current?.open(trigger))}
              >
                <span className="min-w-0 truncate">
                  Share with <bdi>{audience.name}</bdi>
                </span>
              </DropdownMenu.Item>
            ) : null}
            {makePrivate ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => privateRef.current?.open(trigger))}
              >
                Make private
              </DropdownMenu.Item>
            ) : null}
            {canShare ? (
              <>
                <DropdownMenu.Separator className="my-1 h-px bg-border" />
                <DropdownMenu.Item
                  className={cn(menuItemClass, "text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive")}
                  onSelect={() => openFromMenu((trigger) => actionsRef.current?.openDelete(trigger))}
                >
                  Delete
                </DropdownMenu.Item>
              </>
            ) : null}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {canShare ? (
        <ArtifactActions
          ref={actionsRef}
          artifactId={artifactId}
          name={name}
          artifactType={artifactType}
          buttons={false}
          returnTo="/"
          onRenamed={onRenamed}
          onDeleted={onDeleted}
          onTypeChanged={onTypeChanged}
        />
      ) : null}
      {makePrivate ? <MakePrivateControl ref={privateRef} artifactId={artifactId} {...makePrivate} /> : null}
      {canManageProject ? (
        <ArtifactProjectControl
          ref={projectRef}
          artifactId={artifactId}
          projectId={projectId}
          projectName={projectNameFor(projects, projectId)}
          projects={projects}
          organizationName={projectOrganization?.name ?? null}
          returnTo="/"
          onProjectChanged={onProjectChanged}
        />
      ) : null}
      {audience ? (
        <OrgShareControl
          ref={orgRef}
          artifactId={artifactId}
          organizationId={audience.id}
          organizationName={audience.name}
          button={false}
          onShared={onShared}
          onAudienceChange={onAudienceChange}
        />
      ) : null}
    </>
  );
}
