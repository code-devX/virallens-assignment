import { createHash } from "node:crypto";

/**
 * Every cache key the app uses, built in one place.
 *
 * Three rules hold across all of them.
 *
 * **No user content in a key.** Question text is hashed, never written
 * literally. §3 of the engineering standards forbids logging query text, and
 * a Redis key is a stored, listable artefact — `KEYS *` on a shared Redis
 * would otherwise read out everything anyone had asked.
 *
 * **Every input that changes the answer is in the key.** A key is a promise
 * that the stored value is still correct, so anything the value depends on —
 * the embedding model, the generation model, the system prompt, the documents
 * in scope, the state of those documents — belongs in it. Nothing is
 * invalidated by remembering to; a changed input simply addresses a different
 * key. That is the difference between a cache that can serve stale evidence
 * and one that cannot.
 *
 * **A format change cannot read old values.** `SCHEMA` is in every key, so
 * changing what a value contains means bumping one constant rather than
 * hunting for entries written by the previous version.
 */

const SCHEMA = "v3";
const PREFIX = "dc";

/** Short digest. 128 bits is far past collision risk for a cache keyspace. */
function digest(...parts: readonly string[]): string {
  const hash = createHash("sha256");
  // NUL cannot occur in any of these inputs, so no two distinct tuples can
  // produce the same concatenation — "ab" + "c" must not collide with
  // "a" + "bc".
  for (const part of parts) {
    hash.update(part);
    hash.update("\u0000");
  }
  return hash.digest("base64url").slice(0, 22);
}

/**
 * Case, punctuation and spacing removed. The base layer under
 * `canonicalQuestion`, and the only normalisation applied to text that will
 * be embedded.
 */
export function normalizeQuestion(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Words dropped from a cache key because they cannot change which passage
 * answers a question: articles, the interrogative frame, copulas, pronouns,
 * and prepositions with no direction or comparison in them.
 *
 * **What is deliberately absent matters more than what is here.** Every word
 * below is one that two questions can differ by while still being the same
 * question. These are *not* in the list, and must never be added:
 *
 * - negation — not, no, never, without, except, unless
 * - comparison — above, below, over, under, more, less, than, most, least,
 *   maximum, minimum, up, down
 * - direction — to, from, into, out (so "London to Paris" never collapses
 *   onto "Paris to London")
 * - position in a sequence — first, last, before, after, within, between
 * - quantifiers — all, any, each, every, both, either, neither, only, same
 * - modals — must, can, should, would, may, might ("must approve" and
 *   "may approve" are different rules)
 *
 * `plainto_tsquery`'s own stopword list is not reused here. Postgres drops
 * "no" and "not" from a text-search query, which is correct for ranking
 * passages and catastrophic for deciding that two questions are the same
 * question.
 */
const FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the",
  "is", "are", "was", "were", "am", "be", "been", "being",
  "do", "does", "did",
  "what", "whats", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "i", "me", "my", "we", "us", "our", "you", "your", "it", "its",
  "this", "that", "these", "those", "there",
  "of", "for", "in", "on", "at", "about", "regarding", "concerning", "as", "by", "with",
  "and", "or",
  "please", "tell", "show", "give", "kindly",
]);

/**
 * The form of a question used for cache lookup.
 *
 * Case, punctuation and the function words above are discarded; **word order
 * is preserved and nothing is stemmed**, so the key is "the content words of
 * this question, in the order they were asked". "What is the annual leave
 * allowance?", "annual leave allowance" and "Annual leave allowance??" are
 * one entry; "notice period for employees" and "notice period for employers"
 * are two, because the word they differ by carries meaning and survives.
 *
 * Order is kept because a bag of words merges "does Alice report to Bob" with
 * "does Bob report to Alice". Stemming is skipped because its mistakes are
 * silent: a stemmer that maps two different words together produces a wrong
 * answer, while one that fails to map two forms of the same word produces
 * only a miss, and a miss costs latency rather than correctness.
 *
 * **This is lexical, not semantic, on purpose.** Matching questions by
 * embedding similarity was measured and rejected: see
 * [`bench/question-similarity.ts`](../../bench/question-similarity.ts). The
 * two ranges overlap completely — the worst real paraphrase scores 0.32 while
 * "Who approves purchases up to 5,000 GBP?" and "…above 5,000 GBP?" score
 * 0.95 — so no similarity threshold separates "the same question" from "the
 * question whose answer is the opposite". A wording that survives this
 * function unchanged is a cache miss, and a miss is the correct outcome.
 *
 * A question made only of function words ("what is it?") canonicalises to
 * nothing, so it falls back to the normalised text rather than colliding with
 * every other contentless question.
 */
/**
 * Contractions, expanded before punctuation is stripped.
 *
 * Order matters and so does `n't`. Stripping punctuation first would turn
 * "doesn't" into the two tokens "doesn" and "t", and dropping a stray "t"
 * would silently merge "does this apply" with "doesn't this apply" — a
 * negation lost in a cache key, which is the worst defect this module could
 * have. Expanding first puts a real "not" in the token stream, and "not" is
 * never a function word.
 *
 * `'s` is simply removed: it is either "is" (droppable) or a possessive,
 * whose owner is the word in front of it and survives either way. The
 * apostrophe must be optional nowhere — `1990s` has none and is untouched.
 */
