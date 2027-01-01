import { Inject, Injectable, Logger } from "@nestjs/common";
import {
  ORGANIZATION_SETTINGS_REQUEST_MESSAGE,
  apiKeyMaxExpiresInChoiceSchema,
  updateOrganizationSettingsRequestSchema,
  type ApiKeyMaxExpiresIn,
  type OrganizationSettings,
  type OrganizationSettingsPreview,
  type UpdateOrganizationSettingsResponse,
} from "@factrove/contracts";
import { Prisma } from "@prisma/client";
import { ActorService, type ActorWithOrganization, type HeaderSource } from "../auth/actor.service.js";
import { createdByUserIdFrom } from "../auth/api-key-scope.js";
import {
  OrganizationsRepository,
  type ShortenableApiKey,
} from "../database/repositories/organizations.repository.js";
import { PrismaService } from "../database/index.js";
import { buildApiKeyShortenedEmail } from "../mail/api-key-shortened-email.js";
import { EMAIL_SENDER, type EmailSender } from "../mail/email-sender.js";
import { API_CONFIG, type ApiConfig } from "./api-config.js";
import { ApiErrorException } from "./api-error.js";

const SESSION_MESSAGE = "Organization settings require a browser session.";
const OWNER_MESSAGE = "Only an owner can change organization settings.";
const EMAIL_CONCURRENCY = 4;

type SessionActor = ActorWithOrganization & { sessionId: string };

@Injectable()
export class OrganizationSettingsService {
  private readonly logger = new Logger(OrganizationSettingsService.name);

  constructor(
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrganizationsRepository) private readonly organizations: OrganizationsRepository,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  async read(request: HeaderSource): Promise<OrganizationSettings> {
    const actor = await this.requireMember(request);
    const maxExpiresIn = await this.organizations.apiKeyMaxExpiresIn(this.prisma, actor.organization.id);
    return { apiKeyMaxExpiresIn: maxExpiresIn as ApiKeyMaxExpiresIn };
  }

  // Writes nothing. The same rule as update decides which keys are listed.
  async preview(
    request: HeaderSource,
    proposed: { apiKeyMaxExpiresIn?: string },
  ): Promise<OrganizationSettingsPreview> {
    const actor = await this.requireOwner(request);
    const maxExpiresIn = readProposedLimit(proposed.apiKeyMaxExpiresIn);
    const organizationId = actor.organization.id;
    return this.prisma.$transaction(async (tx) => {
      const current = await this.organizations.apiKeyMaxExpiresIn(tx, organizationId);
      const rows = shortensKeys(current, maxExpiresIn)
        ? await this.organizations.apiKeysOverLifetime(tx, organizationId, maxExpiresIn)
        : [];
      const expiresAt = rows[0]?.expiresAt ?? await this.organizations.lifetimeEnd(tx, maxExpiresIn);
      const names = await this.organizations.userNames(tx, creatorIds(rows));
      return {
        apiKeyMaxExpiresIn: maxExpiresIn,
        count: rows.length,
        expiresAt: expiresAt.toISOString(),
        apiKeys: rows.map((row) => ({
          id: row.id,
          name: row.name ?? "API key",
          creatorName: names.get(createdByUserIdFrom(row.metadata) ?? "") ?? "Unknown",
        })),
      };
    });
  }

