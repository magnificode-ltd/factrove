"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FactroveApiError } from "@factrove/api-client";
import type { MemberRemovalPreview, MemberRemovalResult, OrganizationMember } from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { Button } from "@/components/ui/button";

type ArtifactChoice = "transfer" | "delete";
type PrivateChoice = "keep_private" | "share_with_org";

export function RemoveMemberDialog({
  member,
  callerId,
  onClose,
  onRemoved,
}: {
  member: OrganizationMember;
  callerId: string;
  onClose: () => void;
  onRemoved: (result: MemberRemovalResult) => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<MemberRemovalPreview | null>(null);
  const [roster, setRoster] = useState<OrganizationMember[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState<ArtifactChoice | null>(null);
  const [recipientMemberId, setRecipientMemberId] = useState(callerId);
  const [privateArtifacts, setPrivateArtifacts] = useState<PrivateChoice>("keep_private");
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [failure, setFailure] = useState<{ failedToDelete: number; supportEmail: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const client = createWebClient();
        const [nextPreview, members] = await Promise.all([
          client.previewMemberRemoval(member.id),
          loadRoster(client),
        ]);
        if (cancelled) {
          return;
        }
        setPreview(nextPreview);
        setRoster(members.filter((person) => person.id !== member.id));
        setLoadError(null);
      } catch (caught) {
        if (cancelled) {
          return;
        }
        setLoadError(caught instanceof FactroveApiError ? caught.message : "This member could not be loaded.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [member.id]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const count = preview?.artifacts.total ?? 0;
  const transferable = Math.max(0, count - (preview?.artifacts.deleting ?? 0));
  const recipients = roster.length > 0 ? roster : [];
  const selectedRecipient = recipients.some((person) => person.id === recipientMemberId)
    ? recipientMemberId
    : recipients[0]?.id ?? "";
  const confirmCount = choice === "transfer" ? transferable : count;
  const confirmLabel = choice === null ? "Remove" : `Remove and ${choice} ${artifactPhrase(confirmCount)}`;
  const canConfirm = !unavailable && !refreshFailed && preview !== null && choice !== null && (choice === "delete" || selectedRecipient.length > 0) && !pending;

  function markMemberGone() {
    setUnavailable(true);
    setChoice(null);
    setPreview(null);
    setSubmitError("This member was already removed.");
  }

  async function onConfirm() {
    if (!canConfirm || choice === null) {
      return;
    }
    setPending(true);
    setSubmitError(null);
    try {
      const result = await createWebClient().removeOrganizationMember(
        member.id,
        choice === "delete"
          ? { artifacts: "delete", version: preview.version }
          : {
              artifacts: "transfer",
              recipientMemberId: selectedRecipient,
              privateArtifacts: preview.artifacts.private === 0 ? "keep_private" : privateArtifacts,
              version: preview.version,
            },
      );
      onRemoved(result);
      if ((result.artifacts.failedToDelete ?? 0) > 0 && result.artifacts.supportEmail) {
        setFailure({
          failedToDelete: result.artifacts.failedToDelete ?? 0,
          supportEmail: result.artifacts.supportEmail,
        });
        return;
      }
      onClose();
    } catch (caught) {
      if (caught instanceof FactroveApiError && (caught.status === 404 || caught.code === "MEMBER_NOT_FOUND")) {
        markMemberGone();
        return;
      }
      if (caught instanceof FactroveApiError && caught.status === 409 && caught.code === "MEMBER_CHANGED") {
        try {
          const client = createWebClient();
          const [next, members] = await Promise.all([
            client.previewMemberRemoval(member.id),
            loadRoster(client),
          ]);
          setPreview(next);
          setRoster(members.filter((person) => person.id !== member.id));
          setChoice(null);
          setSubmitError("Those artifacts changed. Review the new count before removing this member.");
        } catch (refreshError) {
          if (refreshError instanceof FactroveApiError && refreshError.status === 404) {
            markMemberGone();
            return;
          }
          setRefreshFailed(true);
          setChoice(null);
          setSubmitError("The member list could not be refreshed. Close this dialog and try again.");
        }
        return;
      }
      setSubmitError(caught instanceof FactroveApiError ? caught.message : "This member could not be removed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink/40 p-4 sm:items-center" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="max-h-[min(40rem,calc(100dvh-2rem))] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-sm ring-1 ring-foreground/10"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id={titleId} className="text-2xl font-semibold text-ink">
          Remove {member.name}
        </h2>
        {loadError ? (
          <p role="alert" className="mt-4 text-base text-destructive">
            {loadError}
          </p>
        ) : null}
        {!preview && !loadError ? <p className="mt-4 text-base text-muted-foreground">Checking this member's artifacts.</p> : null}
        {preview ? (
          <div className="mt-4 grid gap-5">
            <p className="text-base leading-relaxed text-muted-foreground">{countSentence(member.name, preview)}</p>
            <fieldset className="grid gap-2">
              <legend className="text-sm font-medium text-ink">Artifacts</legend>
              <label className="flex items-start gap-3 rounded-xl px-3 py-2 ring-1 ring-foreground/10">
                <input
                  className="mt-1"
                  type="radio"
                  name="artifact-action"
                  checked={choice === "transfer"}
                  onChange={() => setChoice("transfer")}
                />
                <span>
                  <span className="block font-medium text-ink">Transfer artifacts</span>
                  <span className="block text-sm text-muted-foreground">Give them to someone who is staying. Projects they created move to that recipient too.</span>
                </span>
              </label>
              <label className="flex items-start gap-3 rounded-xl px-3 py-2 ring-1 ring-foreground/10">
                <input
                  className="mt-1"
                  type="radio"
                  name="artifact-action"
                  checked={choice === "delete"}
                  onChange={() => setChoice("delete")}
                />
                <span>
                  <span className="block font-medium text-ink">Delete artifacts</span>
                  <span className="block text-sm text-muted-foreground">
                    {deleteWarning(preview)}
                  </span>
                  <span className="block text-sm text-muted-foreground">Projects they created stay in the organization and become owned by you, so you can manage them on Projects.</span>
                </span>
              </label>
            </fieldset>
            {choice === "transfer" ? (
              <div className="grid gap-4">
                <label className="grid gap-2 text-sm font-medium text-ink" htmlFor="removal-recipient">
                  Give the artifacts to
                  <select
                    id="removal-recipient"
                    className="h-11 rounded-lg bg-white px-3 text-base font-normal text-ink ring-1 ring-foreground/15"
                    value={selectedRecipient}
                    onChange={(event) => setRecipientMemberId(event.target.value)}
                  >
                    {recipients.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                        {person.id === callerId ? " (you)" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {preview.artifacts.private > 0 ? (
                  <fieldset className="grid gap-2">
                    <legend className="text-sm font-medium text-ink">Private artifacts</legend>
                    <label className="flex items-center gap-3 text-sm text-ink">
                      <input
                        type="radio"
                        name="private-artifacts"
                        checked={privateArtifacts === "keep_private"}
                        onChange={() => setPrivateArtifacts("keep_private")}
                      />
                      Keep private for the recipient
                    </label>
                    <label className="flex items-center gap-3 text-sm text-ink">
                      <input
                        type="radio"
                        name="private-artifacts"
                        checked={privateArtifacts === "share_with_org"}
                        onChange={() => setPrivateArtifacts("share_with_org")}
                      />
                      Share all with the organization
                    </label>
                  </fieldset>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {submitError ? (
          <p role="alert" className="mt-4 text-base text-destructive">
            {submitError}
          </p>
        ) : null}
        {failure ? (
          <p role="alert" className="mt-4 text-base text-ink">
            {failure.failedToDelete === 1 ? "1 artifact couldn't" : `${failure.failedToDelete} artifacts couldn't`} be deleted. Contact support at {failure.supportEmail}.
          </p>
        ) : null}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="h-11 bg-white" onClick={onClose}>
            {failure ? "Close" : "Cancel"}
          </Button>
          {failure || unavailable ? null : (
            <button
              type="button"
              className={
                choice === "delete"
                  ? "inline-flex h-11 items-center justify-center rounded-lg bg-[#9d2c3a]/10 px-4 text-sm font-medium text-[#9d2c3a] hover:bg-[#9d2c3a]/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-peri-d disabled:opacity-50"
                  : "inline-flex h-11 items-center justify-center rounded-lg bg-peri-d px-4 text-sm font-medium text-white hover:bg-peri-press focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-peri-d disabled:opacity-50"
              }
              disabled={!canConfirm}
              onClick={() => void onConfirm()}
            >
              {confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

async function loadRoster(client: ReturnType<typeof createWebClient>): Promise<OrganizationMember[]> {
  const members: OrganizationMember[] = [];
  let cursor: string | null = null;
  do {
    const page = await client.listOrganizationMembers(cursor ? { cursor, limit: 50 } : { limit: 50 });
    members.push(...page.members);
    cursor = page.nextCursor;
  } while (cursor);
  return members;
}

function artifactPhrase(count: number): string {
  return `${count} ${count === 1 ? "artifact" : "artifacts"}`;
}

function countSentence(name: string, preview: MemberRemovalPreview): string {
  const { total, private: privateCount, orgShared, withPublicLink, deleting } = preview.artifacts;
  if (total === 0) {
    return `${name} has no artifacts.`;
  }
  const deletingText = deleting === 0
    ? ""
    : deleting === 1
      ? " 1 is already being deleted and will not be transferred."
      : ` ${deleting} are already being deleted and will not be transferred.`;
  return `${name} has ${artifactPhrase(total)}. ${privateCount} ${privateCount === 1 ? "is" : "are"} private, ${orgShared} ${orgShared === 1 ? "is" : "are"} shared with the organization, and ${withPublicLink} ${withPublicLink === 1 ? "has" : "have"} a public link.${deletingText}`;
}

function deleteWarning(preview: MemberRemovalPreview): string {
  const count = preview.artifacts.total;
  if (count === 0) {
    return "This member has no artifacts.";
  }
  const links = preview.artifacts.withPublicLink;
  if (links === 0) {
    return `${artifactPhrase(count)} will be deleted.`;
  }
  const linkPhrase = links === 1 ? "1 public link" : `${links} public links`;
  return `${artifactPhrase(count)} and ${linkPhrase} will be lost.`;
}
