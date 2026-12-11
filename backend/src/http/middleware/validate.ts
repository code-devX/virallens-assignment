import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ZodTypeAny, z } from "zod";

/**
 * Validate and *replace* the request part with the parsed value, so handlers
 * only ever see data that matched the schema (coerced, trimmed, defaulted).
 * Unknown keys are stripped by zod objects, which is also our mass-assignment
 * guard.
 */
export function validateBody<S extends ZodTypeAny>(schema: S): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) return next(result.error);
    req.body = result.data as unknown;
    next();
  };
}

export function validateQuery<S extends ZodTypeAny>(schema: S): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.query);
    if (!result.success) return next(result.error);
    // Express 5 exposes `query` via a getter; define the parsed value over it.
    Object.defineProperty(req, "query", { value: result.data, writable: true, configurable: true });
    next();
  };
}

export function validateParams<S extends ZodTypeAny>(schema: S): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.params);
    if (!result.success) return next(result.error);
    Object.defineProperty(req, "params", {
      value: result.data,
      writable: true,
      configurable: true,
    });
    next();
  };
}

/** Typed accessors — the handler asserts the schema it was mounted with. */
export const body = <S extends ZodTypeAny>(req: Request, _schema: S): z.infer<S> =>
  req.body as z.infer<S>;
export const query = <S extends ZodTypeAny>(req: Request, _schema: S): z.infer<S> =>
  req.query as unknown as z.infer<S>;
export const params = <S extends ZodTypeAny>(req: Request, _schema: S): z.infer<S> =>
  req.params as unknown as z.infer<S>;
