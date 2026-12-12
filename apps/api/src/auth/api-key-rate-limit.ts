import { Inject, Injectable } from "@nestjs/common";
import { API_CONFIG, type ApiConfig } from "../services/api-config.js";
import { ApiErrorException } from "../services/api-error.js";

export const API_KEY_RATE_LIMIT_MESSAGE = "Too many requests for this API key.";

// One in-memory bucket per API key id. Processes do not share buckets.
// A full map drops the oldest id and that id starts again with a full bucket.
// Oldest means first inserted, not least recently used. The cap bounds memory.
const MAX_KEYS = 10_000;
const WINDOW_MS = 60_000;

type Bucket = {
  tokens: number;
  updatedAt: number;
};

export class ApiKeyTokenBucket {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = () => performance.now(),
    private readonly maxKeys = MAX_KEYS,
  ) {}

  take(keyId: string, count = 1): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const needed = messageCount(count);
    const at = this.now();
    const refillPerMs = this.perMinute / WINDOW_MS;
    let bucket = this.buckets.get(keyId);
    if (!bucket) {
      this.evictIfFull();
      bucket = { tokens: this.perMinute, updatedAt: at };
      this.buckets.set(keyId, bucket);
    } else {
      const elapsed = Math.max(0, at - bucket.updatedAt);
      bucket.tokens = Math.min(this.perMinute, bucket.tokens + elapsed * refillPerMs);
      bucket.updatedAt = at;
    }
    if (bucket.tokens + 1e-9 < needed) {
      const waitMs = refillPerMs > 0 ? (needed - bucket.tokens) / refillPerMs : WINDOW_MS;
      const seconds = Math.ceil(waitMs / 1000);
      return { allowed: false, retryAfterSeconds: Number.isFinite(seconds) ? Math.max(1, seconds) : 60 };
    }
    bucket.tokens -= needed;
    return { allowed: true };
  }

  private evictIfFull(): void {
    if (this.buckets.size < this.maxKeys) {
      return;
    }
    const oldest = this.buckets.keys().next().value;
    if (oldest !== undefined) {
      this.buckets.delete(oldest);
    }
  }
}

@Injectable()
export class ApiKeyRateLimiter {
  private readonly bucket: ApiKeyTokenBucket;
  private readonly charged = new WeakSet<object>();

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.bucket = new ApiKeyTokenBucket(config.apiKeyRateLimitPerMinute);
  }

  // One charge per request object. A later lookup in the same request does not
  // take another token. The bucket is left unchanged when it cannot cover count.
  charge(request: object, keyId: string, count = 1): void {
    if (this.charged.has(request)) {
      return;
    }
    this.chargeAdditional(keyId, count);
    this.charged.add(request);
  }

  // Extra JSON-RPC messages after the request was already charged once.
  // A refusal spends none of this count.
  chargeAdditional(keyId: string, count: number): void {
    if (count < 1) {
      return;
    }
    const decision = this.bucket.take(keyId, count);
    if (!decision.allowed) {
      throw new ApiErrorException(429, "RATE_LIMITED", API_KEY_RATE_LIMIT_MESSAGE, decision.retryAfterSeconds);
    }
  }
}

function messageCount(count: number): number {
  if (!Number.isFinite(count) || count < 1) {
    return 1;
  }
  return Math.min(Math.floor(count), 1_000_000);
}
