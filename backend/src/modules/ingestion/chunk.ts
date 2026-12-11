import { estimateTokens } from "../../util/tokens.js";
import { headingPath } from "../../util/text.js";
import { splitSentences } from "../../lib/sentence-scanner.js";
import type { ExtractedBlock } from "./extract/index.js";

/**
 * Structure-aware chunking.
 *
 * A chunk is the unit of retrieval *and* the unit of citation, so the two
 * requirements pulling against each other are: big enough that the passage
 * answers the question on its own, small enough that the user can check it
 * against the source in a few seconds.
 *
 * Four rules do most of the work:
 *
 *   1. **Never split a table.** A row without its header row is worse than
 *      useless — it reads as fact while being unlabelled. Tables are their own
 *      chunks; an oversized table is split by rows with the header repeated.
 *   2. **Never cross a heading at or above the current level.** A new section
 *      is a new topic, and a chunk spanning two topics embeds as neither.
 *   3. **Prefix every chunk with its heading breadcrumb.** "Parental leave is
 *      18 weeks" is ambiguous; "Benefits › Leave › Parental: ... 18 weeks" is
 *      not, and the breadcrumb is also indexed lexically.
 *   4. **Overlap prose chunks by whole sentences.** Sentence boundaries, not a
 *      token count, so an overlap never starts mid-clause.
 */

export interface ChunkDraft {
  ordinal: number;
  kind: "prose" | "table";
  headingPath: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  /** Text sent to the embedding model and shown as the citation excerpt. */
  content: string;
  contentTokens: number;
}

export interface ChunkOptions {
  targetTokens: number;
  overlapTokens: number;
  /** Chunks below this are folded into their neighbour instead of indexed. */
  minTokens?: number;
}

interface Pending {
  parts: string[];
  tokens: number;
  pageFrom: number;
  pageTo: number;
  headings: string[];
}

export function chunkDocument(
  blocks: readonly ExtractedBlock[],
  options: ChunkOptions,
): ChunkDraft[] {
  const minTokens = options.minTokens ?? Math.max(24, Math.floor(options.targetTokens * 0.12));
  const chunks: ChunkDraft[] = [];
  /**
   * The enclosing headings, outermost first. Stored with their levels and kept
   * dense: a document that jumps from an h1 straight to an h3 (common in real
   * Word files) must still produce "Part A › Detail" rather than a stack with
   * a hole in it.
   */
  let headingStack: Array<{ level: number; text: string }> = [];
  const headings = (): string[] => headingStack.map((h) => h.text);
  let pending: Pending | null = null;

  const flush = () => {
    if (!pending || pending.parts.length === 0) return;
    const body = pending.parts.join("\n\n").trim();
    if (body) {
      chunks.push(
        makeChunk({
          ordinal: chunks.length,
          kind: "prose",
          headings: pending.headings,
          pageFrom: pending.pageFrom,
          pageTo: pending.pageTo,
          body,
        }),
      );
    }
    pending = null;
  };

  /**
   * Carry the tail of the chunk just emitted into the next one.
   *
   * Only within the same section. Overlapping across a heading boundary
   * produces a chunk whose breadcrumb says "Expenses" and whose first
   * sentence is about parental leave — the citation then points a reader at
   * the wrong part of the document, which is worse than losing the overlap.
   */
  const startWithOverlap = (block: ExtractedBlock): Pending => {
    const currentHeadings = headings();
    const previous = chunks[chunks.length - 1];
    const parts: string[] = [];
    let tokens = 0;

    const sameSection = previous?.headingPath === (headingPath(currentHeadings) ?? null);

    if (previous && sameSection && previous.kind === "prose" && options.overlapTokens > 0) {
      const tail = sentenceTail(stripBreadcrumb(previous.content), options.overlapTokens);
      if (tail) {
        parts.push(tail);
        tokens = estimateTokens(tail);
      }
    }
    return {
      parts,
      tokens,
      pageFrom: block.pageFrom,
      pageTo: block.pageTo,
      headings: currentHeadings,
    };
  };

  for (const block of blocks) {
    if (block.type === "heading") {
      // Rule 2: a heading closes the current chunk.
      flush();
      const level = Math.min(6, Math.max(1, block.level ?? 1));
      // Drop this heading's level and anything deeper: a new h1 ends every
      // subsection under the previous one.
      headingStack = headingStack.filter((h) => h.level < level);
      headingStack.push({ level, text: block.text });
      continue;
    }

    if (block.type === "table") {
      // Rule 1: tables stand alone.
      flush();
      for (const piece of splitTable(block.text, options.targetTokens)) {
        chunks.push(
          makeChunk({
            ordinal: chunks.length,
            kind: "table",
            headings: headings(),
            pageFrom: block.pageFrom,
            pageTo: block.pageTo,
            body: piece,
          }),
        );
      }
      continue;
    }

    const paragraphTokens = estimateTokens(block.text);

    // A single paragraph over budget is split on sentence boundaries.
    if (paragraphTokens > options.targetTokens) {
      flush();
      const pieces = splitProse(block.text, options.targetTokens, options.overlapTokens);
      for (const piece of pieces) {
        chunks.push(
          makeChunk({
            ordinal: chunks.length,
            kind: "prose",
            headings: headings(),
            pageFrom: block.pageFrom,
            pageTo: block.pageTo,
            body: piece,
          }),
        );
      }
      continue;
    }

    pending ??= startWithOverlap(block);
    if (pending.tokens + paragraphTokens > options.targetTokens && pending.parts.length > 0) {
      flush();
      pending = startWithOverlap(block);
    }
    pending.parts.push(block.text);
    pending.tokens += paragraphTokens;
    pending.pageTo = Math.max(pending.pageTo, block.pageTo);
    pending.pageFrom = Math.min(pending.pageFrom, block.pageFrom);
  }
  flush();

  return mergeTinyChunks(chunks, minTokens, options.targetTokens);
}

