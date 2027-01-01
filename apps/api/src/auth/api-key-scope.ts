import {
  API_KEY_EXPIRES_IN_30_DAYS,
  API_KEY_EXPIRES_IN_365_DAYS,
  API_KEY_EXPIRES_IN_90_DAYS,
  API_KEY_EXPIRES_IN_CHOICES,
  apiKeyDefaultExpiresIn,
} from "@factrove/contracts";
import type { PrismaClient } from "@prisma/client";
import { APIError } from "better-auth/api";

export const API_KEY_NOT_FOUND_MESSAGE = "API Key not found";
export const API_KEY_EXPIRES_IN_MESSAGE =
  `expiresIn must be ${API_KEY_EXPIRES_IN_30_DAYS} (30 days), ${API_KEY_EXPIRES_IN_90_DAYS} (90 days), ${API_KEY_EXPIRES_IN_365_DAYS} (365 days), or null.`;
export const API_KEY_LIFETIME_OVER_LIMIT_CODE = "API_KEY_LIFETIME_OVER_LIMIT";
const API_KEY_MEMBERSHIP_MESSAGE = "API key management requires one membership in this organization.";

type JsonRecord = Record<string, unknown>;

export type ApiKeyRequestContext = {
  path?: string;
  body?: unknown;
  query?: unknown;
};

export type ScopedApiKeyRequest = {
  body?: unknown;
  query?: unknown;
};

// Create and list ignore an organization id from the client. The active
// organization is the scope. Delete, get, and update of a key outside that
// organization are the same 404 as a missing key.
export async function scopeOrganizationApiKeyRequest(
  ctx: ApiKeyRequestContext,
  input: {
    prisma: PrismaClient;
    userId: string;
    organizationId: string;
    // Called when a create request omitted expiresIn.
    onDefaultLifetime?: () => void;
  },
): Promise<ScopedApiKeyRequest | undefined> {
  const action = apiKeyAction(ctx.path);
  if (action === "create") {
    const memberId = await membershipIdForApiKey(input.prisma, input.userId, input.organizationId);
    const maxExpiresIn = await organizationMaxExpiresIn(input.prisma, input.organizationId);
    if (!hasExpiresIn(ctx.body)) {
      input.onDefaultLifetime?.();
    }
    return { body: scopedCreateBody(ctx.body, input.userId, memberId, input.organizationId, maxExpiresIn) };
  }
  if (action === "list") {
    return { query: scopedListQuery(ctx.query, input.organizationId) };
  }
  if (action === "delete" || action === "get" || action === "update") {
    await rejectKeyOutsideOrganization(ctx, input.prisma, input.organizationId, action);
  }
  if (action === "update") {
    return { body: immutableApiKeyMetadata(ctx.body) };
  }
  return undefined;
}

export function createdByUserIdFrom(metadata: unknown): string | null {
  return metadataString(metadata, "createdByUserId");
}

export function createdByMemberIdFrom(metadata: unknown): string | null {
  return metadataString(metadata, "createdByMemberId");
}

