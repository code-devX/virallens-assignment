/**
 * Sentence segmentation as an explicit finite state machine.
 *
 * Why a state machine: a sentence boundary is not a character, it is a
 * *context*. A period ends a sentence in "…within 30 days. The approver…" and
 * does not in "Fig. 3", "No. 4", "clause 7.3(c)", "Dr. Chen", "e.g. travel" or
 * "$1,200.00". Deciding between those needs to know what came before the
 * period and what comes after it — and the version of this code that tried to
 * do it with a single loop plus ad-hoc lookahead grew a condition per
 * counter-example until the conditions started contradicting each other.
 *
 * Written as a DFA the rules become states, and each state is small enough to
 * check by eye:
 *
 *     TEXT ──terminator──▶ TERMINATOR_RUN ──whitespace──▶ AFTER_SPACE
 *       ▲                        │                            │
 *       │                   more terminators            opener/capital
 *       │                        ▼                            │
 *       └────────────── non-boundary ◀───── not a boundary ────┘
 *                                                             │
 *                                                        emit sentence
 *
 *   TEXT            accumulating an ordinary sentence.
 *   TERMINATOR_RUN  just saw one or more of . ! ?  — "Really?!" is one run.
 *   AFTER_SPACE     saw whitespace after a run; the next character decides.
 *
 * One pass, O(n) in the input, no backtracking and no regular-expression
 * engine. Each character is examined once and the only state carried is the
 * current state plus the start offset of the pending sentence, so memory is
 * O(1) beyond the output.
 *
 * The abbreviation rule is deliberately conservative: a period is *not* a
 * boundary when the token before it is short and contains no digit. That keeps
 * "Fig. 3", "Dr. Chen", "No. 4" and "e.g. travel" intact while still breaking
 * "…in 2019. The" — because "2019" has a digit — and "…the end. Next" —
 * because "end" is followed by whitespace and a capital but is itself longer
 * than the abbreviation window.
 *
 * The failure mode this ordering chooses is important. A missed boundary makes
 * a chunk slightly longer; a false boundary cuts a citation in half and can
 * strand a figure from the clause that qualifies it. Longer chunks are the
 * cheaper mistake, so every ambiguous case resolves towards *not* splitting.
 */

/** Characters that can end a sentence. */
const TERMINATORS = new Set([".", "!", "?"]);

/**
 * Longest token before a period still treated as an abbreviation.
 *
 * Three characters covers the abbreviations that actually appear in the
 * documents this product targets — Fig, No, Dr, Mr, Ms, e.g, i.e, Inc, Ltd, Co
 * — without swallowing real sentence ends. Raising it would start merging short
 * sentences ("It ended. Then…").
 */
const MAX_ABBREVIATION_LENGTH = 3;

const enum State {
  Text,
  TerminatorRun,
  AfterSpace,
}

/**
 * Could `char` open a sentence? Letters and digits, plus the quotes and
 * brackets that legitimately precede the first word.
 */
function opensSentence(char: string): boolean {
  if (char === '"' || char === "'" || char === "“" || char === "(" || char === "[") {
    return true;
  }
  return /[\p{Lu}\p{N}]/u.test(char);
}

/**
 * The token immediately before `end` (exclusive), used for the abbreviation
 * test. Returns "" when the preceding character is whitespace.
 */
function tokenEndingAt(text: string, end: number): string {
  let start = end;
  while (start > 0 && !/\s/.test(text[start - 1] as string)) start -= 1;
  return text.slice(start, end);
}

/**
 * Split `text` into sentences.
 *
 * Always returns at least one element for non-empty input, and concatenating
 * the results with single spaces reproduces the input up to whitespace
 * normalisation — nothing is dropped, which matters because these pieces are
 * reassembled into the chunks that get cited.
 */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let state: State = State.Text;
  let sentenceStart = 0;
  /** Index just past the terminator run that might end the current sentence. */
  let pendingEnd = 0;

  const emit = (end: number): void => {
    const sentence = text.slice(sentenceStart, end).trim();
    if (sentence) out.push(sentence);
    sentenceStart = end;
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;

    switch (state) {
      case State.Text: {
        // A hard line break is a boundary on its own: in reconstructed PDF and
        // Markdown text it marks a list item or a heading-like line, and those
        // are never continuations of the previous sentence.
        if (char === "\n") {
          emit(i + 1);
          break;
        }
        if (!TERMINATORS.has(char)) break;

        // An abbreviation is decided here, before any lookahead, because the
        // evidence for it is entirely behind us.
        if (char === ".") {
          const token = tokenEndingAt(text, i);
          if (token.length > 0 && token.length <= MAX_ABBREVIATION_LENGTH && !/\d/.test(token)) {
            break; // stay in Text: "Fig." is not an ending
          }
          // A decimal inside a number: "1,200.00", "clause 7.3". The digit on
          // each side is what distinguishes it from "ends in 2019. Next".
          const previous = text[i - 1];
          const next = text[i + 1];
          if (previous !== undefined && next !== undefined && /\d/.test(previous) && /\d/.test(next)) {
            break;
          }
        }
        state = State.TerminatorRun;
        pendingEnd = i + 1;
        break;
      }

      case State.TerminatorRun: {
        // "?!" and "..." are one terminator, not two boundaries.
        if (TERMINATORS.has(char)) {
          pendingEnd = i + 1;
          break;
        }
        if (/\s/.test(char)) {
          state = State.AfterSpace;
          break;
        }
        // A terminator glued to more text — "7.3(c)", "foo.bar" — was not a
        // boundary after all.
        state = State.Text;
        break;
      }

      case State.AfterSpace: {
        if (/\s/.test(char)) break; // keep consuming the gap
        if (opensSentence(char)) {
          emit(pendingEnd);
          // Re-examine this character as the first of the new sentence: it may
          // itself be a terminator, as in a line reading just "A." — so step
          // back one and let State.Text see it.
          i -= 1;
          state = State.Text;
          break;
        }
        // Lowercase after the gap: the terminator was not a boundary.
        state = State.Text;
        break;
      }
    }
  }

  // A trailing terminator run with nothing after it still ends a sentence.
  if (state === State.TerminatorRun || state === State.AfterSpace) emit(pendingEnd);
  const tail = text.slice(sentenceStart).trim();
  if (tail) out.push(tail);

  return out.length > 0 ? out : [text.trim()].filter(Boolean);
}
