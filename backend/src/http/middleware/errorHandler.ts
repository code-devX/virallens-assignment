import type { ApiErrorBody } from "../../contract/index.js";
import type { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import { ZodError } from "zod";
import { AppError, isAppError } from "../../errors.js";
import { env, isProd } from "../../env.js";

/**
 * The single place an exception becomes an HTTP response.
 *
 * Known failures keep their code and message. Everything else becomes an
 * opaque 500: internal messages can carry SQL, file paths or fragments of a
 * user's document, and none of that belongs in a response body.
 */
export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    // Mid-stream failure (SSE). The transport layer already told the client;
    // destroy the socket so it does not hang waiting for more events.
    req.log.error({ err: error }, "error after response started");
    res.end();
    return;
  }

  const normalized = normalize(error, req);
  const body: ApiErrorBody = {
    error: {
      code: normalized.code,
      message: normalized.message,
      requestId: req.requestId,
      ...(normalized.details === undefined ? {} : { details: normalized.details }),
    },
  };

  if (normalized.status >= 500) {
    req.log.error({ err: error, ...normalized.logContext }, "unhandled error");
  } else {
    req.log.warn({ code: normalized.code, ...normalized.logContext }, "request error");
  }

  res.status(normalized.status).json(body);
  next;
}

function normalize(error: unknown, req: Request): AppError {
  if (isAppError(error)) return error;

  if (error instanceof ZodError) {
    return new AppError("validation_failed", "Some fields need attention.", {
      details: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  if (error instanceof MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return new AppError(
        "payload_too_large",
        `That file is larger than the ${env.MAX_UPLOAD_MB} MB limit.`,
      );
    }
    if (error.code === "LIMIT_UNEXPECTED_FILE") {
      return new AppError("bad_request", "Upload exactly one file in the `file` field.");
    }
    return new AppError("bad_request", "That upload could not be read.");
  }

  // Express 5 / body-parser JSON failures.
  const maybe = error as { type?: string; status?: number; message?: string } | null;
  if (maybe?.type === "entity.parse.failed") {
    return new AppError("bad_request", "Request body is not valid JSON.");
  }
  if (maybe?.type === "entity.too.large") {
    return new AppError("payload_too_large", "Request body is too large.");
  }

  return new AppError("internal_error", isProd ? "Something went wrong." : rawMessage(error, req), {
    cause: error,
  });
}

/** Outside production, surfacing the real message saves a trip to the logs. */
function rawMessage(error: unknown, req: Request): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${message} (requestId=${req.requestId})`;
}