function expandContractions(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2019\u02bc]/g, "'")
    .replace(/\bcan't\b/g, "can not")
    .replace(/\bwon't\b/g, "will not")
    .replace(/\bshan't\b/g, "shall not")
    .replace(/n't\b/g, " not")
    .replace(/'re\b/g, " are")
    .replace(/'ve\b/g, " have")
    .replace(/'ll\b/g, " will")
    .replace(/'m\b/g, " am")
    .replace(/'d\b/g, " would")
    .replace(/'s\b/g, "");
}

export function canonicalQuestion(text: string): string {
  const normalized = normalizeQuestion(expandContractions(text));
  if (normalized.length === 0) return normalized;
  const content = normalized.split(" ").filter((word) => !FUNCTION_WORDS.has(word));
  return content.length > 0 ? content.join(" ") : normalized;
}

/**
 * A question's embedding.
 *
 * Not fingerprinted against the corpus: an embedding is a pure function of
 * (text, model), so it cannot go stale when a document changes. The model
 * identity is in the key because two models' vectors are not comparable, and
 * serving one for the other would corrupt every similarity score downstream
 * without failing.
 */
export function queryEmbeddingKey(input: {
  userId: string;
  embeddingIdentity: string;
  question: string;
}): string {
  return `${PREFIX}:${SCHEMA}:emb:${input.userId}:${digest(
    input.embeddingIdentity,
    // The raw text, not the normalized form: this value is the embedding of
    // exactly these characters, and the retrieval layer above has already
    // decided which wordings share a result.
    input.question,
  )}`;
}

/**
 * A finished ranking: which passages answered this question, in what order.
 *
 * `corpusFingerprint` is what makes this safe. It digests the live version
 * ids of the documents in scope, so replacing or deleting a document changes
 * the fingerprint and the previous ranking becomes unaddressable in the same
 * instant the document stops answering. There is no invalidation path to get
 * wrong, and no window where superseded text could be served.
 *
 * The value holds passage *ids*, never passage text. A hit still reads the
 * content from Postgres under the user's own id, so a cache hit cannot
 * resurrect a deleted passage or leak one across tenants even if a key were
 * somehow guessed.
 */
export function retrievalKey(input: {
  userId: string;
  embeddingIdentity: string;
  corpusFingerprint: string;
  question: string;
  /** Null when the search covered everything the user has. */
  scope: readonly string[] | null;
  topK: number;
  minScore: number;
}): string {
  return `${PREFIX}:${SCHEMA}:ret:${input.userId}:${digest(
    input.embeddingIdentity,
    input.corpusFingerprint,
    // Sorted: "search A and B" and "search B and A" are the same search, and
    // the picker's click order must not split the entry in two.
    input.scope === null ? "*" : [...input.scope].sort().join(","),
    // Both tune what survives the gate, so a retuned deployment must not read
    // rankings produced under the old numbers.
    `k=${input.topK}`,
    `min=${input.minScore}`,
    canonicalQuestion(input.question),
  )}`;
}

/**
 * A finished answer.
 *
 * Keyed on the evidence rather than on the question alone: `passageIds` is
 * the exact set the model was shown, so an answer is reused only when a fresh
 * run would have put the same passages in front of the same model. That makes
 * the entry's correctness independent of how the ranking was reached.
 *
 * `systemPrompt` is hashed in because the prompt is the specification — the
 * rules about citing and refusing live there, and editing it must retire
 * every answer written under the old rules without anyone having to remember.
 *
 * `priorTurns` is the conversation the model was shown before this question,
 * and it is in the key for the same reason the corpus fingerprint is: it
 * changes the answer. "And outside London?" means different things in
 * different threads, so the transcript is part of what the answer is an
 * answer *to*.
 *
 * It is the **trimmed, stripped** transcript — exactly the messages handed to
 * the model, not everything stored on the conversation. A key must digest
 * what the value depends on; anything more only invents cache misses, and
 * anything less invents wrong hits.
 */
export function answerKey(input: {
  userId: string;
  corpusFingerprint: string;
  question: string;
  passageIds: readonly string[];
  generationModel: string;
  systemPrompt: string;
  priorTurns: readonly { role: "user" | "assistant"; content: string }[];
}): string {
  return `${PREFIX}:${SCHEMA}:ans:${input.userId}:${digest(
    input.corpusFingerprint,
    input.generationModel,
    input.systemPrompt,
    // In selection order: the refs the answer cites ([S1], [S2]) are
    // positional, so a reordered set is a different prompt.
    input.passageIds.join(","),
    canonicalQuestion(input.question),
    // Each turn is its own NUL-terminated part, so no pair of transcripts can
    // concatenate to the same bytes. Raw content, not canonicalised: this is
    // what the model read, character for character.
    `turns=${input.priorTurns.length}`,
    ...input.priorTurns.flatMap((turn) => [turn.role, turn.content]),
  )}`;
}
