import { ReservationError, type PlatformName } from "./errors.js";

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimiterOptions {
  maxPerMinute?: number;
  now?: () => number;
}

/**
 * Conservative per-platform token bucket rate limiter.
 * Refills continuously up to `maxPerMinute` tokens per 60 seconds.
 */
export class TokenBucketRateLimiter {
  private readonly capacity: number;
  private readonly refillRatePerMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<PlatformName, BucketState>();

  constructor(options: RateLimiterOptions = {}) {
    const maxPerMinute = options.maxPerMinute ?? 10;
    if (!Number.isFinite(maxPerMinute) || maxPerMinute < 1) {
      throw new Error("maxPerMinute must be >= 1");
    }
    this.capacity = maxPerMinute;
    this.refillRatePerMs = maxPerMinute / 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  private getBucket(platform: PlatformName): BucketState {
    const currentNow = this.now();
    const existing = this.buckets.get(platform);
    if (!existing) {
      const initial: BucketState = {
        tokens: this.capacity,
        lastRefillMs: currentNow,
      };
      this.buckets.set(platform, initial);
      return initial;
    }

    const elapsedMs = Math.max(0, currentNow - existing.lastRefillMs);
    existing.tokens = Math.min(
      this.capacity,
      existing.tokens + elapsedMs * this.refillRatePerMs,
    );
    existing.lastRefillMs = currentNow;
    return existing;
  }

  tryConsume(platform: PlatformName, cost = 1): boolean {
    const bucket = this.getBucket(platform);
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return true;
    }
    return false;
  }

  consumeOrThrow(platform: PlatformName, cost = 1): void {
    if (!this.tryConsume(platform, cost)) {
      throw new ReservationError(
        "RATE_LIMITED",
        `Rate limit exceeded for ${platform} (max ${this.capacity} requests/minute). Please wait before retrying.`,
        {
          platform,
          httpStatus: 429,
          details: { max_per_minute: this.capacity },
        },
      );
    }
  }

  remainingTokens(platform: PlatformName): number {
    return Math.floor(this.getBucket(platform).tokens);
  }
}
