/**
 * Token-bucket rate limiting.
 *
 * Why this replaced a fixed window: a fixed window resets on a clock boundary,
 * so a client gets the full allowance twice in quick succession by firing just
 * before and just after the reset. With a limit of 10 per minute that is 20
 * requests in two seconds — exactly the burst the limit exists to prevent, and
 * exactly what an attacker spraying passwords would find by accident.
 *
 * A token bucket has no boundary to straddle. Tokens refill *continuously* at
 * `refillPerSecond`, so the long-run rate is enforced no matter how requests
 * line up against the clock, while `capacity` sets how much burst is tolerated
 * after an idle period. Those two knobs separate "how fast, sustained" from
 * "how bursty", which a window conflates.
 *
 * The implementation is lazy: nothing refills on a timer. A bucket stores the
 * token count and the time it was last touched, and `take()` computes the
 * tokens accrued since then. That makes the cost O(1) per request with no
 * background work proportional to the number of tracked clients, and it means
 * an idle bucket costs nothing until it is swept.
 *
 * Memory is bounded by an LRU rather than by a sweep alone. A sweep only
 * reclaims buckets that have fully refilled, which is the wrong guarantee under
 * attack: an adversary rotating source addresses creates buckets faster than
 * they expire, and unbounded growth is the denial of service the limiter was
 * supposed to prevent. Evicting the least-recently-used bucket is safe in the
 * only direction that matters — the entry discarded is the one that has gone
 * longest without a request, and so is the one closest to being full anyway.
 */

import { LruCache } from "./lru-cache.js";

/** Monotonic milliseconds. Injectable so tests need no timers. */
export type Clock = () => number;

/**
 * `performance.now()`, not `Date.now()`.
 *
 * `Date.now()` moves when the system clock is adjusted — NTP correction, a
 * daylight-saving change on a misconfigured host, an operator fixing the date.
 * A backwards jump would hand out free tokens; a forward jump would lock
 * everyone out. `performance.now()` is monotonic and immune to both.
 */
export const monotonicClock: Clock = () => performance.now();

export interface TokenBucketOptions {
  /** Maximum tokens held, i.e. the largest burst allowed after idling. */
  capacity: number;
  /** Sustained rate. Fractional values are fine (0.5 = one per two seconds). */
  refillPerSecond: number;
  /** Distinct clients tracked before the least-recently-seen is dropped. */
  maxBuckets?: number;
  clock?: Clock;
}

export interface TakeResult {
  allowed: boolean;
  /** Tokens left after this request, floored at 0. */
  remaining: number;
  /** Milliseconds until one token is available. 0 when the request passed. */
  retryAfterMs: number;
}

interface Bucket {
  /** Tokens available, as a float — partial accrual must not be lost. */
  tokens: number;
  /** Clock reading when `tokens` was last brought up to date. */
  updatedAt: number;
}

export class TokenBucketLimiter {
  private readonly buckets: LruCache<string, Bucket>;
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly clock: Clock;

  constructor(options: TokenBucketOptions) {
    const { capacity, refillPerSecond } = options;
    if (!(capacity > 0)) {
      throw new RangeError(`capacity must be positive, got ${capacity}`);
    }
    if (!(refillPerSecond > 0)) {
      throw new RangeError(`refillPerSecond must be positive, got ${refillPerSecond}`);
    }
    this.capacity = capacity;
    this.refillPerMs = refillPerSecond / 1000;
    this.clock = options.clock ?? monotonicClock;
    this.buckets = new LruCache<string, Bucket>(options.maxBuckets ?? 20_000);
  }

  /**
   * Charge one token to `key`.
   *
   * A new key starts full, so a first-time client is never rate limited by the
   * act of arriving.
   */
  take(key: string, cost = 1): TakeResult {
    const now = this.clock();
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now };

    // Lazy refill. `max(0, …)` guards the one case a monotonic clock still
    // permits: two readings in the same millisecond, or a nanosecond-level
    // rounding artefact.
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
    bucket.updatedAt = now;

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      // Re-setting is what marks the key most-recently-used in the LRU.
      this.buckets.set(key, bucket);
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }

    // Refused: the deficit is charged to no one, so a client hammering a closed
    // bucket neither accrues debt nor delays its own recovery.
    const deficit = cost - bucket.tokens;
    this.buckets.set(key, bucket);
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.ceil(deficit / this.refillPerMs),
    };
  }

  /** Drop every bucket. Test-only. */
  reset(): void {
    this.buckets.clear();
  }

  get trackedKeys(): number {
    return this.buckets.size;
  }
}
