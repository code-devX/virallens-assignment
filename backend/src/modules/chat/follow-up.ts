/**
 * Does a follow-up question depend on the conversation to be understood?
 *
 * Rewriting a follow-up into a standalone query costs a model round trip
 * before retrieval can even start, which is the largest fixed delay before
 * the first token of an answer. Most follow-ups that need it announce
 * themselves: they point back ("what about *that* clause?", "and for
 * managers?", "why?"). A question that names its own subject ("What is the
 * notice period for contractors?") retrieves just as well verbatim, so the
 * round trip is skipped for it.
 *
 * The check is deliberately generous. A false positive costs one cheap call
 * that would have run anyway before this gate existed; a false negative costs
 * retrieval quality on that turn. So anything that might refer back counts.
 *
 * Cost: one pass over the question's words with O(1) Set lookups, so O(n) in
 * the question's length and no allocation beyond the word list.
 */

/** Words that only mean something with the earlier turns in view. */
const REFERRING = new Set([
  // Pronouns and determiners that point back.
  "it", "its", "it's", "itself",
  "they", "them", "their", "theirs", "themselves",
  "he", "him", "his", "she", "her", "hers",
  "this", "that", "these", "those",
  "there", "here",
  // Ordinal and comparative references to something already mentioned.
  "one", "ones", "former", "latter", "same", "other", "others", "another",
  "above", "previous", "prior", "earlier", "aforementioned", "else",
  "both", "either", "neither",
  // Requests to continue rather than to start.
  "more", "again", "elaborate", "expand", "also", "too",
]);

/** Openers that continue the previous question rather than ask a new one. */
const CONTINUATIONS = new Set(["and", "but", "or", "so", "then", "also", "plus"]);

/** "what about X?" / "how about X?" are follow-ups even when X is concrete. */
const ABOUT_OPENER = /^(what|how)\s+about\b/;

/** At or below this many words a question is a fragment, not a standalone query. */
const FRAGMENT_WORDS = 4;

const WORD = /[a-z]+(?:'[a-z]+)?/g;

export function needsRewrite(question: string): boolean {
  const normalised = question.toLowerCase().replace(/[‘’]/g, "'").trim();
  const words = normalised.match(WORD) ?? [];

  if (words.length <= FRAGMENT_WORDS) return true;
  if (CONTINUATIONS.has(words[0] ?? "")) return true;
  if (ABOUT_OPENER.test(normalised)) return true;

  for (const word of words) {
    if (REFERRING.has(word)) return true;
  }
  return false;
}
