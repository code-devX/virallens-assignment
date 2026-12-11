import type { Request, Response } from "express";
import { notFound } from "../../errors.js";

export function notFoundHandler(req: Request, _res: Response): never {
  throw notFound(`${req.method} ${req.path}`);
}
