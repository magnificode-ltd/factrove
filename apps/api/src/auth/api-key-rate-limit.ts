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

  take(keyId: string): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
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
    if (bucket.tokens + 1e-9 < 1) {
      const waitMs = (1 - bucket.tokens) / refillPerMs;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    bucket.tokens -= 1;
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
  // take another token.
  charge(request: object, keyId: string): void {
    if (this.charged.has(request)) {
      return;
    }
    const decision = this.bucket.take(keyId);
    if (!decision.allowed) {
      throw new ApiErrorException(429, "RATE_LIMITED", API_KEY_RATE_LIMIT_MESSAGE, decision.retryAfterSeconds);
    }
    this.charged.add(request);
  }
}
