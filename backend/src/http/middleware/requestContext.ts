import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { logger } from "../../logger.js";

const REQUEST_ID_HEADER = "x-request-id";
/** Accept an upstream id only if it looks like one — never echo arbitrary input. */
const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function requestContext(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.get(REQUEST_ID_HEADER);
  req.requestId = inbound && SAFE_ID.test(inbound) ? inbound : randomUUID();
  req.log = logger.child({ requestId: req.requestId });
  res.setHeader(REQUEST_ID_HEADER, req.requestId);

  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const line = {
      method: req.method,
      // `route.path` is the pattern, not the filled-in URL: no ids in logs.
      route: req.route?.path ?? req.path,
      status: res.statusCode,
      durationMs: Math.round(durationMs),
      userId: req.user?.id,
    };
    if (res.statusCode >= 500) req.log.error(line, "request failed");
    else if (res.statusCode >= 400) req.log.warn(line, "request rejected");
    else req.log.info(line, "request");
  });

  next();
}
