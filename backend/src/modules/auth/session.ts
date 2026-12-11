import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { env, isProd } from "../../env.js";
import { opaqueToken } from "../../util/ids.js";

/**
 * Opaque server-side sessions, not JWTs.
 *
 * The brief's hard requirement is that deletion means gone and that nobody
 * sees anyone else's documents. A stateless token cannot be revoked before it
 * expires; a row in `sessions` can be revoked the instant the user signs out,
 * and revoking all of a user's sessions is one UPDATE. The cost is a single
 * indexed lookup per request, which is nothing next to retrieval.
 *
 * The cookie holds a 256-bit random token. The database stores only
 * HMAC-SHA256(token, SESSION_SECRET): a database dump alone yields no usable
 * session, because the secret lives in the environment.
 */

export const SESSION_COOKIE = "docchat_session";

export function createSessionToken(): { token: string; tokenHash: Buffer } {
  const token = opaqueToken(32);
  return { token, tokenHash: hashSessionToken(token) };
}

export function hashSessionToken(token: string): Buffer {
  return createHmac("sha256", env.SESSION_SECRET).update(token).digest();
}

export function sessionTokenMatches(token: string, storedHash: Buffer): boolean {
  const candidate = hashSessionToken(token);
  return candidate.length === storedHash.length && timingSafeEqual(candidate, storedHash);
}

export function sessionExpiry(now = new Date()): Date {
  return new Date(now.getTime() + env.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
}

function cookieOptions(expires: Date) {
  return {
    httpOnly: true,
    // Lax keeps the cookie on top-level navigations (so a shared link works)
    // while blocking it on cross-site subrequests. Combined with the CORS
    // allow-list and the required X-Requested-With header on mutations, this
    // is our CSRF defence. See docs/architecture.md § Security.
    sameSite: "lax" as const,
    secure: env.COOKIE_SECURE || isProd,
    path: "/",
    expires,
  };
}

export function setSessionCookie(res: Response, token: string, expires: Date): void {
  res.cookie(SESSION_COOKIE, token, cookieOptions(expires));
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { ...cookieOptions(new Date(0)), expires: undefined });
}

export function readSessionCookie(req: Request): string | null {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE];
  return typeof value === "string" && value.length > 0 ? value : null;
}
