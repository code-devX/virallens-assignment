import {
  askSchema,
  conversationIdParam,
  renameConversationSchema,
  SSE_EVENTS,
  type AskErrorEvent,
} from "../../contract/index.js";
import { Router, type Response } from "express";
import { isAppError } from "../../errors.js";
import * as chat from "../../modules/chat/chat.service.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { currentUser } from "../middleware/requireAuth.js";
import { body, params, validateBody, validateParams } from "../middleware/validate.js";

export const chatRouter: Router = Router();

/**
 * Answers are streamed over Server-Sent Events.
 *
 * SSE rather than WebSockets: this is one-directional, it survives proxies as
 * plain HTTP, and it needs no second protocol or connection manager. The
 * client posts the question and reads the response body as an event stream.
 *
 * The event sequence is always: one `meta` (with the sources, before any
 * token), zero or more `delta`, then exactly one terminal `done` or `error`.
 * A client can therefore render the sources immediately and knows the stream
 * ended cleanly rather than being cut off.
 */
chatRouter.post(
  "/ask",
  rateLimit({
    name: "ask",
    limit: 60,
    windowMs: 10 * 60_000,
    message: "You are asking faster than we can answer. Give it a moment.",
  }),
  validateBody(askSchema),
  async (req, res) => {
    const user = currentUser(req);
    const input = body(req, askSchema);

    const stream = openSseStream(res);
    // If the user closes the tab, stop generating: the tokens are no longer
    // wanted and somebody is paying for them.
    //
    // The listener is on the *response*. Since Node 16 the request's "close"
    // fires once its body has been read — here that happens before the async
    // auth middleware finishes, so a listener added now would never run. The
    // response's "close" fires when the connection goes, and `writableEnded`
    // tells a client that left apart from a stream we finished ourselves.
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });

    try {
      const done = await chat.ask({
        userId: user.id,
        question: input.question,
        conversationId: input.conversationId,
        documentIds: input.documentIds,
        signal: abort.signal,
        onMeta: (event) => stream.send(SSE_EVENTS.meta, event),
        onDelta: (text) => stream.send(SSE_EVENTS.delta, { text }),
      });
      stream.send(SSE_EVENTS.done, done);
      stream.close();
    } catch (error) {
      if (abort.signal.aborted) {
        // Client-initiated. Nothing to report to a listener that has gone.
        req.log.debug("ask aborted by the client");
        stream.close();
        return;
      }

      const payload: AskErrorEvent = isAppError(error)
        ? { code: error.code, message: error.message }
        : { code: "internal_error", message: "Something went wrong generating that answer." };

      if (!isAppError(error) || error.status >= 500) {
        req.log.error({ err: error }, "ask failed");
      } else {
        req.log.warn({ code: payload.code }, "ask rejected");
      }

      // The response has already started, so the failure travels as an SSE
      // event with a 200 status. The error handler cannot help here.
      stream.send(SSE_EVENTS.error, payload);
      stream.close();
    }
  },
);

chatRouter.get("/conversations", async (req, res) => {
  const user = currentUser(req);
  res.json({ items: await chat.listConversations(user.id) });
});

chatRouter.get(
  "/conversations/:conversationId",
  validateParams(conversationIdParam),
  async (req, res) => {
    const user = currentUser(req);
    const { conversationId } = params(req, conversationIdParam);
    res.json(await chat.getConversationDetail(user.id, conversationId));
  },
);

chatRouter.patch(
  "/conversations/:conversationId",
  validateParams(conversationIdParam),
  validateBody(renameConversationSchema),
  async (req, res) => {
    const user = currentUser(req);
    const { conversationId } = params(req, conversationIdParam);
    const { title } = body(req, renameConversationSchema);
    res.json(await chat.renameConversation(user.id, conversationId, title));
  },
);

chatRouter.delete(
  "/conversations/:conversationId",
  validateParams(conversationIdParam),
  async (req, res) => {
    const user = currentUser(req);
    const { conversationId } = params(req, conversationIdParam);
    await chat.deleteConversation(user.id, conversationId);
    res.status(204).end();
  },
);

/* ── SSE plumbing ──────────────────────────────────────────────────────────── */

interface SseStream {
  send(event: string, data: unknown): void;
  close(): void;
}

function openSseStream(res: Response): SseStream {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // Tells nginx not to buffer the stream, which would defeat the point.
    "X-Accel-Buffering": "no",
  });
  // Flush the headers so the browser's `fetch` resolves before the first token.
  res.flushHeaders?.();

  // Keep-alive comments stop idle proxies from closing a stream while the
  // model is still thinking. Comment lines are ignored by every SSE client.
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, 15_000);
  heartbeat.unref?.();

  let closed = false;

  return {
    send(event, data) {
      if (closed || res.writableEnded) return;
      // A newline inside `data:` would terminate the event early, so the JSON
      // is written as a single line (JSON.stringify escapes real newlines).
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    },
  };
}
