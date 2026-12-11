import { env } from "../env.js";

/**
 * pgvector's text input format. Sent as a parameter cast with `::vector`, so
 * the value is still bound rather than interpolated.
 */
export function toVectorLiteral(values: readonly number[]): string {
  if (values.length !== env.EMBEDDING_DIM) {
    throw new Error(
      `embedding dimension mismatch: got ${values.length}, expected ${env.EMBEDDING_DIM}. ` +
        "EMBEDDING_DIM must match the provider's output size; changing it requires a re-index.",
    );
  }
  let out = "[";
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number;
    if (!Number.isFinite(v)) throw new Error(`embedding contains a non-finite value at index ${i}`);
    if (i > 0) out += ",";
    // Six decimals is well below float4 precision and keeps the payload small.
    out += v.toFixed(6);
  }
  return `${out}]`;
}

/**
 * Parse pgvector's text output back into numbers.
 *
 * Needed to reuse an embedding already stored for an identical passage rather
 * than paying a provider to compute it again. The dimension is checked on the
 * way in for the same reason it is checked on the way out: a vector of the
 * wrong width would not fail loudly, it would quietly produce meaningless
 * similarity scores.
 */
export function fromVectorLiteral(literal: string): number[] {
  const trimmed = literal.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error(`malformed vector literal: ${JSON.stringify(trimmed.slice(0, 32))}`);
  }
  const body = trimmed.slice(1, -1);
  if (body.length === 0) throw new Error("vector literal is empty");

  const parts = body.split(",");
  if (parts.length !== env.EMBEDDING_DIM) {
    throw new Error(
      `embedding dimension mismatch reading from the database: got ${parts.length}, ` +
        `expected ${env.EMBEDDING_DIM}. Changing EMBEDDING_DIM requires a re-index.`,
    );
  }

  const out = new Array<number>(parts.length);
  for (let i = 0; i < parts.length; i++) {
    const value = Number.parseFloat(parts[i] as string);
    if (!Number.isFinite(value)) {
      throw new Error(`vector literal has a non-finite value at index ${i}`);
    }
    out[i] = value;
  }
  return out;
}
