import Anthropic from "@anthropic-ai/sdk";
import { AppError } from "../../errors.js";
import { logger } from "../../logger.js";
import type {
  CompleteTextOptions,
  GenerationProvider,
  StreamAnswerOptions,
  StreamAnswerResult,
} from "./types.js";

/**
 * Generation client.
 *
 * Three decisions worth knowing about:
 *
 * 1. **Answers stream.** A grounded answer over eight passages takes seconds
 *    to finish, and a user who sees nothing for that long assumes the product
 *    is broken. Streaming also keeps large `max_tokens` clear of HTTP
 *    timeouts.
 *
 * 2. **Optional request features degrade instead of failing.** Two parameters
 *    here are newer than the oldest API version this code might run against:
 *    `output_config.effort` (how hard the model thinks) and server-side
 *    refusal fallbacks (if a safety classifier declines, the API retries on a
 *    fallback model inside the same call). Both are *nice to have* and neither
 *    changes the answer's correctness, so rather than pinning an exact SDK
 *    version, the client asks for them, and if the API rejects one it is
 *    disabled for the lifetime of the process and the request is retried
 *    without it. The downgrade is logged once.
 *
 * 3. **Errors are translated at this boundary.** Nothing above this file
 *    handles an SDK exception type, and no upstream message reaches the user
 *    verbatim.
 */

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export function createAnthropicGeneration(
  apiKey: string,
  answerModel: string,
  effortLevel: string,
): GenerationProvider {
  const anthropic = new Anthropic({ apiKey, maxRetries: 3, timeout: 120_000 });

  /**
   * Optional request features, each flipped off permanently the first time the
   * API tells us it does not know it.
   */
  const capabilities = {
    /** `output_config: { effort }` */
    effort: true,
    /** `betas: [...]` + `fallbacks: "default"` */
    refusalFallbacks: true,
  };

/**
 * Decide, from a 400, which optional feature to drop. Returns true if
 * something was disabled and the request is worth retrying.
 */
  function downgradeFor(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError) || error.status !== 400) return false;
  const message = String((error as { message?: string }).message ?? "").toLowerCase();

  let downgraded = false;
  if (
    capabilities.refusalFallbacks &&
    (message.includes("fallback") || message.includes("beta"))
  ) {
    capabilities.refusalFallbacks = false;
    logger.warn({ beta: FALLBACK_BETA }, "server-side refusal fallbacks unavailable; disabled");
    downgraded = true;
  }
  if (
    capabilities.effort &&
    (message.includes("output_config") ||
      message.includes("effort") ||
      message.includes("unexpected") ||
      message.includes("unknown") ||
      message.includes("extra field"))
  ) {
    capabilities.effort = false;
    logger.warn("output_config.effort not accepted by this API version; disabled");
    downgraded = true;
  }
  return downgraded;
}

  function translateError(error: unknown): AppError {
  if (error instanceof Anthropic.AuthenticationError) {
    return new AppError("generation_unavailable", "The Anthropic API key was rejected.", {
      cause: error,
    });
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new AppError(
      "generation_unavailable",
      "This API key is not allowed to use the configured model.",
      { cause: error },
    );
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new AppError(
      "rate_limited",
      "The answer service is rate limiting us. Try again in a moment.",
      { cause: error },
    );
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new AppError(
      "generation_unavailable",
      `The configured model (${answerModel}) is not available to this account.`,
      { cause: error },
    );
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new AppError("upstream_error", "Could not reach the answer service.", { cause: error });
  }
  if (error instanceof Anthropic.APIError) {
    logger.error({ status: error.status, type: error.name }, "anthropic api error");
    return new AppError("upstream_error", "The answer service returned an error.", { cause: error });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new AppError("bad_request", "The request was cancelled.", { cause: error });
  }
  return new AppError("upstream_error", "The answer service failed unexpectedly.", { cause: error });
}

/**
 * Assemble the request body, adding whichever optional features are still
 * believed to work. One cast, in one place: these fields exist on the wire
 * but their presence in the SDK's parameter types varies by version.
 */
  function withOptionalFeatures<T extends object>(base: T): T {
  const extras: Record<string, unknown> = {};
    if (capabilities.effort) extras.output_config = { effort: effortLevel };
  if (capabilities.refusalFallbacks) {
    extras.betas = [FALLBACK_BETA];
    extras.fallbacks = "default";
  }
  return { ...base, ...extras } as T;
}

  return {
    name: "anthropic",
    model: answerModel,
    get activeFeatures() {
      return { ...capabilities };
    },

    async streamAnswer(options: StreamAnswerOptions): Promise<StreamAnswerResult> {
      const base = {
        model: answerModel,
        max_tokens: options.maxTokens ?? 4096,
        system: [
          // One stable cached prefix. The instructions never vary per request,
          // so repeat questions reuse the cache and only the passages are new
          // tokens.
          {
            type: "text" as const,
            text: options.system,
            cache_control: { type: "ephemeral" as const },
          },
        ],
        messages: options.messages as Anthropic.MessageParam[],
      };

      const attempt = async (): Promise<StreamAnswerResult> => {
        const params = withOptionalFeatures(base) as Parameters<
          typeof anthropic.messages.stream
        >[0];
        const requestOptions = options.signal ? { signal: options.signal } : {};

        const stream = capabilities.refusalFallbacks
          ? anthropic.beta.messages.stream(params as never, requestOptions)
          : anthropic.messages.stream(params, requestOptions);

        let text = "";
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            text += event.delta.text;
            options.onText(event.delta.text);
          }
        }

        const message = await stream.finalMessage();
        return {
          text,
          stopReason: message.stop_reason ?? null,
          refused: message.stop_reason === ("refusal" as typeof message.stop_reason),
          usage: {
            inputTokens: message.usage?.input_tokens ?? null,
            outputTokens: message.usage?.output_tokens ?? null,
          },
        };
      };

      try {
        return await attempt();
      } catch (error) {
        // Only retry when we actually changed something, and only once:
        // nothing has been written to the client yet at this point, because
        // the first delta cannot arrive before the request is accepted.
        if (downgradeFor(error)) {
          try {
            return await attempt();
          } catch (retryError) {
            throw translateError(retryError);
          }
        }
        throw translateError(error);
      }
    },

    async completeText(params: CompleteTextOptions): Promise<string> {
      const attempt = async (): Promise<string> => {
        const body = (
          capabilities.effort
            ? {
                model: params.model,
                max_tokens: params.maxTokens,
                system: params.system,
                messages: [{ role: "user" as const, content: params.user }],
                output_config: { effort: "low" },
              }
            : {
                model: params.model,
                max_tokens: params.maxTokens,
                system: params.system,
                messages: [{ role: "user" as const, content: params.user }],
              }
        ) as Anthropic.MessageCreateParamsNonStreaming;

        const message = await anthropic.messages.create(
          body,
          params.signal ? { signal: params.signal } : {},
        );
        if (message.stop_reason === ("refusal" as typeof message.stop_reason)) return "";
        return message.content
          .filter((block): block is Anthropic.TextBlock => block.type === "text")
          .map((block) => block.text)
          .join("")
          .trim();
      };

      try {
        return await attempt();
      } catch (error) {
        if (downgradeFor(error)) {
          try {
            return await attempt();
          } catch (retryError) {
            throw translateError(retryError);
          }
        }
        throw translateError(error);
      }
    },

    async check(): Promise<void> {
      try {
        await anthropic.messages.create({
          model: answerModel,
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        });
      } catch (error) {
        throw translateError(error);
      }
    },
  };
}
