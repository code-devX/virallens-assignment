/**
 * Every failure the client is allowed to see is an AppError with a stable
 * machine code. Anything else reaching the error handler is a bug and becomes
 * an opaque 500 — we never surface internal messages, SQL, or file paths.
 */
export type ErrorCode =
  | "bad_request"
  | "validation_failed"
  | "unauthenticated"
  | "invalid_credentials"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "email_taken"
  | "payload_too_large"
  | "unsupported_media_type"
  | "rate_limited"
  | "generation_unavailable"
  | "embedding_unavailable"
  | "upstream_error"
  | "internal_error";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  unauthenticated: 401,
  invalid_credentials: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  email_taken: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  generation_unavailable: 503,
  embedding_unavailable: 503,
  upstream_error: 502,
  internal_error: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;
  /** Extra context for the log line only — never serialised to the client. */
  readonly logContext?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    options?: { details?: unknown; cause?: unknown; logContext?: Record<string, unknown> },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    this.details = options?.details;
    this.logContext = options?.logContext;
    Error.captureStackTrace?.(this, AppError);
  }
}

export const badRequest = (m: string, details?: unknown) => new AppError("bad_request", m, { details });
export const unauthenticated = (m = "Sign in to continue") => new AppError("unauthenticated", m);
export const forbidden = (m = "You do not have access to this resource") => new AppError("forbidden", m);
export const notFound = (what = "Resource") => new AppError("not_found", `${what} not found`);
export const conflict = (m: string) => new AppError("conflict", m);
export const rateLimited = (m = "Too many requests — slow down and try again") =>
  new AppError("rate_limited", m);
export const internal = (m = "Something went wrong", cause?: unknown) =>
  new AppError("internal_error", m, { cause });

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}

/** Postgres unique-violation code, used to turn races into clean 409s. */
export const PG_UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(e: unknown, constraint?: string): boolean {
  const err = e as { code?: string; constraint?: string } | null;
  if (!err || err.code !== PG_UNIQUE_VIOLATION) return false;
  return constraint ? err.constraint === constraint : true;
}
