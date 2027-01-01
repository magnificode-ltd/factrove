import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
  REMOVE_MEMBER_REQUEST_MESSAGE,
  removeMemberRequestSchema,
  type MemberRemovalPreview,
  type MemberRemovalResult,
} from "@factrove/contracts";
import { Prisma } from "@prisma/client";
import { normalizeInvitationEmail } from "../auth/invitation-token.js";
import { ActorService, type HeaderSource } from "../auth/actor.service.js";
import {
  OrganizationsRepository,
  type LockedMember,
  type MemberArtifactCounts,
  type MemberArtifactRow,
} from "../database/repositories/organizations.repository.js";
import { PrismaService } from "../database/index.js";
import { EMAIL_SENDER, type EmailSender } from "../mail/email-sender.js";
import {
  buildMemberRemovalNoticeEmail,
  buildMemberRemovalRecipientEmail,
} from "../mail/member-removal-email.js";
import { API_CONFIG, type ApiConfig } from "./api-config.js";
import { ApiErrorException } from "./api-error.js";
import { ArtifactsService } from "./artifacts.service.js";

const SESSION_MESSAGE = "Removing a member requires a browser session.";
const OWNER_MESSAGE = "Only an owner can remove a member.";
const SELF_MESSAGE = "You cannot remove yourself.";
const OWNER_TARGET_MESSAGE = "An owner cannot be removed.";
const NOT_FOUND_MESSAGE = "Member was not found.";
const CHANGED_MESSAGE = "That member changed. Refresh and try again.";
const RECIPIENT_MESSAGE = "Choose a current member of this organization.";

type OwnerActor = {
  user: { id: string; name: string };
  organization: { id: string; name: string };
  sessionId: string;
};

type RemovalChoice =
  | { action: "transfer"; recipientMemberId: string; privateArtifacts: "keep_private" | "share_with_org"; version: string }
  | { action: "delete"; version: string };

type CommittedRemoval = {
  auditId: string;
  organizationId: string;
  organizationName: string;
  actorName: string;
  actorMemberId: string;
  removed: LockedMember;
  artifactIds: string[];
  deleteIds: string[];
  choice: RemovalChoice;
  recipient: LockedMember | null;
};

@Injectable()
export class MemberRemovalService {
  private readonly logger = new Logger(MemberRemovalService.name);

  constructor(
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrganizationsRepository) private readonly organizations: OrganizationsRepository,
    @Inject(ArtifactsService) private readonly artifacts: ArtifactsService,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  async preview(request: HeaderSource, memberId: string): Promise<MemberRemovalPreview> {
    const actor = await this.requireOwner(request);
    const id = readMemberId(memberId);
    return this.prisma.$transaction(async (tx) => {
      // Same first locks as listing members: the acting user, then that membership.
      // The target membership is shared, not updated. This read does not lock
      // organization or artifact rows, and it writes nothing.
      await this.lockActor(tx, actor);
      const target = await this.organizations.readMember(tx, id, actor.organization.id);
      if (!target) {
        throw new ApiErrorException(404, "MEMBER_NOT_FOUND", NOT_FOUND_MESSAGE);
      }
      this.rejectTarget(actor, target);
      const artifacts = await this.organizations.listMemberArtifacts(tx, target.userId, actor.organization.id, false);
      return {
        member: { id: target.id, name: target.name },
        artifacts: countsFrom(artifacts),
        version: artifactSetVersion(artifacts),
      };
    });
  }

  async remove(request: HeaderSource, memberId: string, body: unknown): Promise<MemberRemovalResult> {
    const actor = await this.requireOwner(request);
    const id = readMemberId(memberId);
    const choice = readChoice(body);
    const committed = await this.commitRemoval(actor, id, choice);
    const failedToDelete = await this.deleteAfterCommit(committed);
    await this.sendAfterCommit(committed);
    if (choice.action === "transfer") {
      return {
        removed: true,
        artifacts: {
          action: "transfer",
          count: committed.artifactIds.length - committed.deleteIds.length,
          recipientMemberId: choice.recipientMemberId,
          ...(committed.deleteIds.length === 0 ? {} : {
            failedToDelete,
            supportEmail: this.config.emailFromAddress,
          }),
        },
      };
    }
    return {
      removed: true,
      artifacts: {
        action: "delete",
        count: committed.artifactIds.length,
        failedToDelete,
        supportEmail: this.config.emailFromAddress,
      },
    };
  }

