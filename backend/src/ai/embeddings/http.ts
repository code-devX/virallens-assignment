import { AppError } from "../../errors.js";
import { retry, withTimeout } from "../../util/async.js";
import { logger } from "../../logger.js";

const TIMEOUT_MS = 30_000;

/** HTTP statuses where another attempt can plausibly succeed. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

class UpstreamStatusError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`embedding provider returned ${status}`);
  }
}

/**
 * POST JSON to an embedding provider with backoff, a hard timeout, and errors
 * that never echo the provider's response body to the client (it can contain
 * fragments of the text we sent, which is document content).
 */
export async function postJson<T>(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  providerName: string,
): Promise<T> {
  return retry(
    async () => {
      const response = await withTimeout(
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
        TIMEOUT_MS,
        `${providerName} embeddings request`,
      );

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new UpstreamStatusError(response.status, text.slice(0, 500));
      }
      return (await response.json()) as T;
    },
    {
      attempts: 4,
      baseDelayMs: 500,
      retryable: (error) =>
        !(error instanceof UpstreamStatusError) || isRetryableStatus(error.status),
      onRetry: (error, attempt, delayMs) =>
        logger.warn(
          {
            provider: providerName,
            attempt,
            delayMs,
            status: error instanceof UpstreamStatusError ? error.status : undefined,
          },
          "retrying embedding request",
        ),
    },
  ).catch((error: unknown) => {
    if (error instanceof UpstreamStatusError) {
      logger.error(
        { provider: providerName, status: error.status, body: error.body },
        "embedding provider rejected the request",
      );
      const message =
        error.status === 401 || error.status === 403
          ? `The ${providerName} API key was rejected.`
          : error.status === 429
            ? `${providerName} is rate limiting us. Try again shortly.`
            : `${providerName} could not produce embeddings right now.`;
      throw new AppError("embedding_unavailable", message, { cause: error });
    }
    throw new AppError(
      "embedding_unavailable",
      `Could not reach the ${providerName} embedding service.`,
      { cause: error },
    );
  });
}