const BREADCRUMB_SEPARATOR = "\n\n";

function makeChunk(input: {
  ordinal: number;
  kind: "prose" | "table";
  headings: readonly string[];
  pageFrom: number;
  pageTo: number;
  body: string;
}): ChunkDraft {
  const path = headingPath(input.headings);
  // Rule 3. The breadcrumb is part of the embedded text *and* part of the
  // excerpt, so what was matched is what the user is shown.
  const content = path ? `${path}${BREADCRUMB_SEPARATOR}${input.body}` : input.body;
  return {
    ordinal: input.ordinal,
    kind: input.kind,
    headingPath: path,
    pageFrom: input.pageFrom,
    pageTo: input.pageTo,
    content,
    contentTokens: estimateTokens(content),
  };
}

function stripBreadcrumb(content: string): string {
  const index = content.indexOf(BREADCRUMB_SEPARATOR);
  if (index === -1) return content;
  const head = content.slice(0, index);
  // Only strip it if it really is a breadcrumb and not a first paragraph.
  return head.includes("›") || head.length < 120 ? content.slice(index + 2) : content;
}

/** Pack sentences up to `targetTokens`, overlapping by whole sentences. */
function splitProse(text: string, targetTokens: number, overlapTokens: number): string[] {
  const sentences = splitSentences(text);
  const pieces: string[] = [];
  let current: string[] = [];
  let tokens = 0;

  for (const sentence of sentences) {
    const sentenceTokens = estimateTokens(sentence);

    // A single sentence longer than the budget (tables-as-text, minified
    // content) is cut on word boundaries rather than dropped.
    if (sentenceTokens > targetTokens) {
      if (current.length > 0) {
        pieces.push(current.join(" "));
        current = [];
        tokens = 0;
      }
      pieces.push(...hardWrap(sentence, targetTokens));
      continue;
    }

    if (tokens + sentenceTokens > targetTokens && current.length > 0) {
      pieces.push(current.join(" "));
      const overlap = takeTailSentences(current, overlapTokens);
      current = overlap;
      tokens = estimateTokens(overlap.join(" "));
    }
    current.push(sentence);
    tokens += sentenceTokens;
  }
  if (current.length > 0) pieces.push(current.join(" "));
  return pieces;
}

