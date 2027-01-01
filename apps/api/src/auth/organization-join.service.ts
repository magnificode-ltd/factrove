import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { OrganizationsRepository } from "../database/repositories/organizations.repository.js";
import { PrismaService } from "../database/index.js";
import { ENTITLEMENTS, type Entitlements } from "../entitlements/entitlements.js";
import { ensureOrganizationActive } from "../entitlements/organization-access.js";
import { API_CONFIG, automaticJoinEnabled, type ApiConfig } from "../services/api-config.js";
import { ApiErrorException } from "../services/api-error.js";
import { consumeInvitation, normalizeInvitationEmail } from "./invitation-token.js";

type Organization = { id: string; name: string };

type Joiner = { userId: string; sessionId: string };

export type Admission = Joiner & {
  organizationId: string;
  // A pending invitation this membership uses up. It already holds a seat.
  invitationId: string | null;
};

@Injectable()
export class OrganizationJoinService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrganizationsRepository) private readonly organizations: OrganizationsRepository,
    @Inject(ENTITLEMENTS) private readonly entitlements: Entitlements,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  // Called for a session a verified Google sign-in just created with an allowed domain.
  async afterGoogleSignIn(input: Joiner & { hostedDomain: string }): Promise<void> {
    if (!automaticJoinEnabled(this.config)) {
      return;
    }
    // Kept even when joining fails now, so the same session can join from onboarding later.
    await this.organizations.recordGoogleSignIn(this.prisma, input.sessionId, input.hostedDomain);
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await this.lockSession(tx, input);
          await this.joinWithUserLocked(tx, input);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      // A full or suspended organization, or a session another join just ended, is an
      // ordinary answer. Onboarding shows it. Anything else is a failure to log.
      if (!(error instanceof ApiErrorException) || (error.status !== 401 && error.status !== 403)) {
        throw error;
      }
    }
  }

  // A password check that started before an automatic join can create its session after the
  // join ended the others. False means that happened, and the session is gone.
  async confirmPasswordSession(input: Joiner): Promise<boolean> {
    if (!automaticJoinEnabled(this.config)) {
      return true;
    }
    return this.prisma.$transaction(
      async (tx) => {
        // Waits for a join in progress, which holds this row.
        await this.organizations.lockUser(tx, input.userId);
        if (await this.organizations.hasPassword(tx, input.userId)) {
          return true;
        }
        await this.organizations.deleteSession(tx, input.sessionId);
        return false;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  // Reads only. The organization this session could join, before its limit and access are
  // checked. fresh is false when the Google sign-in is too old to join with.
  async offer(
    db: Prisma.TransactionClient | PrismaService,
    joiner: Joiner,
  ): Promise<{ organization: Organization; fresh: boolean } | null> {
    if (!automaticJoinEnabled(this.config)) {
      return null;
    }
    // A password session has no record, so it never gains a membership this way.
    const signIn = await this.organizations.googleSignIn(db, joiner.sessionId);
    if (signIn === null || !this.config.googleAllowedDomains?.includes(signIn.domain)) {
      return null;
    }
    if (await this.organizations.membershipCount(db, joiner.userId) > 0) {
      return null;
    }
    // With several organizations there is no way to pick one. Those people need an invitation.
    const [organizationId, another] = await this.organizations.realOrganizationIds(db, 2);
    if (organizationId === undefined || another !== undefined) {
      return null;
    }
    if (await this.organizations.joinIsBlocked(db, organizationId, joiner.userId)) {
      return null;
    }
    const organization = await this.organizations.organizationIdentity(db, organizationId);
    return organization ? { organization, fresh: signIn.fresh } : null;
  }

  // The caller holds the user row, the same first lock as invitation accept. The organization
  // row comes next, and everything that decides the join is read again under it.
  // The membership ends every other way into the account: someone else may have registered
  // the address with a password before its owner arrived with Google.
  async joinWithUserLocked(tx: Prisma.TransactionClient, joiner: Joiner): Promise<Organization | null> {
    const candidate = await this.offer(tx, joiner);
    if (!candidate?.fresh || !(await this.organizations.lockOrganization(tx, candidate.organization.id))) {
      return null;
    }
    const organizationId = candidate.organization.id;
    if (!(await this.offer(tx, joiner))?.fresh) {
      return null;
    }
    const user = await this.organizations.lockUser(tx, joiner.userId);
    const invitationId = user?.emailVerified
      ? await this.organizations.lockLivePendingInvitationId(tx, organizationId, normalizeInvitationEmail(user.email))
      : null;
    const joined = await this.admit(tx, { ...joiner, organizationId, invitationId });
    await this.organizations.removeEarlierAccess(tx, joiner.userId, joiner.sessionId);
    return joined;
  }

  // The one way a person becomes a member of an existing organization. The caller holds the
  // user row, then the organization row, then the invitation row when there is one.
  async admit(tx: Prisma.TransactionClient, input: Admission): Promise<Organization> {
    await ensureOrganizationActive(this.entitlements, input.organizationId, tx);
    await this.entitlements.assert(
      input.organizationId,
      "members.invite",
      tx,
      input.invitationId === null ? undefined : { invitationId: input.invitationId },
    );
    const organization = await this.organizations.organizationIdentity(tx, input.organizationId);
    if (!organization) {
      throw invalidInvitation();
    }
    await tx.member.create({
      data: {
        id: randomUUID(),
        organizationId: organization.id,
        userId: input.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    if (input.invitationId !== null && !(await consumeInvitation(tx, input.invitationId))) {
      throw invalidInvitation();
    }
    await this.organizations.unblockJoin(tx, organization.id, input.userId);
    const updated = await this.organizations.activateSession(tx, input.sessionId, input.userId, organization.id);
    if (updated !== 1) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
    }
    return { id: organization.id, name: organization.name };
  }

  private async lockSession(tx: Prisma.TransactionClient, joiner: Joiner): Promise<void> {
    const user = await this.organizations.lockUser(tx, joiner.userId);
    if (!user || !(await this.organizations.sessionIsCurrent(tx, joiner.sessionId, joiner.userId))) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
    }
  }
}

export const INVALID_INVITATION_MESSAGE = "This invitation link is not valid.";

function invalidInvitation(): ApiErrorException {
  return new ApiErrorException(404, "INVITATION_INVALID", INVALID_INVITATION_MESSAGE);
}
