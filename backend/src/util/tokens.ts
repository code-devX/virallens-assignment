/**
 * Token estimation.
 *
 * Chunk sizing needs a token count thousands of times per document, so paying
 * for a real tokenizer call per chunk is not an option. This is a deliberate
 * approximation calibrated for English prose and tabular text: ~3.6 chars per
 * token for words, plus one token per run of punctuation/symbols. It runs
 * within roughly ±12% of the real count on the documents we tested, which is
 * well inside the slack the chunk target already has.
 *
 * It is used for *budgeting only* — never for billing or for hard API limits.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  // Word-ish runs: letters, digits, apostrophes.
  const words = text.match(/[\p{L}\p{N}'’]+/gu);
  if (words) {
    for (const word of words) tokens += Math.max(1, Math.ceil(word.length / 3.6));
  }
  // Punctuation, symbols and CJK characters tokenize close to 1:1.
  const symbols = text.match(/[^\p{L}\p{N}\s'’]/gu);
  if (symbols) tokens += symbols.length;
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu);
  if (cjk) tokens += cjk.length;
  // Newlines are cheap but not free.
  const newlines = text.match(/\n/g);
  if (newlines) tokens += Math.ceil(newlines.length / 2);
  return tokens;
}

/** Trim to a token budget on a word boundary. */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  // Binary search the character length whose estimate fits.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const cut = text.slice(0, lo);
  const lastBreak = cut.lastIndexOf(" ");
  return (lastBreak > lo * 0.6 ? cut.slice(0, lastBreak) : cut).trimEnd();
}
