import { postJson } from "./http.js";
import type { EmbeddingProvider } from "./types.js";
import { normalize } from "./types.js";

interface VoyageResponse {
  data: Array<{ index: number; embedding: number[] }>;
}

/**
 * Voyage AI — Anthropic's recommended embedding partner, so the whole stack
 * stays on one vendor relationship. `input_type` matters here: asymmetric
 * document/query embeddings measurably improve retrieval.
 */
export function createVoyageEmbeddings(
  apiKey: string,
  model: string,
  dim: number,
): EmbeddingProvider {
  return {
    name: "voyage",
    model,
    dim,
    async embed(texts, inputType) {
      if (texts.length === 0) return [];
      const response = await postJson<VoyageResponse>(
        "https://api.voyageai.com/v1/embeddings",
        { authorization: `Bearer ${apiKey}` },
        { model, input: texts, input_type: inputType, truncation: true },
        "Voyage",
      );

      const ordered = new Array<number[]>(texts.length);
      for (const item of response.data) ordered[item.index] = normalize(item.embedding);
      for (let i = 0; i < ordered.length; i++) {
        const vector = ordered[i];
        if (!vector) throw new Error(`Voyage returned no embedding for input ${i}`);
        if (vector.length !== dim) {
          throw new Error(
            `Voyage model ${model} returned ${vector.length} dimensions but EMBEDDING_DIM is ${dim}`,
          );
        }
      }
      return ordered;
    },
    async check() {
      await this.embed(["health check"], "query");
    },
  };
}
