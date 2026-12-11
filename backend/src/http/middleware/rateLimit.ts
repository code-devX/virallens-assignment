import type { NextFunction, Request, RequestHandler, Response } from "express";
import { rateLimited } from "../../errors.js";
import { TokenBucketLimiter } from "../../lib/token-bucket.js";

/**
 * Per-client rate limiting with token buckets held in this process.
 *
 * Why token buckets and not the fixed window this used to be: a fixed window
 * resets on a clock boundary, so a client gets its whole allowance twice in
 * quick succession by firing just before and just after the reset. At 10
 * requests a minute that is 20 requests in two seconds — exactly the burst the
 * limit exists to stop, and exactly what a password-spraying client finds by
 * accident. A bucket refills continuously and has no boundary to straddle. See
 * `src/lib/token-bucket.ts`.
 *
 * Deliberate limitation: the buckets live in this process, so with several API
 * replicas each keeps its own and the effective limit multiplies by the replica
 * count. That is the right trade for a first version — it stops password
 * spraying and runaway clients with no new infrastructure — and the move is a
 * shared store once there is more than one instance. It is called out in the
 * README's risks.
 */

export interface RateLimitOptions {
  /** Bucket namespace, so two routes never share a client's allowance. */
  name: string;
  /** Sustained requests allowed per window. */
  limit: number;
  windowMs: number;
  /**
   * Largest burst permitted after an idle period. Defaults to the full limit,
   * which matches how a window behaves for a well-mannered client while still
   * refusing the double-allowance straddle.
   */
  burst?: number;
  message?: string;
  /** Defaults to the authenticated user, falling back to the client IP. */
  keyOf?: (req: Request) => string;
}

/**
 * One limiter per route, created at startup rather than per request.
 *
 * Held in a module-level registry so `__resetRateLimits` can clear every one
 * between tests without the routes having to expose them.
 */
const limiters: TokenBucketLimiter[] = [];

export function rateLimit(options: RateLimitOptions): RequestHandler {
  const { name, limit, windowMs } = options;
  const capacity = options.burst ?? limit;
  const limiter = new TokenBucketLimiter({
    capacity,
    refillPerSecond: (limit * 1000) / windowMs,
  });
  limiters.push(limiter);

  const keyOf = options.keyOf ?? ((req: Request) => req.user?.id ?? clientIp(req));

  return (req: Request, res: Response, next: NextFunction) => {
    const { allowed, remaining, retryAfterMs } = limiter.take(`${name}:${keyOf(req)}`);

    // The IETF RateLimit header fields (draft-ietf-httpapi-ratelimit-headers),
    // so a well-behaved client can pace itself rather than discover the limit
    // by being refused.
    res.setHeader("RateLimit-Limit", capacity);
    res.setHeader("RateLimit-Remaining", remaining);

    if (!allowed) {
      // Seconds, rounded up — a client that waits exactly this long succeeds.
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      res.setHeader("Retry-After", retryAfterSeconds);
      res.setHeader("RateLimit-Reset", retryAfterSeconds);
      return next(rateLimited(options.message));
    }
    next();
  };
}

/**
 * `trust proxy` is configured on the app, so Express has already resolved
 * `req.ip` through X-Forwarded-For. Without a proxy it is the socket address.
 */
export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? "unknown";
}

/** Test-only: drop every bucket between cases. */
export function __resetRateLimits(): void {
  for (const limiter of limiters) limiter.reset();
}
