/** What the embedding text will be used for. Some providers tune on this. */
export type EmbeddingInputType = "document" | "query";

export interface EmbeddingProvider {
  readonly name: "voyage" | "openai" | "nvidia" | "local";
  readonly model: string;
  readonly dim: number;
  /** Returns one unit-normalised vector per input, in the same order. */
  embed(texts: readonly string[], inputType: EmbeddingInputType): Promise<number[][]>;
  /** Cheap liveness probe for /api/health. */
  check(): Promise<void>;
}

/**
 * All providers return unit vectors, so pgvector's cosine distance and a dot
 * product agree and scores are comparable across providers.
 */
export function normalize(vector: number[]): number[] {
  let sumSquares = 0;
  for (const v of vector) sumSquares += v * v;
  if (sumSquares === 0) return vector;
  const inverse = 1 / Math.sqrt(sumSquares);
  for (let i = 0; i < vector.length; i++) vector[i] = (vector[i] as number) * inverse;
  return vector;
}
