import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  CREATE_ORGANIZATION_REQUEST_MESSAGE,
  ORGANIZATION_NAME_MESSAGE,
  normalizeOrganizationName,
  type CreateOrganizationResponse,
  type OnboardingStatus,
} from "@factrove/contracts";
import { Prisma } from "@prisma/client";
import { OrganizationsRepository } from "../database/repositories/organizations.repository.js";
import { PrismaService } from "../database/index.js";
import { API_CONFIG, type ApiConfig } from "../services/api-config.js";
import { ApiErrorException } from "../services/api-error.js";
import { readAssignedClientIp } from "./client-ip.js";
import { ActorService, type HeaderSource } from "./actor.service.js";
import { OrganizationJoinService } from "./organization-join.service.js";
import { organizationSlugCandidates } from "./organization-slug.js";

type JsonRequest = HeaderSource & {
  body?: unknown;
};

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;
const CLOSED_MESSAGE = "Ask an owner to invite you.";
const EXPIRED_MESSAGE = "Continue with Google again to join.";
const EXISTS_MESSAGE = "You already belong to an organization.";

@Injectable()
export class CreateFirstOrganizationService {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrganizationsRepository) private readonly organizations: OrganizationsRepository,
    @Inject(OrganizationJoinService) private readonly joins: OrganizationJoinService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  async status(request: HeaderSource): Promise<OnboardingStatus> {
    const { userId, sessionId } = await this.requireSession(request);
    if (await this.creationOpen()) {
      return { creation: "open", join: null, signInAgain: false };
    }
    const offer = await this.joins.offer(this.prisma, { userId, sessionId });
    return {
      creation: "closed",
      join: offer?.fresh ? { organization: { name: offer.organization.name } } : null,
      signInAgain: offer !== null && !offer.fresh,
    };
  }

  // False once SINGLE_ORGANIZATION is on and the organization exists.
  async creationOpen(db: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    return !this.config.singleOrganization || (await this.organizations.realOrganizationIds(db, 1)).length === 0;
  }

  async join(request: HeaderSource, now = Date.now()): Promise<CreateOrganizationResponse> {
    this.limit(request, now);
    const { userId, sessionId } = await this.requireSession(request);
    const organization = await this.prisma.$transaction(async (tx) => {
      await this.lockUserWithoutMembership(tx, userId);
      const joined = await this.joins.joinWithUserLocked(tx, { userId, sessionId });
      if (!joined) {
        throw await this.closed(tx, { userId, sessionId });
      }
      return joined;
    });
    return { organization };
  }

  async create(request: JsonRequest, readBody: () => unknown, now = Date.now()): Promise<CreateOrganizationResponse> {
    this.limit(request, now);
    const { userId, sessionId } = await this.requireSession(request);
    const name = readOrganizationName(readBody());
    const created = await this.prisma.$transaction(async (tx) => {
      // The advisory lock comes before the user row. Nothing holds a row lock while waiting for it.
      if (this.config.singleOrganization) {
        await this.organizations.lockSingleOrganization(tx);
      }
      await this.lockUserWithoutMembership(tx, userId);
      if (!(await this.creationOpen(tx))) {
        // Someone else created it first. An eligible person still ends up in it.
        const joined = await this.joins.joinWithUserLocked(tx, { userId, sessionId });
        if (joined) {
          return joined;
        }
        throw await this.closed(tx, { userId, sessionId });
      }
      const organization = await insertOrganization(tx, name);
      await tx.member.create({
        data: {
          id: randomUUID(),
          organizationId: organization.id,
          userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      const updated = await tx.session.updateMany({
        where: { id: sessionId, userId },
        data: { activeOrganizationId: organization.id },
      });
      if (updated.count !== 1) {
        throw new ApiErrorException(401, "UNAUTHENTICATED", "Sign in to continue.");
      }
      return organization;
    });
    return { organization: { id: created.id, name: created.name } };
  }

  private async closed(
    tx: Prisma.TransactionClient,
    joiner: { userId: string; sessionId: string },
  ): Promise<ApiErrorException> {
    const offer = await this.joins.offer(tx, joiner);
    const message = offer && !offer.fresh ? EXPIRED_MESSAGE : CLOSED_MESSAGE;
    return new ApiErrorException(403, "ORGANIZATION_CREATION_CLOSED", message);
  }

  private async requireSession(request: HeaderSource): Promise<{ userId: string; sessionId: string }> {
    const actor = await this.actors.requireActor(request);
    if (actor.via !== "session" || actor.sessionId === null) {
      throw new ApiErrorException(401, "UNAUTHENTICATED", "Organization setup requires a browser session.");
    }
    return { userId: actor.user.id, sessionId: actor.sessionId };
  }

  private async lockUserWithoutMembership(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await this.organizations.lockUser(tx, userId);
    if (await tx.member.count({ where: { userId } }) > 0) {
      throw new ApiErrorException(409, "ORGANIZATION_EXISTS", EXISTS_MESSAGE);
    }
  }

  private limit(request: HeaderSource, now: number): void {
    // configureHttpApp assigns this header from the socket and drops a caller-supplied value.
    const key = readAssignedClientIp(request.headers) ?? "unknown";
    const recent = (this.attempts.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
    if (recent.length >= MAX_ATTEMPTS) {
      const oldest = recent[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000));
      this.attempts.set(key, recent);
      throw new ApiErrorException(429, "RATE_LIMITED", "Too many organization creates. Try again later.", retryAfterSeconds);
    }
    recent.push(now);
    this.attempts.set(key, recent);
  }
}

async function insertOrganization(
  tx: Prisma.TransactionClient,
  name: string,
): Promise<{ id: string; name: string }> {
  const candidates = organizationSlugCandidates(name, () => randomBytes(3).toString("hex"));
  for (const slug of candidates) {
    await tx.$executeRaw`SAVEPOINT organization_slug`;
    try {
      const created = await tx.organization.create({
        data: {
          id: randomUUID(),
          name,
          slug,
          createdAt: new Date(),
        },
        select: { id: true, name: true },
      });
      await tx.$executeRaw`RELEASE SAVEPOINT organization_slug`;
      return created;
    } catch (error) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT organization_slug`;
      if (!isSlugConflict(error)) {
        throw error;
      }
    }
  }
  throw new ApiErrorException(500, "INTERNAL_ERROR", "The organization could not be created.");
}

function isSlugConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function readOrganizationName(body: unknown): string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "The request is invalid.");
  }
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "name" || typeof record.name !== "string") {
    throw new ApiErrorException(400, "INVALID_REQUEST", CREATE_ORGANIZATION_REQUEST_MESSAGE);
  }
  const name = normalizeOrganizationName(record.name);
  if (name === null) {
    throw new ApiErrorException(400, "INVALID_REQUEST", ORGANIZATION_NAME_MESSAGE);
  }
  return name;
}
