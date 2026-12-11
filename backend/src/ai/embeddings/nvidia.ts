import { postJson } from "./http.js";
import type { EmbeddingProvider } from "./types.js";
import { normalize } from "./types.js";

interface NvidiaResponse {
  data: Array<{ index: number; embedding: number[] }>;
}

/**
 * NVIDIA NIM embeddings (OpenAI-compatible, with two additions that matter
 * here).
 *
 * `input_type` is the important one: these models are trained asymmetrically,
 * so a question must be embedded as a query and a passage as a passage. Using
 * one type for both measurably costs recall, and the wire format spells the
 * document side "passage" rather than "document", which is the only reason
 * this mapping exists.
 *
 * `dimensions` is the second. The model emits 2048 dimensions natively, which
 * is past pgvector's 2000-dimension ceiling for an HNSW index — storable, but
 * only with a sequential scan behind every search. The model is trained so
 * that a shorter prefix of the vector is still a usable embedding, so asking
 * for a smaller width keeps the index and most of the quality. `EMBEDDING_DIM`
 * is therefore sent, not merely asserted against the response.
 *
 * `truncate: "END"` makes an over-long input lose its tail instead of failing
 * the whole batch, which matters because one oversized chunk would otherwise
 * fail a whole document's ingestion.
 */
export function createNvidiaEmbeddings(
  apiKey: string,
  baseUrl: string,
  model: string,
  dim: number,
): EmbeddingProvider {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/embeddings`;

  return {
    name: "nvidia",
    model,
    dim,
    async embed(texts, inputType) {
      if (texts.length === 0) return [];

      const response = await postJson<NvidiaResponse>(
        endpoint,
        { authorization: `Bearer ${apiKey}` },
        {
          model,
          input: texts,
          input_type: inputType === "document" ? "passage" : "query",
          encoding_format: "float",
          truncate: "END",
          dimensions: dim,
        },
        "NVIDIA",
      );

      // Order by the index the provider reports, never by arrival: a batch
      // that came back reordered would attach every vector to the wrong text.
      const ordered = new Array<number[]>(texts.length);
      for (const item of response.data) ordered[item.index] = normalize(item.embedding);
      for (let i = 0; i < ordered.length; i++) {
        const vector = ordered[i];
        if (!vector) throw new Error(`NVIDIA returned no embedding for input ${i}`);
        if (vector.length !== dim) {
          throw new Error(
            `NVIDIA model ${model} returned ${vector.length} dimensions but EMBEDDING_DIM is ${dim}`,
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
