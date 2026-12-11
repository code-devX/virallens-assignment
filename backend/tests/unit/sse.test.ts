import { describe, expect, it } from "vitest";
import { readServerSentEvents } from "../../src/ai/generation/nvidia.js";

/**
 * The NIM stream parser. These are the cases that silently lose words rather
 * than throwing, which is why they are tested directly instead of through a
 * live request: a dropped frame would look like a shorter answer, not a bug.
 */

/** A response whose body yields exactly these byte chunks, in order. */
function responseOf(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream);
}

async function collect(chunks: string[]): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of readServerSentEvents(responseOf(chunks))) out.push(frame);
  return out;
}

describe("readServerSentEvents", () => {
  it("yields each frame's payload in order", async () => {
    expect(await collect(['data: {"a":1}\n\n', 'data: {"a":2}\n\n'])).toEqual(['{"a":1}', '{"a":2}']);
  });

  it("rejoins a frame split across reads", async () => {
    // The split lands mid-token, which is what a TCP boundary actually does.
    expect(await collect(['data: {"te', 'xt":"hello"}\n\n'])).toEqual(['{"text":"hello"}']);
  });

  it("rejoins a frame split exactly on its blank-line terminator", async () => {
    expect(await collect(['data: {"a":1}\n', '\ndata: {"a":2}\n\n'])).toEqual(['{"a":1}', '{"a":2}']);
  });

  it("keeps a newline inside one frame's data instead of splitting on it", async () => {
    // Two data lines in one frame are one payload joined by a newline, per the
    // SSE spec. Splitting on every newline would emit two invalid JSON halves.
    expect(await collect(['data: line one\ndata: line two\n\n'])).toEqual(["line one\nline two"]);
  });

  it("stops at [DONE] and ignores anything after it", async () => {
    expect(await collect(['data: {"a":1}\n\ndata: [DONE]\n\ndata: {"a":2}\n\n'])).toEqual(['{"a":1}']);
  });

  it("ignores comments, blank frames and non-data fields", async () => {
    expect(await collect([': keep-alive\n\nevent: ping\n\ndata: {"a":1}\n\n'])).toEqual(['{"a":1}']);
  });

  it("handles CRLF line endings", async () => {
    expect(await collect(['data: {"a":1}\r\n\r\n'])).toEqual(['{"a":1}']);
  });

  it("yields a final frame that has no trailing blank line", async () => {
    expect(await collect(['data: {"a":1}'])).toEqual(['{"a":1}']);
  });

  it("tolerates a payload with no space after the colon", async () => {
    expect(await collect(['data:{"a":1}\n\n'])).toEqual(['{"a":1}']);
  });

  it("returns nothing for an empty body", async () => {
    expect(await collect([])).toEqual([]);
  });
});
