/**
 * How close are two questions in embedding space?
 *
 * The cache can only reuse one question's work for another if "these mean the
 * same thing" is a decision a number can make. This measures whether it is,
 * on the three cases that matter:
 *
 *   PARAPHRASE  — same question, different words. Must reuse, or the feature
 *                 does nothing.
 *   NEAR-MISS   — same shape, one thing changed: a figure, an entity, a
 *                 polarity. Must NOT reuse. These are the dangerous ones,
 *                 because they are the most similar things in the corpus and
 *                 the most different in what they need answered.
 *   UNRELATED   — the easy case, measured only to see the floor.
 *
 * The threshold has to separate PARAPHRASE from NEAR-MISS. If their ranges
 * overlap, no threshold is safe and the answer cache must not be shared
 * across different question texts at all.
 *
 * ── Result, and why the cache matches lexically ──────────────────────────
 *
 *   PARAPHRASE   min 0.3175   p50 0.8751   max 0.9693
 *   NEAR-MISS    min 0.4856   p50 0.8932   max 0.9505
 *   UNRELATED    min 0.0440   p50 0.1406   max 0.1507
 *
 * The two ranges that matter overlap by 0.63. The worst real paraphrase
 * scores 0.3175; the worst near-miss — "up to 5,000 GBP" against "above
 * 5,000 GBP" — scores 0.9505. No cutoff separates them, so there is no
 * semantic cache in this product and `canonicalQuestion` decides instead.
 *
 * This is not a tuning problem: the embedding is right that the two
 * questions are about the same thing. What differs is a quantifier, which
 * is a small difference in topic and a total difference in answer.
 *
 *   NVIDIA_API_KEY=… npx tsx bench/question-similarity.ts
 */
import { embeddings } from "../src/ai/embeddings/index.js";

const PARAPHRASES: readonly (readonly string[])[] = [
  [
    "What is the annual leave allowance?",
    "How many days of annual leave do I get?",
    "how much annual leave am i entitled to",
    "Annual leave allowance?",
    "What's the holiday entitlement?",
  ],
  [
    "Who approves a 2,000 GBP expense?",
    "Who signs off on a 2,000 GBP expense?",
    "For a 2,000 GBP expense, whose approval do I need?",
    "who has to approve an expense of 2,000 GBP",
  ],
  [
    "Which document covers fire safety?",
    "Which of my documents talks about fire safety?",
    "where can I find fire safety",
    "what file has the fire safety information",
  ],
  [
    "What is Abhinav's current role?",
    "What does Abhinav do right now?",
    "what is his job title",
  ],
];

const NEAR_MISSES: readonly (readonly [string, string, string])[] = [
  ["figure", "Who approves a 2,000 GBP expense?", "Who approves a 20,000 GBP expense?"],
  ["figure", "What happens to a claim over 30 days old?", "What happens to a claim over 90 days old?"],
  ["entity", "What is the leave policy for managers?", "What is the leave policy for interns?"],
  ["entity", "What is the notice period for resignation?", "What is the notice period for termination?"],
  ["entity", "How many days of annual leave?", "How many days of sick leave?"],
  ["entity", "What is the mileage rate for the first 10,000 miles?", "What is the mileage rate after 10,000 miles?"],
  ["polarity", "Which documents mention fire safety?", "Which documents do not mention fire safety?"],
  ["polarity", "Is remote work allowed?", "Is remote work prohibited?"],
  ["scope", "What is the hotel cap in London?", "What is the hotel cap outside London?"],
  ["scope", "Who approves purchases up to 5,000 GBP?", "Who approves purchases above 5,000 GBP?"],
];

const UNRELATED: readonly (readonly [string, string])[] = [
  ["What is the annual leave allowance?", "Who approves a 2,000 GBP expense?"],
  ["Which document covers fire safety?", "What is the mileage rate?"],
  ["What is Abhinav's current role?", "What is the notice period?"],
];

function dot(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number);
  return sum;
}

function stats(values: readonly number[]): string {
  const sorted = [...values].sort((x, y) => x - y);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return `n=${values.length}  min ${sorted[0]?.toFixed(4)}  p50 ${at(0.5).toFixed(4)}  mean ${mean.toFixed(4)}  max ${sorted[sorted.length - 1]?.toFixed(4)}`;
}

async function main(): Promise<void> {
  const texts = [
    ...PARAPHRASES.flat(),
    ...NEAR_MISSES.flatMap(([, a, b]) => [a, b]),
    ...UNRELATED.flatMap(([a, b]) => [a, b]),
  ];
  const unique = [...new Set(texts)];
  console.log(`${embeddings.name}:${embeddings.model}, dim ${embeddings.dim}, ${unique.length} questions\n`);

  const vectors = new Map<string, number[]>();
  const BATCH = 32;
  for (let i = 0; i < unique.length; i += BATCH) {
    const slice = unique.slice(i, i + BATCH);
    const out = await embeddings.embed(slice, "query");
    slice.forEach((text, j) => vectors.set(text, out[j] as number[]));
  }
  const vec = (t: string): number[] => vectors.get(t) as number[];

  const para: number[] = [];
  console.log("PARAPHRASE — must reuse");
  for (const group of PARAPHRASES) {
    const base = group[0] as string;
    for (const other of group.slice(1)) {
      const s = dot(vec(base), vec(other));
      para.push(s);
      console.log(`  ${s.toFixed(4)}  ${other}`);
    }
    console.log(`            ↑ vs "${base}"`);
  }
  console.log(`  ${stats(para)}\n`);

  const near: number[] = [];
  console.log("NEAR-MISS — must NOT reuse");
  for (const [kind, a, b] of NEAR_MISSES) {
    const s = dot(vec(a), vec(b));
    near.push(s);
    console.log(`  ${s.toFixed(4)}  [${kind}] ${a}  ⟷  ${b}`);
  }
  console.log(`  ${stats(near)}\n`);

  const far: number[] = [];
  console.log("UNRELATED");
  for (const [a, b] of UNRELATED) {
    const s = dot(vec(a), vec(b));
    far.push(s);
    console.log(`  ${s.toFixed(4)}  ${a}  ⟷  ${b}`);
  }
  console.log(`  ${stats(far)}\n`);

  const worstParaphrase = Math.min(...para);
  const bestNearMiss = Math.max(...near);
  console.log("── verdict ──────────────────────────────────────────────");
  console.log(`  worst paraphrase  ${worstParaphrase.toFixed(4)}`);
  console.log(`  best near-miss    ${bestNearMiss.toFixed(4)}`);
  if (worstParaphrase > bestNearMiss) {
    console.log(`  SEPARABLE by ${(worstParaphrase - bestNearMiss).toFixed(4)}; a threshold between them exists.`);
  } else {
    console.log(`  OVERLAP of ${(bestNearMiss - worstParaphrase).toFixed(4)}: no threshold separates them.`);
    console.log(`  Any cutoff either misses real paraphrases or serves a near-miss the wrong answer.`);
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
