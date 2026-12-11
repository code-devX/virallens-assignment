import type { NextFunction, Request, RequestHandler, Response } from "express";
import { unauthenticated } from "../../errors.js";
import { resolveSession } from "../../modules/auth/auth.service.js";
import { hashSessionToken, readSessionCookie } from "../../modules/auth/session.js";

/**
 * Attach `req.user` from the session cookie.
 *
 * Every tenant-scoped query takes `req.user.id` from here and from nowhere
 * else — no route reads a user id out of a body, a query string or a path.
 * That is the one rule that makes "nobody sees anyone else's documents"
 * checkable by reading the repositories.
 */
export const requireAuth: RequestHandler = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    const token = readSessionCookie(req);
    if (!token) throw unauthenticated();

    const user = await resolveSession(hashSessionToken(token));
    if (!user) throw unauthenticated("Your session has expired. Sign in again.");

    req.user = user;
    req.sessionToken = token;
    req.log = req.log.child({ userId: user.id });
    next();
  } catch (error) {
    next(error);
  }
};

/** Populates `req.user` when a valid cookie is present, but never rejects. */
export const optionalAuth: RequestHandler = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    const token = readSessionCookie(req);
    if (token) {
      const user = await resolveSession(hashSessionToken(token));
      if (user) {
        req.user = user;
        req.sessionToken = token;
        req.log = req.log.child({ userId: user.id });
      }
    }
    next();
  } catch (error) {
    next(error);
  }
};

/** Narrow `req.user` for handlers mounted behind `requireAuth`. */
export function currentUser(req: Request): NonNullable<Request["user"]> {
  const user = req.user;
  if (!user) throw unauthenticated();
  return user;
}