  private async commitRemoval(actor: OwnerActor, memberId: string, choice: RemovalChoice): Promise<CommittedRemoval> {
    try {
      return await this.prisma.$transaction((tx) => this.removeLocked(tx, actor, memberId, choice));
    } catch (error) {
      if (error instanceof ApiErrorException || !isDeadlock(error)) {
        throw error;
      }
    }
    return this.prisma.$transaction((tx) => this.removeLocked(tx, actor, memberId, choice));
  }

  private async removeLocked(
    tx: Prisma.TransactionClient,
    actor: OwnerActor,
    memberId: string,
    choice: RemovalChoice,
  ): Promise<CommittedRemoval> {
    // Lock order, shared with an invitation send, an upload, a legacy key bind,
    // and a cross-organization share:
    // 1. User rows in ascending id order. That is the acting user, the member
    //    being removed, and, for a transfer, the recipient. Reassignment drops
    //    the removed user's creator reference, so that user is locked here.
    // 2. Organization rows in ascending id order. This removal locks one. A
    //    share that can change organization_id locks every organization it
    //    references before its artifact.
    // 3. The acting membership, then the target membership, then the recipient.
    // 4. The removed member's artifact rows in id order.
    // 5. The removed member's project rows, reassigned by a scoped update.
    // 6. API keys for this organization.
    // Taking a later step before an earlier one can deadlock a transfer, an
    // upload, a key bind, or a share.
    const peekedTarget = await this.organizations.peekMember(tx, memberId, actor.organization.id);
    const peekedRecipient = choice.action === "transfer"
      ? await this.organizations.peekMember(tx, choice.recipientMemberId, actor.organization.id)
      : null;
    const userIds = [actor.user.id];
    if (peekedTarget) {
      userIds.push(peekedTarget.userId);
    }
    if (peekedRecipient) {
      userIds.push(peekedRecipient.userId);
    }
    for (const userId of [...new Set(userIds)].sort()) {
      const user = await this.organizations.lockUser(tx, userId);
      if (userId === actor.user.id && (!user || !(await this.organizations.sessionIsCurrent(tx, actor.sessionId, actor.user.id)))) {
        throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
      }
    }
    const organization = await this.organizations.lockOrganization(tx, actor.organization.id);
    if (!organization) {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    const actorMemberId = await this.actingMembership(tx, actor);
    const target = await this.organizations.lockMember(tx, memberId, actor.organization.id);
    if (!target) {
      await this.missingMember(tx, actor.organization.id, memberId);
      throw new ApiErrorException(404, "MEMBER_NOT_FOUND", NOT_FOUND_MESSAGE);
    }
    this.rejectTarget(actor, target);
    const recipient = choice.action === "transfer"
      ? await this.lockRecipient(tx, actor.organization.id, target, choice.recipientMemberId)
      : null;
    const projectIds = await this.organizations.memberProjectIds(tx, target.userId, actor.organization.id);
    const artifacts = await this.organizations.lockMemberArtifacts(tx, target.userId, actor.organization.id);
    const artifactIds = artifacts.map((row) => row.id);
    if (artifactSetVersion(artifacts) !== choice.version) {
      throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
    }
    const claimedIds = artifacts.filter((row) => row.deleting).map((row) => row.id);
    const freeIds = artifacts.filter((row) => !row.deleting).map((row) => row.id);
    const auditId = randomUUID();
    const identity = await this.organizations.organizationIdentity(tx, actor.organization.id);
    const actorName = (await this.organizations.userName(tx, actor.user.id)) ?? actor.user.name;
    await this.organizations.insertMemberRemovalAudit(tx, {
      id: auditId,
      organizationId: actor.organization.id,
      actorUserId: actor.user.id,
      actorMemberId,
      removedUserId: target.userId,
      removedMemberId: target.id,
      action: choice.action,
      recipientUserId: recipient?.userId ?? null,
      recipientMemberId: recipient?.id ?? null,
      privateArtifacts: choice.action === "transfer" ? choice.privateArtifacts : null,
      artifactIds,
    });
    if (choice.action === "transfer") {
      const reassignedProjects = await this.organizations.reassignMemberProjects(tx, {
        ids: projectIds,
        fromUserId: target.userId,
        organizationId: actor.organization.id,
        toUserId: recipient?.userId ?? actor.user.id,
      });
      if (Number(reassignedProjects) !== projectIds.length) {
        throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
      }
      const reassigned = await this.organizations.reassignMemberArtifacts(tx, {
        ids: freeIds,
        fromUserId: target.userId,
        organizationId: actor.organization.id,
        toUserId: recipient?.userId ?? actor.user.id,
        privateArtifacts: choice.privateArtifacts,
      });
      if (Number(reassigned) !== freeIds.length) {
        throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
      }
      await this.artifacts.attachDeletionAudit(tx, claimedIds, auditId);
    } else {
      const reassignedProjects = await this.organizations.reassignMemberProjects(tx, {
        ids: projectIds,
        fromUserId: target.userId,
        organizationId: actor.organization.id,
        toUserId: actor.user.id,
      });
      if (Number(reassignedProjects) !== projectIds.length) {
        throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
      }
      const claimedNow = await this.artifacts.claimArtifactsForRemoval(tx, {
        ids: artifactIds,
        token: randomUUID(),
        fromUserId: target.userId,
        toUserId: actor.user.id,
        organizationId: actor.organization.id,
        auditId,
      });
      if (claimedNow !== artifactIds.length) {
        throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
      }
    }
    const removed = await this.organizations.deleteMembership(tx, target.id, actor.organization.id);
    if (Number(removed) !== 1) {
      throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
    }
    await this.organizations.invalidateMemberApiKeys(tx, actor.organization.id, target.userId, target.id);
    // Written whatever the sign-in settings are, so turning automatic joining on later
    // does not readmit someone removed before that.
    await this.organizations.blockJoin(tx, actor.organization.id, target.userId);
    // An invitation sent before the removal must not bring them back.
    await this.organizations.cancelInvitationsFor(tx, actor.organization.id, normalizeInvitationEmail(target.email));
    return {
      auditId,
      organizationId: actor.organization.id,
      organizationName: identity?.name ?? actor.organization.name,
      actorName,
      actorMemberId,
      removed: target,
      artifactIds,
      deleteIds: choice.action === "delete" ? artifactIds : claimedIds,
      choice,
      recipient,
    };
  }

  private async deleteAfterCommit(committed: CommittedRemoval): Promise<number> {
    let failed = 0;
    for (const artifactId of committed.deleteIds) {
      try {
        const outcome = await this.artifacts.completeDeletion(artifactId, committed.auditId, null);
        if (outcome === "deleted") {
          continue;
        }
        const still = await this.readFinishedRow(artifactId);
        if (still === "gone") {
          await this.artifacts.noteDeleted(committed.auditId, artifactId);
          continue;
        }
        failed += 1;
        this.logDeleteFailure(committed.organizationId, artifactId);
      } catch {
        const still = await this.readFinishedRow(artifactId);
        if (still === "gone") {
          await this.artifacts.noteDeleted(committed.auditId, artifactId).catch(() => undefined);
          continue;
        }
        failed += 1;
        this.logDeleteFailure(committed.organizationId, artifactId);
      }
    }
    return failed;
  }

  private async readFinishedRow(artifactId: string): Promise<"present" | "gone" | "unknown"> {
    try {
      const still = await this.artifacts.findArtifact(artifactId);
      return still ? "present" : "gone";
    } catch {
      return "unknown";
    }
  }

  private logDeleteFailure(organizationId: string, artifactId: string): void {
    this.logger.error(`Artifact delete failed for organization ${organizationId} artifact ${artifactId}.`);
  }

  private async sendAfterCommit(committed: CommittedRemoval): Promise<void> {
    const supportEmail = this.config.emailFromAddress;
    const siteUrl = this.config.webOrigin;
    const logoUrl = this.config.emailLogoUrl;
    if (committed.choice.action === "transfer" && committed.recipient) {
      await this.sendOne(
        buildMemberRemovalRecipientEmail({
          email: committed.recipient.email,
          ownerName: committed.actorName,
          memberName: committed.removed.name,
          organizationName: committed.organizationName,
          artifactCount: committed.artifactIds.length - committed.deleteIds.length,
          supportEmail,
          siteUrl,
          logoUrl,
        }),
        committed.organizationId,
        committed.recipient.id,
      );
    }
    await this.sendOne(
      buildMemberRemovalNoticeEmail({
        email: committed.removed.email,
        organizationName: committed.organizationName,
        artifactCount: committed.choice.action === "delete"
          ? committed.artifactIds.length
          : committed.artifactIds.length - committed.deleteIds.length,
        action: committed.choice.action,
        recipientName: committed.recipient?.name ?? "",
        supportEmail,
        siteUrl,
        logoUrl,
      }),
      committed.organizationId,
      committed.removed.id,
    );
  }

  private async sendOne(
    message: Parameters<EmailSender["send"]>[0],
    organizationId: string,
    memberId: string,
  ): Promise<void> {
    try {
      await this.email.send(message);
    } catch {
      this.logger.error(`Removal email failed for organization ${organizationId} member ${memberId}.`);
    }
  }

  private async actingMembership(tx: Prisma.TransactionClient, actor: OwnerActor): Promise<string> {
    const membership = await this.organizations.membershipShare(tx, actor.user.id, actor.organization.id);
    if (!membership || membership.role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    return membership.id;
  }

  private async lockActor(tx: Prisma.TransactionClient, actor: OwnerActor): Promise<string> {
    const user = await this.organizations.lockUser(tx, actor.user.id);
    if (!user || !(await this.organizations.sessionIsCurrent(tx, actor.sessionId, actor.user.id))) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
    }
    const membership = await this.organizations.membershipShare(tx, actor.user.id, actor.organization.id);
    if (!membership || membership.role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    return membership.id;
  }

  private async lockRecipient(
    tx: Prisma.TransactionClient,
    organizationId: string,
    target: LockedMember,
    recipientMemberId: string,
  ): Promise<LockedMember> {
    if (recipientMemberId === target.id) {
      throw new ApiErrorException(400, "INVALID_REQUEST", RECIPIENT_MESSAGE);
    }
    const recipient = await this.organizations.lockMember(tx, recipientMemberId, organizationId);
    if (!recipient) {
      if (await this.organizations.memberWasRemoved(tx, organizationId, recipientMemberId)) {
        throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
      }
      throw new ApiErrorException(400, "INVALID_REQUEST", RECIPIENT_MESSAGE);
    }
    return recipient;
  }

  private async missingMember(tx: Prisma.TransactionClient, organizationId: string, memberId: string): Promise<never> {
    if (await this.organizations.memberWasRemoved(tx, organizationId, memberId)) {
      throw new ApiErrorException(409, "MEMBER_CHANGED", CHANGED_MESSAGE);
    }
    throw new ApiErrorException(404, "MEMBER_NOT_FOUND", NOT_FOUND_MESSAGE);
  }

  private rejectTarget(actor: OwnerActor, target: LockedMember): void {
    if (target.userId === actor.user.id) {
      throw new ApiErrorException(403, "FORBIDDEN", SELF_MESSAGE);
    }
    if (target.role === "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_TARGET_MESSAGE);
    }
  }

  private async requireOwner(request: HeaderSource): Promise<OwnerActor> {
    if (this.actors.hasCredentialHeader(request)) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", SESSION_MESSAGE);
    }
    const actor = await this.actors.requireCurrentOrganization(request);
    if (actor.via !== "session" || actor.sessionId === null) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", SESSION_MESSAGE);
    }
    const role = await this.organizations.membershipRole(this.prisma, actor.user.id, actor.organization.id);
    if (role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    return {
      user: actor.user,
      organization: actor.organization,
      sessionId: actor.sessionId,
    };
  }
}

function readMemberId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length === 0 || trimmed !== id || trimmed.length > 200) {
    throw new ApiErrorException(404, "MEMBER_NOT_FOUND", NOT_FOUND_MESSAGE);
  }
  return trimmed;
}

