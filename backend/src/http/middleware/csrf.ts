import type { NextFunction, Request, RequestHandler, Response } from "express";
import { AppError } from "../../errors.js";

/**
 * CSRF defence for a cookie-authenticated API.
 *
 * Three layers, each of which alone would stop the common cases:
 *
 *  1. The session cookie is `SameSite=Lax`, so it is not attached to
 *     cross-site POST/PUT/DELETE at all.
 *  2. CORS is an explicit origin allow-list with credentials, so a browser
 *     will not hand a cross-origin page the response.
 *  3. This middleware: every state-changing request must carry
 *     `X-Requested-With: docchat`. A simple HTML form cannot set a custom
 *     header, and anything that can is already subject to a CORS preflight
 *     against the allow-list.
 *
 * A double-submit token adds nothing on top of (1) and (3) for a JSON-only
 * API, and it adds a cookie that has to be kept in sync. If this ever serves
 * HTML forms, revisit.
 */
const HEADER = "x-requested-with";
const EXPECTED = "docchat";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const requireFetchHeader: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  if (SAFE_METHODS.has(req.method)) return next();
  if (req.get(HEADER) === EXPECTED) return next();
  next(
    new AppError(
      "forbidden",
      `This request needs the ${HEADER}: ${EXPECTED} header. If you are calling the API directly, add it.`,
    ),
  );
};

export const FETCH_HEADER = { name: "X-Requested-With", value: EXPECTED } as const;
