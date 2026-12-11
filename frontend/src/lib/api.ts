import { isApiErrorBody } from "./contract";

/**
 * The browser's view of the API.
 *
 * Three things every call needs and none should have to remember:
 *   - `credentials: "include"`, because auth is an httpOnly cookie;
 *   - `X-Requested-With`, the header the API requires on any state change
 *     (see the API's csrf middleware for why);
 *   - errors turned into a typed `ApiError` with the server's machine code, so
 *     callers branch on `code` rather than parsing messages;
 *   - a guard for the success body. A response reaches typed code only after
 *     its guard accepts it, so a shape the client does not understand fails
 *     here, naming the request, instead of as `undefined` in a component.
 */

/** Narrows an unknown response body. See the guards in `contract.ts`. */
export type Guard<T> = (value: unknown) => value is T;

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000"
).replace(/\/+$/, "");

export const FETCH_HEADER = { "X-Requested-With": "docchat" } as const;

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** Field-level messages from a 422, keyed by field name. */
  get fieldErrors(): Record<string, string> {
    if (!Array.isArray(this.details)) return {};
    const out: Record<string, string> = {};
    for (const issue of this.details) {
      const entry = issue as { path?: unknown; message?: unknown };
      if (typeof entry.path === "string" && typeof entry.message === "string") {
        out[entry.path] ||= entry.message;
      }
    }
    return out;
  }
}

export const isUnauthenticated = (error: unknown): boolean =>
  error instanceof ApiError && (error.code === "unauthenticated" || error.status === 401);

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}

/** Send a request and return the raw response, or throw an `ApiError`. */
async function send(path: string, options: RequestOptions): Promise<Response> {
  const isForm = options.body instanceof FormData;

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: options.method ?? "GET",
      credentials: "include",
      headers: {
        ...FETCH_HEADER,
        ...(options.body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body === undefined
        ? {}
        : { body: options.body instanceof FormData ? options.body : JSON.stringify(options.body) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    // A network-level failure, not an API response. Distinguish it, because
    // "the server is unreachable" and "the server said no" need different
    // messages in the UI.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(
      "network_error",
      "Could not reach the server. Check that the API is running.",
      0,
    );
  }

  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    if (isApiErrorBody(body)) {
      throw new ApiError(
        body.error.code,
        body.error.message,
        response.status,
        body.error.details,
        body.error.requestId,
      );
    }
    throw new ApiError("internal_error", `Request failed with status ${response.status}`, response.status);
  }
  return response;
}

export async function request<T>(
  path: string,
  guard: Guard<T>,
  options: RequestOptions = {},
): Promise<T> {
  const response = await send(path, options);
  const body: unknown = await response.json().catch(() => undefined);
  if (!guard(body)) {
    // The query string is dropped: it can carry a user's search text.
    const route = path.split("?")[0];
    throw new ApiError(
      "unexpected_response",
      `The server's response to ${options.method ?? "GET"} ${route} was not in the expected shape. ` +
        "The app and the API may be different versions; reload the page.",
      response.status,
    );
  }
  return body;
}

export const api = {
  get: <T>(path: string, guard: Guard<T>, signal?: AbortSignal) =>
    request(path, guard, signal ? { signal } : {}),
  post: <T>(path: string, guard: Guard<T>, body?: unknown) =>
    request(path, guard, { method: "POST", body }),
  patch: <T>(path: string, guard: Guard<T>, body?: unknown) =>
    request(path, guard, { method: "PATCH", body }),
  delete: <T>(path: string, guard: Guard<T>) => request(path, guard, { method: "DELETE" }),
  /** For calls whose response carries nothing the client reads (204). */
  command: async (path: string, method: "POST" | "DELETE" = "POST"): Promise<void> => {
    await send(path, { method });
  },
};
