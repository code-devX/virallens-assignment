import { AppError } from "../../errors.js";
import { logger } from "../../logger.js";
import type {
  CompleteTextOptions,
  GenerationProvider,
  StreamAnswerOptions,
  StreamAnswerResult,
} from "./types.js";

/**
 * NVIDIA NIM generation, over the OpenAI-compatible chat completions API.
 *
 * Four decisions worth knowing about:
 *
 * 1. **No SDK.** This is one POST and an SSE parse. Pulling in an OpenAI
 *    client to reach a non-OpenAI endpoint would add a dependency, a second
 *    error taxonomy to translate, and a version to track, for no behaviour
 *    this file does not already have. The embeddings providers next door are
 *    written the same way.
 *
 * 2. **`temperature: 0`.** An answer that cannot be reproduced cannot be
 *    audited, and this product's whole claim is that you can check what it
 *    told you. Sampling is not configurable here on purpose.
 *
 * 3. **Reasoning tokens are read and discarded.** Several NIM models emit
 *    `reasoning_content` deltas before their answer. That text is not an
 *    answer, is not cited, and must never reach the transcript — but it does
 *    tell us the model is alive, so it is counted and logged, not streamed.
 *
 * 4. **Errors are translated at this boundary.** Nothing above this file
 *    handles an HTTP status, and no upstream body reaches the user: NIM echoes
 *    request content in some error messages, and that content is the user's
 *    document text.
 */

const REQUEST_TIMEOUT_MS = 120_000;

interface Delta {
  content?: string | null;
  reasoning_content?: string | null;
}

interface StreamChunk {
  choices?: Array<{ delta?: Delta; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

interface CompletionResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
}

/** Upstream said no. Carries the status so the translator can be specific. */
class NimStatusError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`NVIDIA NIM returned ${status}`);
  }
}

function translateError(error: unknown, model: string): AppError {
  if (error instanceof AppError) return error;

  if (error instanceof NimStatusError) {
    // Logged with the body so an operator can diagnose it; never returned.
    logger.error({ status: error.status, body: error.body, model }, "nvidia nim error");
    switch (error.status) {
      case 401:
      case 403:
        return new AppError("generation_unavailable", "The NVIDIA API key was rejected.", {
          cause: error,
        });
      case 404:
        return new AppError(
          "generation_unavailable",
          `The configured model (${model}) is not available to this NVIDIA account.`,
          { cause: error },
        );
      case 429:
        return new AppError(
          "rate_limited",
          "The answer service is rate limiting us. Try again in a moment.",
          { cause: error },
        );
      default:
        return new AppError("upstream_error", "The answer service returned an error.", {
          cause: error,
        });
    }
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new AppError("bad_request", "The request was cancelled.", { cause: error });
  }
  return new AppError("upstream_error", "Could not reach the answer service.", { cause: error });
}

export function createNvidiaGeneration(
  apiKey: string,
  baseUrl: string,
  answerModel: string,
): GenerationProvider {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;

  async function post(body: unknown, signal: AbortSignal | undefined): Promise<Response> {
    // One controller for both the caller's cancellation and our own timeout,
    // so an abandoned request cannot hold a connection open for two minutes.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new NimStatusError(response.status, text.slice(0, 500));
      }
      return response;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    name: "nvidia",
    model: answerModel,
    activeFeatures: { streaming: true, deterministic: true },

    async streamAnswer(options: StreamAnswerOptions): Promise<StreamAnswerResult> {
      try {
        const response = await post(
          {
            model: answerModel,
            messages: [
              { role: "system", content: options.system },
              ...options.messages,
            ],
            max_tokens: options.maxTokens ?? 2048,
            temperature: 0,
            stream: true,
            // Usage arrives in a final chunk rather than a separate call.
            stream_options: { include_usage: true },
          },
          options.signal,
        );

        let text = "";
        let reasoningChars = 0;
        let stopReason: string | null = null;
        let inputTokens: number | null = null;
        let outputTokens: number | null = null;

        for await (const chunk of readServerSentEvents(response)) {
          let event: StreamChunk;
          try {
            event = JSON.parse(chunk) as StreamChunk;
          } catch {
            // A frame we cannot parse is not worth failing an answer over.
            continue;
          }

          const choice = event.choices?.[0];
          const delta = choice?.delta;
          if (delta?.reasoning_content) reasoningChars += delta.reasoning_content.length;
          if (delta?.content) {
            text += delta.content;
            options.onText(delta.content);
          }
          if (choice?.finish_reason) stopReason = choice.finish_reason;
          if (event.usage) {
            inputTokens = event.usage.prompt_tokens ?? null;
            outputTokens = event.usage.completion_tokens ?? null;
          }
        }

        if (reasoningChars > 0) {
          // Not an error, but it is latency the user waits through before the
          // first word, so it belongs in the operator's view of slowness.
          logger.debug({ model: answerModel, reasoningChars }, "discarded reasoning tokens");
        }

        return {
          text,
          stopReason,
          // NIM has no refusal stop reason; a declining model simply says so
          // in its text, which the citation gate above already handles.
          refused: false,
          usage: { inputTokens, outputTokens },
        };
      } catch (error) {
        throw translateError(error, answerModel);
      }
    },

    async completeText(options: CompleteTextOptions): Promise<string> {
      try {
        const response = await post(
          {
            model: options.model,
            messages: [
              { role: "system", content: options.system },
              { role: "user", content: options.user },
            ],
            max_tokens: options.maxTokens,
            temperature: 0,
            stream: false,
          },
          options.signal,
        );
        const body = (await response.json()) as CompletionResponse;
        return (body.choices?.[0]?.message?.content ?? "").trim();
      } catch (error) {
        throw translateError(error, options.model);
      }
    },

    async check(): Promise<void> {
      try {
        const response = await post(
          {
            model: answerModel,
            messages: [{ role: "user", content: "ping" }],
            max_tokens: 1,
            temperature: 0,
            stream: false,
          },
          undefined,
        );
        // Drain the body so the connection is returned to the pool.
        await response.json().catch(() => null);
      } catch (error) {
        throw translateError(error, answerModel);
      }
    },
  };
}

/**
 * Yield the payload of each `data:` frame in an SSE response, in order.
 *
 * Written as a generator over the byte stream rather than `response.text()`
 * because the whole point is to emit words as they arrive. Two details that
 * are easy to get wrong and silently lose text: a frame can be split across
 * TCP reads, so the tail of a read is held until its newline arrives; and a
 * `data:` payload can itself contain a newline, so frames are split on the
 * blank line between them, not on every newline.
 */
export async function* readServerSentEvents(response: Response): AsyncGenerator<string> {
  const body = response.body;
  if (!body) return;

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    // Normalising CRLF first means the frame split below has one case.
    buffer = buffer.replace(/\r\n/g, "\n");

    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const payload = extractData(frame);
      if (payload === DONE) return;
      if (payload !== null) yield payload;
      boundary = buffer.indexOf("\n\n");
    }
  }

  // A final frame with no trailing blank line still carries an answer.
  const payload = extractData(buffer);
  if (payload !== null && payload !== DONE) yield payload;
}

const DONE = "[DONE]";

/** The joined `data:` lines of one frame, or null if it carries none. */
function extractData(frame: string): string | null {
  let data: string | null = null;
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5).trimStart();
    data = data === null ? value : `${data}\n${value}`;
  }
  return data;
}
