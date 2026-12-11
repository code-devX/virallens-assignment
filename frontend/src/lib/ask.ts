import type { AskDoneEvent, AskErrorEvent, AskMetaEvent } from "./contract";
import {
  isApiErrorBody,
  isAskDeltaEvent,
  isAskDoneEvent,
  isAskErrorEvent,
  isAskMetaEvent,
} from "./contract";
import { API_BASE_URL, ApiError, FETCH_HEADER } from "./api";

/**
 * Read the answer stream.
 *
 * `EventSource` is not usable here: it only does GET, and the question goes in
 * a POST body. So this reads the response body and parses SSE frames itself,
 * which is a dozen lines and avoids putting a user's question in a URL (where
 * it would land in access logs).
 *
 * The parser buffers partial frames. A delta arriving split across two TCP
 * reads is normal, and treating a half-frame as a frame silently drops text.
 */

export interface AskHandlers {
  onMeta: (event: AskMetaEvent) => void;
  onDelta: (text: string) => void;
  onDone: (event: AskDoneEvent) => void;
  onError: (event: AskErrorEvent) => void;
}

export interface AskRequest {
  question: string;
  conversationId?: string | undefined;
  documentIds?: string[] | undefined;
  signal?: AbortSignal;
}

export async function askQuestion(request: AskRequest, handlers: AskHandlers): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/chat/ask`, {
      method: "POST",
      credentials: "include",
      headers: { ...FETCH_HEADER, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        question: request.question,
        ...(request.conversationId ? { conversationId: request.conversationId } : {}),
        ...(request.documentIds?.length ? { documentIds: request.documentIds } : {}),
      }),
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    handlers.onError({
      code: "network_error",
      message: "Could not reach the server. Check that the API is running.",
    });
    return;
  }

  // A failure before the stream opens arrives as ordinary JSON.
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    handlers.onError(
      isApiErrorBody(body)
        ? { code: body.error.code, message: body.error.message }
        : { code: "internal_error", message: `Request failed with status ${response.status}` },
    );
    return;
  }

  if (!response.body) {
    handlers.onError({ code: "internal_error", message: "The server sent an empty response." });
    return;
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let sawTerminal = false;

  try {
    // Nothing after a terminal event is read: the turn has one outcome, and a
    // handler must never see `done` after `error` or vice versa.
    while (!sawTerminal) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;

      // Frames are separated by a blank line.
      let separator = buffer.indexOf("\n\n");
      while (separator !== -1 && !sawTerminal) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        sawTerminal = dispatch(frame, handlers);
        separator = buffer.indexOf("\n\n");
      }
    }
    if (!sawTerminal && buffer.trim()) sawTerminal = dispatch(buffer, handlers);

    if (!sawTerminal) {
      // The connection closed without `done` or `error`. The answer on screen
      // may be incomplete, and saying so is better than leaving the user to
      // wonder whether it finished.
      handlers.onError({
        code: "stream_truncated",
        message: "The connection dropped before the answer finished. Ask again to retry.",
      });
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    handlers.onError({
      code: "stream_failed",
      message: error instanceof ApiError ? error.message : "The answer stream was interrupted.",
    });
  } finally {
    reader.releaseLock();
  }
}

/** A frame the client cannot read ends the turn rather than being skipped:
 * a missing `meta` would leave the citations with no passages to point at. */
const MALFORMED: AskErrorEvent = {
  code: "unexpected_response",
  message: "The answer stream contained something this page could not read. Reload and ask again.",
};

/** Returns true if the frame was a terminal event. */
function dispatch(frame: string, handlers: AskHandlers): boolean {
  let event = "message";
  const dataLines: string[] = [];

  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue; // keep-alive comment
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return false;

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join("\n"));
  } catch {
    handlers.onError(MALFORMED);
    return true;
  }

  switch (event) {
    case "meta":
      if (!isAskMetaEvent(payload)) break;
      handlers.onMeta(payload);
      return false;
    case "delta":
      if (!isAskDeltaEvent(payload)) break;
      handlers.onDelta(payload.text);
      return false;
    case "done":
      if (!isAskDoneEvent(payload)) break;
      handlers.onDone(payload);
      return true;
    case "error":
      if (!isAskErrorEvent(payload)) break;
      handlers.onError(payload);
      return true;
    default:
      // An event this client does not know: newer server, older page. Skip it.
      return false;
  }
  handlers.onError(MALFORMED);
  return true;
}
