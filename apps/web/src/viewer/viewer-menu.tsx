"use client";

import { useRef, type ComponentProps } from "react";
import { MoreHorizontal } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { ArtifactDto, ArtifactType, ContextEnvelope, ProjectDto, StoredFormat } from "@factrove/contracts";
import { ArtifactActions, type ArtifactActionHandle } from "@/components/artifact-actions";
import { ArtifactProjectControl, type ArtifactProjectHandle } from "@/components/artifact-project-control";
import { copyToClipboard } from "@/components/copy-button";
import { DocsLink } from "@/components/docs-link";
import { MakePrivateControl, type MakePrivateHandle } from "@/components/make-private-control";
import { OrgShareControl, type OrgShareHandle } from "@/components/org-share-control";
import { SourceCodeLink } from "@/components/source-code-link";
import { Button } from "@/components/ui/button";
import { artifactStoredFormat, isEmbeddableContentUrl } from "@/format";
import { cn } from "@/lib/utils";
import { projectNameFor } from "@/projects/format";
import { exportArtifactPdf } from "@/viewer/pdf-export-action";
import { downloadStoredFile, viewStoredSource } from "@/viewer/stored-content-actions";

const menuItemClass =
  "flex h-8 min-w-0 cursor-pointer items-center rounded-md px-2.5 text-sm text-ink outline-none data-highlighted:bg-lilac";

export function ViewerMenu({
  artifactId,
  name = null,
  artifactType,
  contentUrl,
  filename,
  mimeType,
  storedFormat,
  owner = false,
  organization = null,
  artifactOrganizationId = null,
  projectId = null,
  projects = [],
  showOrgShare = false,
  makePrivate = null,
  onRenamed,
  onTypeChanged,
  onDeleted,
  onShared,
  onAudienceChange,
  onProjectChanged
}: {
  artifactId?: string;
  name?: string | null;
  artifactType?: ArtifactType;
  contentUrl?: string;
  filename?: string;
  mimeType?: string;
  storedFormat?: StoredFormat;
  owner?: boolean;
  organization?: ContextEnvelope["organization"] | null;
  artifactOrganizationId?: string | null;
  projectId?: string | null;
  projects?: readonly ProjectDto[];
  showOrgShare?: boolean;
  /** Set for the owner of an organization-shared artifact. */
  makePrivate?: Omit<ComponentProps<typeof MakePrivateControl>, "artifactId" | "ref"> | null;
  onRenamed?: (artifact: ArtifactDto) => void;
  onTypeChanged?: (artifact: ArtifactDto) => void;
  onDeleted?: () => void;
  onShared?: (artifact: ArtifactDto) => void;
  onAudienceChange?: (organization: ContextEnvelope["organization"]) => void;
  onProjectChanged?: (artifact: ArtifactDto) => void;
}) {
  const menuRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ArtifactActionHandle>(null);
  const orgRef = useRef<OrgShareHandle>(null);
  const privateRef = useRef<MakePrivateHandle>(null);
  const projectRef = useRef<ArtifactProjectHandle>(null);
  const canManage = owner && Boolean(artifactId) && onRenamed !== undefined && onDeleted !== undefined;
  const canShareOrg = showOrgShare && organization !== null && Boolean(artifactId) && onShared !== undefined;
  const canManageProject =
    owner &&
    Boolean(artifactId) &&
    organization !== null &&
    artifactOrganizationId === organization.id &&
    onProjectChanged !== undefined &&
    (projects.length > 0 || projectId !== null);
  const canOpenStored = Boolean(artifactId && contentUrl && isEmbeddableContentUrl(contentUrl));
  const storedKind = canOpenStored ? artifactStoredFormat({ storedFormat, mimeType }) : null;

  function openFromMenu(run: (trigger: HTMLButtonElement | null) => void) {
    const trigger = menuRef.current;
    window.setTimeout(() => run(trigger), 0);
  }

  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button
            ref={menuRef}
            type="button"
            variant="ghost"
            size="icon"
            className="text-muted-foreground"
            aria-label="More actions"
            data-testid="viewer-more-actions"
          >
            <MoreHorizontal aria-hidden="true" />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={8}
            collisionPadding={12}
            className="z-50 w-64 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-white p-1 shadow-[0_12px_32px_-16px_color-mix(in_srgb,var(--ink)_35%,transparent)]"
          >
            {canManage ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => actionsRef.current?.openRename(trigger))}
              >
                Rename
              </DropdownMenu.Item>
            ) : null}
            {canManage && artifactType !== undefined && onTypeChanged ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => actionsRef.current?.openChangeType(trigger))}
              >
                Change type
              </DropdownMenu.Item>
            ) : null}
            {artifactId ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => {
                  void copyToClipboard(artifactId, "Artifact ID copied");
                }}
              >
                Copy ID
              </DropdownMenu.Item>
            ) : null}
            {canManageProject ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => projectRef.current?.open(trigger))}
              >
                {projectId ? "Change project" : "Link to project"}
              </DropdownMenu.Item>
            ) : null}
            {canOpenStored && storedKind && contentUrl && artifactId ? (
              <>
                <DropdownMenu.Item
                  className={menuItemClass}
                  data-testid="viewer-view-raw"
                  onSelect={() => viewStoredSource(contentUrl, storedKind)}
                >
                  View raw
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className={menuItemClass}
                  data-testid="viewer-download"
                  onSelect={() => downloadStoredFile(contentUrl, storedKind, filename ?? "", artifactId)}
                >
                  Download
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className={menuItemClass}
                  data-testid="viewer-export-pdf"
                  onSelect={() => exportArtifactPdf(artifactId, filename ?? name)}
                >
                  Export PDF
                </DropdownMenu.Item>
              </>
            ) : null}
            {canShareOrg && organization ? (
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => openFromMenu((trigger) => orgRef.current?.open(trigger))}
              >
                <span className="min-w-0 truncate">
                  Share with <bdi>{organization.name}</bdi>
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
            <DropdownMenu.Item asChild className={menuItemClass}>
              <DocsLink />
            </DropdownMenu.Item>
            <DropdownMenu.Item asChild className={menuItemClass}>
              <SourceCodeLink />
            </DropdownMenu.Item>
            {canManage ? (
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
      {canManage && artifactId ? (
        <ArtifactActions
          ref={actionsRef}
          artifactId={artifactId}
          name={name}
          artifactType={artifactType}
          buttons={false}
          onRenamed={onRenamed}
          onDeleted={onDeleted}
          onTypeChanged={onTypeChanged}
        />
      ) : null}
      {makePrivate && artifactId ? <MakePrivateControl ref={privateRef} artifactId={artifactId} {...makePrivate} /> : null}
      {canManageProject && artifactId && onProjectChanged ? (
        <ArtifactProjectControl
          ref={projectRef}
          artifactId={artifactId}
          projectId={projectId}
          projectName={projectNameFor(projects, projectId)}
          projects={projects}
          organizationName={organization?.name ?? null}
          onProjectChanged={onProjectChanged}
        />
      ) : null}
      {canShareOrg && organization && artifactId ? (
        <OrgShareControl
          ref={orgRef}
          artifactId={artifactId}
          organizationId={organization.id}
          organizationName={organization.name}
          button={false}
          onShared={onShared}
          onAudienceChange={onAudienceChange}
        />
      ) : null}
    </>
  );
}