function takeTailSentences(sentences: readonly string[], budget: number): string[] {
  if (budget <= 0) return [];
  const tail: string[] = [];
  let tokens = 0;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const sentence = sentences[i] as string;
    const sentenceTokens = estimateTokens(sentence);
    if (tokens + sentenceTokens > budget && tail.length > 0) break;
    tail.unshift(sentence);
    tokens += sentenceTokens;
    if (tokens >= budget) break;
  }
  return tail;
}

export function sentenceTail(text: string, budget: number): string {
  return takeTailSentences(splitSentences(text), budget).join(" ");
}

function hardWrap(text: string, targetTokens: number): string[] {
  const words = text.split(/\s+/);
  const pieces: string[] = [];
  let current: string[] = [];
  let tokens = 0;
  for (const word of words) {
    const wordTokens = estimateTokens(word) + 1;
    if (tokens + wordTokens > targetTokens && current.length > 0) {
      pieces.push(current.join(" "));
      current = [];
      tokens = 0;
    }
    current.push(word);
    tokens += wordTokens;
  }
  if (current.length > 0) pieces.push(current.join(" "));
  return pieces;
}

/**
 * Split an oversized Markdown table by rows, repeating the header and
 * separator in every piece so each one can be read on its own.
 */
export function splitTable(markdown: string, targetTokens: number): string[] {
  if (estimateTokens(markdown) <= targetTokens) return [markdown];

  const lines = markdown.split("\n");
  const hasHeader = lines.length >= 2 && /^\|[\s:|-]+\|$/.test((lines[1] ?? "").trim());
  const header = hasHeader ? lines.slice(0, 2) : [];
  const bodyRows = hasHeader ? lines.slice(2) : lines;
  const headerTokens = estimateTokens(header.join("\n"));

  const pieces: string[] = [];
  let current: string[] = [];
  let tokens = headerTokens;

  for (const row of bodyRows) {
    const rowTokens = estimateTokens(row);
    if (tokens + rowTokens > targetTokens && current.length > 0) {
      pieces.push([...header, ...current].join("\n"));
      current = [];
      tokens = headerTokens;
    }
    current.push(row);
    tokens += rowTokens;
  }
  if (current.length > 0) pieces.push([...header, ...current].join("\n"));
  return pieces;
}

/**
 * Fold away chunks too small to retrieve usefully (a stray caption, a one-line
 * paragraph between two headings) by appending them to the previous chunk when
 * that leaves it inside budget. Never merges across kinds — a table stays a
 * table.
 */
function mergeTinyChunks(
  chunks: readonly ChunkDraft[],
  minTokens: number,
  targetTokens: number,
): ChunkDraft[] {
  const out: ChunkDraft[] = [];
  for (const chunk of chunks) {
    const previous = out[out.length - 1];
    const tooSmall = chunk.contentTokens < minTokens;
    const canMerge =
      previous &&
      tooSmall &&
      previous.kind === chunk.kind &&
      previous.headingPath === chunk.headingPath &&
      previous.contentTokens + chunk.contentTokens <= targetTokens * 1.15;

    if (canMerge && previous) {
      const body = stripBreadcrumb(chunk.content);
      previous.content = `${previous.content}\n\n${body}`;
      previous.contentTokens = estimateTokens(previous.content);
      previous.pageTo = Math.max(previous.pageTo ?? 0, chunk.pageTo ?? 0) || previous.pageTo;
      continue;
    }
    out.push({ ...chunk, ordinal: out.length });
  }
  return out;
}

/**
 * Re-exported so callers depend on the chunker rather than on which scanner it
 * uses. The implementation is an explicit DFA — see `src/lib/sentence-scanner.ts`
 * for why a state machine and not a regular expression.
 */
export { splitSentences };
