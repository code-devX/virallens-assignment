/**
 * A streaming filter that keeps the prompt's own tags out of the answer the
 * reader sees.
 *
 * `stripPromptScaffolding` cleans the *stored* answer, which is enough for a
 * reload but not for the live view: tokens are forwarded as they arrive, so by
 * the time the full text can be inspected the reader has already seen it. This
 * holds back just enough of the stream to decide.
 *
 * It only drops the tags, not the text between them. Suppressing content would
 * mean holding an unbounded amount of the answer against the chance that a
 * closing tag arrives, and the failure it guards against — a small model
 * imitating the structure it was shown — produces a stray word at worst once
 * the brackets are gone. The stored copy removes the element whole.
 *
 * Cost is one scan of each chunk and a buffer bounded by `MAX_HOLD`. The
 * bound is what makes it safe: without it, a single `<` in ordinary prose
 * ("values < 10 are rejected") at the end of a stream would hold the rest of
 * the answer forever.
 */

/** The element names this prompt uses. Nothing else is touched. */
const NAMES = ["sources", "matches", "source", "context", "document"] as const;

/** A complete tag of ours: `<name …>`, `</name>` or `<name …/>`. */
const COMPLETE = new RegExp(`^</?(?:${NAMES.join("|")})\\b[^>]*>`, "i");

/**
 * How much text may be held while deciding. A tag of ours is short; this is
 * generous enough for a long attribute list and small enough that a false
 * hold costs the reader nothing they would notice.
 */
const MAX_HOLD = 120;

export interface Scrubber {
  /** Text that is safe to forward now. May be empty while a decision is pending. */
  push(chunk: string): string;
  /** Whatever is still held, at the end of the stream. */
  flush(): string;
}

/**
 * True when `text` starts with something that could still grow into a tag of
 * ours — `<`, `<ma`, `<matches` with no `>` yet — and so must be held rather
 * than forwarded.
 */
function mayBecomeTag(text: string): boolean {
  if (!text.startsWith("<")) return false;
  // A complete tag is a decision, not a maybe.
  if (COMPLETE.test(text)) return false;

  const body = text.slice(text.startsWith("</") ? 2 : 1);
  // `<` or `</` alone: anything could follow.
  if (body.length === 0) return true;

  const lower = body.toLowerCase();
  for (const name of NAMES) {
    // Still spelling the name out.
    if (name.startsWith(lower)) return true;
    // Name complete, attributes or `>` still to come. `\b` guards against
    // `<sourcemap>`, which is not ours and must be forwarded.
    if (lower.startsWith(name) && !/[\p{L}\p{N}_-]/u.test(lower.charAt(name.length))) {
      return !text.includes(">");
    }
  }
  return false;
}

export function createScrubber(): Scrubber {
  let held = "";

  /** Consume `held` as far as a decision can be made; return what may be sent. */
  const drain = (final: boolean): string => {
    let out = "";

    for (;;) {
      const open = held.indexOf("<");
      if (open === -1) {
        out += held;
        held = "";
        return out;
      }

      // Everything before the bracket is ordinary text.
      out += held.slice(0, open);
      held = held.slice(open);

      const complete = COMPLETE.exec(held);
      if (complete) {
        held = held.slice(complete[0].length);
        continue;
      }

      // Not a tag of ours and cannot become one: forward the bracket and keep
      // looking after it.
      if (!mayBecomeTag(held)) {
        out += "<";
        held = held.slice(1);
        continue;
      }

      // It could still become one. Hold — unless the stream has ended, or the
      // hold has grown past the point where a tag of ours was ever plausible.
      if (final || held.length > MAX_HOLD) {
        out += held;
        held = "";
      }
      return out;
    }
  };

  return {
    push(chunk: string): string {
      held += chunk;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
  };
}
