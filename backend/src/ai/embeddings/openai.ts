import { postJson } from "./http.js";
import type { EmbeddingProvider } from "./types.js";
import { normalize } from "./types.js";

interface OpenAiResponse {
  data: Array<{ index: number; embedding: number[] }>;
}

/**
 * Any OpenAI-compatible `/embeddings` endpoint (OpenAI, Azure gateways,
 * LiteLLM, a local server). `dimensions` is sent so the Matryoshka models can
 * be pinned to EMBEDDING_DIM; endpoints that ignore it are validated below.
 */
export function createOpenAiEmbeddings(
  apiKey: string,
  baseUrl: string,
  model: string,
  dim: number,
): EmbeddingProvider {
  return {
    name: "openai",
    model,
    dim,
    async embed(texts) {
      if (texts.length === 0) return [];
      const response = await postJson<OpenAiResponse>(
        `${baseUrl.replace(/\/+$/, "")}/embeddings`,
        { authorization: `Bearer ${apiKey}` },
        { model, input: texts, dimensions: dim, encoding_format: "float" },
        "OpenAI-compatible",
      );

      const ordered = new Array<number[]>(texts.length);
      for (const item of response.data) ordered[item.index] = normalize(item.embedding);
      for (let i = 0; i < ordered.length; i++) {
        const vector = ordered[i];
        if (!vector) throw new Error(`Embedding provider returned no vector for input ${i}`);
        if (vector.length !== dim) {
          throw new Error(
            `Model ${model} returned ${vector.length} dimensions but EMBEDDING_DIM is ${dim}`,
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
