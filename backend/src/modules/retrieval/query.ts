/**
 * Turning a question into a search query.
 *
 * One transformation lives here, and it exists because of a measurement.
 *
 * A question like "which of my documents talks about autoclaving?" carries
 * two parts: the topic, and a frame asking where the topic is. Only the topic
 * is searchable, and the frame actively costs recall on both retrievers:
 *
 *   · on the vector side it dilutes the signal. Measured against a lab
 *     protocol, "Which file covers autoclaving?" scored 0.26 where
 *     "autoclave" scored 0.31 — with a similarity floor at 0.20, that gap is
 *     the difference between an answer and a refusal for anything borderline.
 *   · on the lexical side it is worse than useless. The lexical query relaxes
 *     its terms to OR for recall, so the frame's own words ("document",
 *     "file", "talks") match any passage that happens to contain them, and a
 *     passage about document retention outranks the answer.
 *
 * So the frame is removed before searching, and the original question still
 * goes to the model — it needs to know it was asked *where* something is, in
 * order to answer with a document name.
 *
 * Conservative by construction. Only a leading frame immediately followed by
 * a topic is removed, the result must still have content, and nothing in the
 * middle of a question is touched. A question that is not clearly a locating
 * question comes back unchanged.
 */

/**
 * Locating frames, each anchored to the start.
 *
 * Written out rather than generated from word lists so that every phrase
 * matched here can be read and judged. The alternations are ordered longest
 * first where they overlap, because a regex alternation is first-match, not
 * longest-match: "which of my documents" must be tried before "which".
 */
const FRAMES: readonly RegExp[] = [
  // "which (of my|of the|of these)? document|file|pdf|report|doc (mentions|covers|…)"
  /^\s*(?:in\s+)?(?:which|what)\s+(?:one\s+)?(?:of\s+(?:my|the|these|those)\s+)?(?:documents?|files?|pdfs?|reports?|docs?|papers?)\s+(?:do(?:es)?\s+(?:it|they)\s+say\s+about\s+|(?:is|are)\s+(?:about|on)\s+|mentions?\s+|talks?\s+about\s+|covers?\s+|discuss(?:es)?\s+|describes?\s+|contains?\s+|includes?\s+|refers?\s+to\s+|has\s+|have\s+|says?\s+about\s+|explains?\s+|states?\s+|defines?\s+|sets?\s+out\s+|(?:is|are)\s+)/i,
  // "where (is|are|does it say|can I find|do I find|would I find) …"
  /^\s*where\s+(?:in\s+(?:my|the|these)\s+(?:documents?|files?|pdfs?)\s+)?(?:is|are|does\s+it\s+say|do(?:es)?\s+(?:it|they)\s+(?:say|mention|cover)|can\s+i\s+find|do\s+i\s+find|would\s+i\s+find|should\s+i\s+look\s+for)\s+/i,
  // "which document(s) should I read (for|about) …"
  /^\s*(?:which|what)\s+(?:of\s+(?:my|the|these)\s+)?(?:documents?|files?|pdfs?|docs?)\s+should\s+i\s+(?:read|check|look\s+(?:at|in))\s+(?:for|about|on)\s+/i,
  // "find me the document (about|on|covering) …"
  /^\s*(?:find|show|give|tell)\s+(?:me\s+)?(?:the|a|which|my)?\s*(?:documents?|files?|pdfs?|docs?)\s+(?:that\s+)?(?:about|on|covering|mentioning|with|containing|discussing)\s+/i,
  // "does any of my documents (mention|cover) …"
  /^\s*(?:do|does)\s+any\s+(?:of\s+)?(?:my|the|these)?\s*(?:documents?|files?|pdfs?|docs?)\s+(?:mention|cover|discuss|contain|say\s+about|talk\s+about|include|describe)\s+/i,
];

const TRAILING_NOISE = /[\s?!.,;:]+$/;

/**
 * Words that carry no topic.
 *
 * "Where is it?" strips to "it", which is long enough to pass a length check
 * and retrieves nothing useful — the original question at least has words in
 * it. A pronoun-only question is a follow-up, and resolving those is the
 * rewrite step's job, not this one's.
 */
const FUNCTION_WORDS = new Set([
  "it",
  "that",
  "this",
  "these",
  "those",
  "they",
  "them",
  "one",
  "any",
  "all",
  "the",
  "a",
  "an",
  "mine",
  "ours",
  "there",
  "here",
]);

/** True when every word left is a function word, so nothing is being asked about. */
function hasNoTopic(topic: string): boolean {
  const words = topic.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!words) return true;
  return words.every((word) => FUNCTION_WORDS.has(word));
}

/**
 * Strip a leading "which document…" frame, leaving the topic.
 *
 * Returns the question unchanged when it is not a locating question, when the
 * frame would leave fewer than two characters of topic behind, or when what
 * remains has no letter or digit in it — a query of punctuation retrieves
 * nothing and would turn a weak answer into no answer at all.
 */
export function stripLocatingFrame(question: string): string {
  for (const frame of FRAMES) {
    const match = frame.exec(question);
    if (!match) continue;
    const topic = question.slice(match[0].length).replace(TRAILING_NOISE, "").trim();
    // Guards, in the order they can bite: nothing left, nothing searchable
    // left, or so little left that the original was more informative.
    if (topic.length < 2) return question;
    if (!/[\p{L}\p{N}]/u.test(topic)) return question;
    if (hasNoTopic(topic)) return question;
    return topic;
  }
  return question;
}

/** True when `stripLocatingFrame` would change this question. */
export function isLocatingQuestion(question: string): boolean {
  return stripLocatingFrame(question) !== question;
}
