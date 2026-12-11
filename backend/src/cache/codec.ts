/**
 * How a vector travels to Redis and back.
 *
 * Float32, base64-encoded. Three decisions worth recording:
 *
 * **float32, not JSON.** A 768-dimension vector is 3 KB as float32 and about
 * 14 KB as a JSON array of decimals. The cache sits on the critical path of
 * every question, so the payload is the latency.
 *
 * **float32, not float64.** The embedding providers emit float32 and pgvector
 * stores float4, so the second half of a double is noise that never existed.
 *
 * **base64, not raw bytes.** Keeping every value a string means one plain
 * string client rather than a second buffer-typed one, and on a loopback
 * socket the 33% size penalty costs less than the branch would.
 *
 * Both directions validate, because a vector of the wrong width does not fail
 * loudly — it silently produces meaningless similarity scores, which is the
 * one failure mode this product cannot tolerate.
 */

export function encodeVector(values: readonly number[]): string {
  const floats = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i] as number;
    if (!Number.isFinite(value)) {
      throw new Error(`vector has a non-finite value at index ${i}`);
    }
    floats[i] = value;
  }
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString("base64");
}

/**
 * Returns null rather than throwing on anything malformed.
 *
 * A corrupt or stale-width cache entry must read as a miss: the caller then
 * computes the real value, and one bad entry cannot fail a question. Throwing
 * here would turn a cache problem into a user-visible error, which defeats
 * the point of an optional cache.
 */
export function decodeVector(encoded: string, expectedDim: number): number[] | null {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(encoded, "base64");
  } catch {
    return null;
  }
  if (bytes.byteLength !== expectedDim * Float32Array.BYTES_PER_ELEMENT) return null;

  // Copied into an aligned buffer: Buffer.from(base64) carries no alignment
  // guarantee, and a Float32Array view onto an odd offset throws.
  const aligned = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(aligned).set(bytes);
  const floats = new Float32Array(aligned);

  const out = new Array<number>(floats.length);
  for (let i = 0; i < floats.length; i++) {
    const value = floats[i] as number;
    if (!Number.isFinite(value)) return null;
    out[i] = value;
  }
  return out;
}
