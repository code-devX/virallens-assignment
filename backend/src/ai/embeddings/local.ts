import { createHash } from "node:crypto";
import type { EmbeddingProvider } from "./types.js";
import { normalize } from "./types.js";

/**
 * Deterministic hashed-feature embeddings. No API key, no network.
 *
 * This exists so the app boots, the test suite runs and a reviewer can click
 * through the product without signing up for an embedding provider. It is
 * genuinely worse than a trained model — it captures lexical overlap and
 * nothing semantic, so "annual leave" will not match "holiday allowance".
 * The hybrid retriever's keyword half carries most of the weight in this mode.
 *
 * Features: lowercased word unigrams and bigrams, hashed into `dim` buckets
 * with a sign bit, sublinear term frequency.
 */
export function createLocalEmbeddings(dim: number, model: string): EmbeddingProvider {
  const bucketOf = (token: string): { index: number; sign: number } => {
    const digest = createHash("sha1").update(token).digest();
    const raw = digest.readUInt32BE(0);
    return { index: raw % dim, sign: (digest[4] as number) & 1 ? 1 : -1 };
  };

  const embedOne = (text: string): number[] => {
    const vector = new Array<number>(dim).fill(0);
    const words = text
      .toLowerCase()
      .normalize("NFKD")
      .match(/[\p{L}\p{N}]+/gu);
    if (!words) return vector;

    const counts = new Map<string, number>();
    const bump = (term: string) => counts.set(term, (counts.get(term) ?? 0) + 1);
    for (let i = 0; i < words.length; i++) {
      bump(words[i] as string);
      if (i + 1 < words.length) bump(`${words[i]}_${words[i + 1]}`);
    }

    for (const [term, count] of counts) {
      const { index, sign } = bucketOf(term);
      // Sublinear tf: keeps a word repeated 50 times from dominating.
      vector[index] = (vector[index] as number) + sign * (1 + Math.log(count));
    }
    return normalize(vector);
  };

  return {
    name: "local",
    model,
    dim,
    async embed(texts) {
      return texts.map(embedOne);
    },
    async check() {
      /* always available */
    },
  };
}
