import type { CitationDto } from "../../contract/index.js";
import type { RetrievedPassage } from "../retrieval/retrieve.js";

/**
 * Resolve the `[S1]` markers in a generated answer against the passages that
 * were actually supplied.
 *
 * This is a verification step, not just parsing. The model is told to cite
 * only the refs it was given, but "told to" is not a guarantee, so:
 *
 *   - a marker naming a ref that was not supplied is dropped from the citation
 *     list and counted, because a citation that points nowhere is worse than
 *     none — it looks checkable and is not;
 *   - citations are returned in the order they first appear in the answer, so
 *     the UI's numbering matches the reading order;
 *   - the parse is done on the finished text rather than on the stream, since
 *     a marker can be split across two deltas.
 */

/** Matches [S1], [S1, S2] and [S1][S2]. */
const MARKER = /\[\s*(S\d{1,3}(?:\s*,\s*S\d{1,3})*)\s*\]/gi;
const REF = /S\d{1,3}/gi;

export interface CitationResolution {
  citations: CitationDto[];
  /** Refs the model invented. Logged as a quality signal. */
  unknownRefs: string[];
  /** True when the answer makes factual-looking claims with no citation at all. */
  uncited: boolean;
}

export function resolveCitations(
  answer: string,
  passages: readonly RetrievedPassage[],
): CitationResolution {
  const byRef = new Map(passages.map((passage) => [passage.ref.toUpperCase(), passage]));
  const citations: CitationDto[] = [];
  const seen = new Set<string>();
  const unknownRefs = new Set<string>();

  for (const match of answer.matchAll(MARKER)) {
    const group = match[1];
    if (!group) continue;
    for (const rawRef of group.match(REF) ?? []) {
      const ref = rawRef.toUpperCase();
      const passage = byRef.get(ref);
      if (!passage) {
        unknownRefs.add(ref);
        continue;
      }
      if (seen.has(ref)) continue;
      seen.add(ref);
      citations.push({
        ref: passage.ref,
        chunkId: passage.chunkId,
        documentId: passage.documentId,
        documentTitle: passage.documentTitle,
        versionNo: passage.versionNo,
        pageFrom: passage.pageFrom,
        pageTo: passage.pageTo,
      });
    }
  }

  return {
    citations,
    unknownRefs: [...unknownRefs],
    uncited: citations.length === 0 && looksLikeAnAnswer(answer),
  };
}

/**
 * Distinguish "here is an answer, uncited" from "I could not find this".
 *
 * A refusal is short and contains a not-found phrase; anything longer with no
 * citation is an answer the model failed to ground, which the UI flags.
 */
function looksLikeAnAnswer(answer: string): boolean {
  const text = answer.trim();
  if (text.length < 80) return false;
  return !/\b(could not|couldn't|cannot|can't|don't|do not|unable to) find\b|\bnot (?:in|mentioned|covered|present|stated) (?:in )?(?:the|your|these|any)\b|\bno (?:relevant |matching )?(?:passages?|information|mention|documents?)\b/i.test(
    text,
  );
}

/**
 * Strip markers for contexts that must not show them (the conversation title,
 * the text handed back to the model as history on the next turn).
 */
export function stripCitationMarkers(answer: string): string {
  return answer
    .replace(MARKER, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

/**
 * Remove any of the prompt's own structure that the model echoed back.
 *
 * A safety net, not the fix. The fix is in `prompts.ts`: the rules no longer
 * name the envelope tags, because naming one taught a small model to write
 * it — observed in a real run, where the answer was correct and then carried
 * a `<matches>` element the prompt had never contained.
 *
 * Kept anyway for two reasons. A model imitates structure it has been shown,
 * and it has been shown `<source>` and `<context>` elements in every prompt;
 * and the product's promise is a grounded answer a person can read, so
 * leaking the machinery into it is a visible defect however rarely it
 * happens.
 *
 * Deliberately narrow: only the four element names this prompt actually uses,
 * paired or self-closing, with their contents. A general "strip anything in
 * angle brackets" would eat legitimate answer text — a passage about
 * `<thead>` in an HTML spec, or an inequality written as `a <b`.
 */
const SCAFFOLDING =
  /<\/?(?:sources|matches|source|context|document)\b[^>]*>[\s\S]*?<\/(?:sources|matches|source|context|document)>|<\/?(?:sources|matches|source|context|document)\b[^>]*\/?>/gi;

export function stripPromptScaffolding(answer: string): string {
  const cleaned = answer.replace(SCAFFOLDING, "");
  // Only the blank lines the removal created are collapsed. Reflowing the
  // whole answer would change Markdown the model wrote on purpose.
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}