function metadataString(metadata: unknown, key: "createdByUserId" | "createdByMemberId"): string | null {
  const parsed = parseMetadata(metadata);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const value = parsed[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

// Metadata is server-owned. A client createdByUserId or createdByMemberId is
// replaced with the session user and that user's current membership row.
function scopedCreateBody(
  body: unknown,
  userId: string,
  memberId: string,
  organizationId: string,
  maxExpiresIn: number | null,
): JsonRecord {
  const next = isRecord(body) ? body : {};
  delete next.userId;
  next.organizationId = organizationId;
  next.metadata = { createdByUserId: userId, createdByMemberId: memberId };
  const expiresIn = apiKeyExpiresIn(next, maxExpiresIn);
  next.expiresIn = expiresIn;
  return next;
}

// Omitted means 90 days, or the organization limit when that is shorter. null
// means no expiry. Other values, and values over the limit, are rejected before
// the plugin stores a key. The insert checks the limit again under a lock.
export function apiKeyExpiresIn(body: unknown, maxExpiresIn: number | null = null): number | null {
  if (!hasExpiresIn(body)) {
    return apiKeyDefaultExpiresIn(maxExpiresIn);
  }
  const value = (body as JsonRecord).expiresIn;
  if (value !== null && !(typeof value === "number" && isExpiresInChoice(value))) {
    throw new APIError("BAD_REQUEST", {
      message: API_KEY_EXPIRES_IN_MESSAGE,
    });
  }
  if (maxExpiresIn !== null && (value === null || value > maxExpiresIn)) {
    throw apiKeyLifetimeOverLimit(maxExpiresIn);
  }
  return value;
}

export function apiKeyLifetimeOverLimit(maxExpiresIn: number): APIError {
  const days = maxExpiresIn / (24 * 60 * 60);
  return new APIError("BAD_REQUEST", {
    message: `This organization limits API keys to ${days} days. Send expiresIn ${maxExpiresIn} or less. null (no expiry) is not allowed.`,
    code: API_KEY_LIFETIME_OVER_LIMIT_CODE,
  });
}

function hasExpiresIn(body: unknown): boolean {
  return isRecord(body) && body.expiresIn !== undefined;
}

function isExpiresInChoice(value: number): value is (typeof API_KEY_EXPIRES_IN_CHOICES)[number] {
  return (API_KEY_EXPIRES_IN_CHOICES as readonly number[]).includes(value);
}

async function membershipIdForApiKey(
  prisma: PrismaClient,
  userId: string,
  organizationId: string,
): Promise<string> {
  const rows = await prisma.member.findMany({
    where: { userId, organizationId },
    select: { id: true },
    take: 2,
  });
  const memberId = rows.length === 1 ? rows[0]?.id : null;
  if (!memberId) {
    throw new APIError("FORBIDDEN", {
      message: API_KEY_MEMBERSHIP_MESSAGE,
    });
  }
  return memberId;
}

async function organizationMaxExpiresIn(prisma: PrismaClient, organizationId: string): Promise<number | null> {
  const organization = prisma.organization as { findUnique?: unknown } | undefined;
  if (typeof organization?.findUnique !== "function") {
    return null;
  }
  const row = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { apiKeyMaxExpiresIn: true },
  });
  return row?.apiKeyMaxExpiresIn ?? null;
}

function scopedListQuery(query: unknown, organizationId: string): JsonRecord {
  const next = isRecord(query) ? query : {};
  next.organizationId = organizationId;
  return next;
}

// Metadata is written only at create. An update cannot replace createdByUserId,
// createdByMemberId, or any other metadata. The same body object is returned so
// a later merge cannot copy the client value back in.
function immutableApiKeyMetadata(body: unknown): unknown {
  if (!isRecord(body)) {
    return body;
  }
  delete body.metadata;
  delete body.userId;
  return body;
}

async function rejectKeyOutsideOrganization(
  ctx: ApiKeyRequestContext,
  prisma: PrismaClient,
  organizationId: string,
  action: "delete" | "get" | "update",
): Promise<void> {
  const keyId = action === "get" ? readQueryId(ctx.query) : readBodyKeyId(ctx.body);
  if (!keyId || !canReadApiKeys(prisma)) {
    return;
  }
  const row = await prisma.apikey.findUnique({
    where: { id: keyId },
    select: { referenceId: true },
  });
  if (!row || row.referenceId !== organizationId) {
    throw new APIError("NOT_FOUND", {
      message: API_KEY_NOT_FOUND_MESSAGE,
      code: "KEY_NOT_FOUND",
    });
  }
}

function apiKeyAction(path: string | undefined): "create" | "list" | "delete" | "get" | "update" | null {
  const normalized = path?.split("?")[0] ?? "";
  if (normalized.endsWith("/api-key/create")) {
    return "create";
  }
  if (normalized.endsWith("/api-key/list")) {
    return "list";
  }
  if (normalized.endsWith("/api-key/delete")) {
    return "delete";
  }
  if (normalized.endsWith("/api-key/get")) {
    return "get";
  }
  if (normalized.endsWith("/api-key/update")) {
    return "update";
  }
  return null;
}

function readBodyKeyId(body: unknown): string | null {
  if (!isRecord(body)) {
    return null;
  }
  const value = body.keyId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readQueryId(query: unknown): string | null {
  if (!isRecord(query)) {
    return null;
  }
  const value = query.id;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function canReadApiKeys(prisma: PrismaClient): boolean {
  const apikey = prisma.apikey as { findUnique?: unknown } | undefined;
  return typeof apikey?.findUnique === "function";
}

function parseMetadata(metadata: unknown): JsonRecord | null {
  if (typeof metadata === "string") {
    try {
      return parseMetadata(JSON.parse(metadata) as unknown);
    } catch {
      return null;
    }
  }
  if (typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)) {
    return metadata as JsonRecord;
  }
  return null;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