function readChoice(body: unknown): RemovalChoice {
  const parsed = removeMemberRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", REMOVE_MEMBER_REQUEST_MESSAGE);
  }
  if (parsed.data.artifacts === "transfer") {
    return {
      action: "transfer",
      recipientMemberId: parsed.data.recipientMemberId,
      privateArtifacts: parsed.data.privateArtifacts,
      version: parsed.data.version,
    };
  }
  return { action: "delete", version: parsed.data.version };
}

export function artifactSetVersion(artifacts: readonly MemberArtifactRow[]): string {
  const lines = [...artifacts]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((row) => `${row.id}\t${row.accessType}\t${row.hasPublicLink ? "1" : "0"}\t${row.deleting ? "1" : "0"}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function countsFrom(artifacts: readonly MemberArtifactRow[]): MemberArtifactCounts {
  return {
    total: artifacts.length,
    private: artifacts.filter((row) => row.accessType === "private").length,
    orgShared: artifacts.filter((row) => row.accessType === "org_shared").length,
    withPublicLink: artifacts.filter((row) => row.hasPublicLink).length,
    deleting: artifacts.filter((row) => row.deleting).length,
  };
}

function isDeadlock(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2034") {
      return true;
    }
    const code = typeof error.meta?.code === "string" ? error.meta.code : "";
    return error.code === "P2010" && (code === "40P01" || code === "40001");
  }
  return false;
}