  async update(request: HeaderSource, body: unknown): Promise<UpdateOrganizationSettingsResponse> {
    const actor = await this.requireOwner(request);
    const parsed = updateOrganizationSettingsRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiErrorException(400, "INVALID_REQUEST", ORGANIZATION_SETTINGS_REQUEST_MESSAGE);
    }
    const proposed = parsed.data.apiKeyMaxExpiresIn;
    const organizationId = actor.organization.id;
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Lock order: the acting user, the organization, the membership, then
        // API keys. The organization lock also holds back a key insert.
        await this.lockOwner(tx, actor);
        const current = await this.organizations.apiKeyMaxExpiresIn(tx, organizationId) as ApiKeyMaxExpiresIn;
        const next = proposed === undefined ? current : proposed;
        let shortened: ShortenableApiKey[] = [];
        if (next !== current) {
          await this.organizations.setApiKeyMaxExpiresIn(tx, organizationId, next);
          if (shortensKeys(current, next)) {
            shortened = await this.organizations.shortenApiKeys(tx, organizationId, next);
          }
        }
        return { settings: { apiKeyMaxExpiresIn: next }, shortened };
      },
      // Each statement after the organization lock sees keys inserted before it.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    const maxExpiresIn = result.settings.apiKeyMaxExpiresIn;
    if (maxExpiresIn !== null) {
      await this.notifyCreators(actor, maxExpiresIn, result.shortened);
    }
    return { settings: result.settings, shortenedApiKeys: result.shortened.length };
  }

  // Runs after commit. A failure here does not change the saved limit.
  private async notifyCreators(
    actor: SessionActor,
    maxExpiresIn: number,
    shortened: ShortenableApiKey[],
  ): Promise<void> {
    if (shortened.length === 0) {
      return;
    }
    const organizationId = actor.organization.id;
    try {
      const contacts = await this.organizations.memberContacts(this.prisma, organizationId, creatorIds(shortened));
      for (let start = 0; start < contacts.length; start += EMAIL_CONCURRENCY) {
        await Promise.all(contacts.slice(start, start + EMAIL_CONCURRENCY).map(async (contact) => {
          const keys = shortened.filter((row) => createdByUserIdFrom(row.metadata) === contact.userId);
          const expiresAt = keys[0]?.expiresAt;
          if (!expiresAt) {
            return;
          }
          try {
            await this.email.send(buildApiKeyShortenedEmail({
              email: contact.email,
              organizationName: actor.organization.name,
              keyNames: keys.map((key) => key.name ?? "API key"),
              maxDays: maxExpiresIn / (24 * 60 * 60),
              expiresAt,
              supportEmail: this.config.emailFromAddress,
              siteUrl: this.config.webOrigin,
              logoUrl: this.config.emailLogoUrl,
            }));
          } catch {
            // The provider error can name the address, so it is not logged.
            this.logger.error(`API key expiry email failed for organization ${organizationId} user ${contact.userId}.`);
          }
        }));
      }
    } catch {
      this.logger.error(`API key expiry emails failed for organization ${organizationId}.`);
    }
  }

  private async lockOwner(tx: Prisma.TransactionClient, actor: SessionActor): Promise<void> {
    const user = await this.organizations.lockUser(tx, actor.user.id);
    if (!user || !(await this.organizations.sessionIsCurrent(tx, actor.sessionId, actor.user.id))) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
    }
    if (!(await this.organizations.lockOrganization(tx, actor.organization.id))) {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    const membership = await this.organizations.membershipShare(tx, actor.user.id, actor.organization.id);
    if (membership?.role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
  }

  private async requireMember(request: HeaderSource): Promise<SessionActor> {
    if (this.actors.hasCredentialHeader(request)) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", SESSION_MESSAGE);
    }
    const actor = await this.actors.requireCurrentOrganization(request);
    if (actor.via !== "session" || actor.sessionId === null) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", SESSION_MESSAGE);
    }
    return { ...actor, sessionId: actor.sessionId };
  }

  private async requireOwner(request: HeaderSource): Promise<SessionActor> {
    const actor = await this.requireMember(request);
    const role = await this.organizations.membershipRole(this.prisma, actor.user.id, actor.organization.id);
    if (role !== "owner") {
      throw new ApiErrorException(403, "FORBIDDEN", OWNER_MESSAGE);
    }
    return actor;
  }
}

// Setting a first limit or lowering one shortens keys. Raising, clearing, and
// saving the same value change none.
function shortensKeys(current: number | null, next: number | null): next is number {
  return next !== null && (current === null || next < current);
}

function readProposedLimit(value: string | undefined): NonNullable<ApiKeyMaxExpiresIn> {
  const parsed = apiKeyMaxExpiresInChoiceSchema.safeParse(
    value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : value,
  );
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ORGANIZATION_SETTINGS_REQUEST_MESSAGE);
  }
  return parsed.data;
}

function creatorIds(rows: readonly ShortenableApiKey[]): string[] {
  const ids = rows.map((row) => createdByUserIdFrom(row.metadata)).filter((id): id is string => id !== null);
  return [...new Set(ids)];
}
