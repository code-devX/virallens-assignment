/**
 * SimHash fingerprints, Hamming similarity, and a banded LSH index for finding
 * near-duplicates in sub-quadratic time.
 *
 * Two problems in this product are the same problem.
 *
 *   1. **Boilerplate wastes the index.** Contracts and handbooks repeat
 *      themselves: the same confidentiality clause in nine places, a footer on
 *      every page, a definitions block restated per section. Embedding and
 *      storing each copy costs money and buys nothing — and at query time the
 *      copies compete with each other for the top ranks.
 *   2. **Near-identical evidence is bad evidence.** Three passages that say the
 *      same thing in slightly different words look like three independent
 *      confirmations and are one. The evidence panel should show the best
 *      passage and then something *different*.
 *
 * Both need "is this text nearly the same as that text?", cheaply, without
 * comparing every pair.
 *
 * **SimHash** answers it with a single 64-bit integer per document. Shingles of
 * the text are hashed; each bit position accumulates +1 from shingles whose
 * hash has that bit set and −1 from those that do not; the sign of each
 * accumulator becomes the fingerprint bit. The useful property is that the
 * fingerprint is *locality-sensitive*: a small edit flips few shingles, which
 * moves few accumulators across zero, which flips few bits. So **Hamming
 * distance between fingerprints estimates textual difference**, and comparing
 * two documents is one XOR and one popcount.
 *
 * Why SimHash and not MinHash: MinHash estimates Jaccard similarity more
 * faithfully but needs a signature of many hashes (typically 100+) per
 * document to do it. SimHash gives one 64-bit word, which fits in a column, in
 * a register, and in a cache line. For "is this the same paragraph again" the
 * extra fidelity is not worth two orders of magnitude more space.
 *
 * **Banded LSH** then avoids the O(n²) pairwise scan. The 64-bit fingerprint is
 * cut into B bands of 64/B bits each. Two fingerprints within d bits of each
 * other must agree exactly on at least one band whenever d < B, by the
 * pigeonhole principle: d flipped bits cannot touch more than d bands, so with
 * more bands than flips at least one band is untouched. Indexing each band in a
 * hash map therefore turns the search into "look up B keys", and only the
 * handful of candidates sharing a band get a popcount.
 *
 *   pairwise      O(n²) comparisons
 *   banded LSH    O(n · B) hash lookups, plus one popcount per real candidate
 *
 * With 4 bands this finds every pair within 3 bits — comfortably inside the
 * near-duplicate range — and misses nothing in that range. Pairs further apart
 * may be missed, which is the intended behaviour: they are not duplicates.
 */

/** Bits in a fingerprint. Two 32-bit halves, because JS bitwise ops are 32-bit. */
export const FINGERPRINT_BITS = 64;

/**
 * A 64-bit fingerprint held as two 32-bit halves.
 *
 * Not a `bigint`: these are compared in tight loops, and bigint arithmetic
 * allocates. Two numbers and a pair of 32-bit XORs stay in registers.
 */
export interface Fingerprint {
  hi: number;
  lo: number;
}

/** Shingle width in characters. */
const SHINGLE_SIZE = 5;

/**
 * A 64-bit hash of a short string, as two independent 32-bit FNV-1a passes.
 *
 * Deliberately *not* a hand-rolled 64-bit FNV: emulating a 64-bit multiply in
 * 32-bit halves means tracking carries by hand, and a carry bug there would not
 * announce itself — it would quietly degrade bit distribution, which would
 * quietly degrade duplicate detection, with every test still green. Two
 * independent 32-bit hashes give the same 64 bits with arithmetic the language
 * performs exactly.
 *
 * Independence comes from distinct offset bases plus a per-pass salt folded in
 * at the start, so the two halves are not correlated functions of the input.
 * Each pass finishes with an xorshift-multiply avalanche, which spreads the
 * influence of the final characters across all 32 bits — without it, FNV-1a's
 * last round leaves the low bits dominated by the last byte, and the low bits
 * are exactly what the LSH bands read.
 *
 * `Math.imul` is the 32-bit integer multiply; plain `*` would go through
 * doubles and lose the high bits.
 */
function hash32(text: string, basis: number, salt: number): number {
  const FNV_PRIME = 0x0100_0193;
  let hash = (basis ^ salt) | 0;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ (text.charCodeAt(i) & 0xffff), FNV_PRIME);
  }
  // Avalanche (the murmur3 finaliser).
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85eb_ca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2_ae35);
  hash ^= hash >>> 16;
  return hash | 0;
}

function hash64(text: string): Fingerprint {
  return {
    hi: hash32(text, 0x811c_9dc5 | 0, 0x9e37_79b9 | 0),
    lo: hash32(text, 0xcbf2_9ce4 | 0, 0x85eb_ca6b | 0),
  };
}

/**
 * Normalise text before shingling.
 *
 * Case, punctuation and whitespace runs are collapsed so that "Section 4.1 —
 * Confidentiality" and "section 4.1 confidentiality" fingerprint identically.
 * Markdown table pipes are stripped for the same reason: the same row rendered
 * with different padding is the same row.
 */
export function normaliseForFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/[|`*_#>[\]()]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Fingerprint a passage.
 *
 * Short inputs are hashed whole rather than shingled — below the shingle width
 * there is nothing to slide, and hashing the single token keeps identical short
 * strings identical.
 */
export function simhash(text: string): Fingerprint {
  const normalised = normaliseForFingerprint(text);
  if (normalised.length === 0) return { hi: 0, lo: 0 };

  // One signed accumulator per bit position. Int32Array: fixed size, no
  // allocation per shingle, and the sign test at the end is a single compare.
  const weights = new Int32Array(FINGERPRINT_BITS);

  const shingleCount = Math.max(1, normalised.length - SHINGLE_SIZE + 1);
  for (let start = 0; start < shingleCount; start++) {
    const shingle = normalised.slice(start, start + SHINGLE_SIZE);
    const { hi, lo } = hash64(shingle);

    // Bits 0..31 come from `lo`, bits 32..63 from `hi`. `(b << 1) - 1` maps a
    // bit to +1/-1 without a branch, which matters in a loop that runs 64 times
    // per shingle. The `as number` reads are safe by construction — `bit` is
    // bounded by the loop and `weights` is sized to FINGERPRINT_BITS — and are
    // only needed because noUncheckedIndexedAccess types typed-array reads as
    // possibly undefined.
    for (let bit = 0; bit < 32; bit++) {
      weights[bit] = (weights[bit] as number) + ((((lo >>> bit) & 1) << 1) - 1);
      weights[bit + 32] = (weights[bit + 32] as number) + ((((hi >>> bit) & 1) << 1) - 1);
    }
  }

  let lo = 0;
  let hi = 0;
  for (let bit = 0; bit < 32; bit++) {
    // A tie (accumulator exactly 0) resolves to 1, deterministically. Any
    // consistent rule works; an inconsistent one would make the function
    // non-deterministic, which would silently break the LSH index.
    if ((weights[bit] as number) >= 0) lo |= 1 << bit;
    if ((weights[bit + 32] as number) >= 0) hi |= 1 << bit;
  }
  return { hi: hi | 0, lo: lo | 0 };
}

/**
 * Population count of a 32-bit word — the SWAR/Hamming-weight trick.
 *
 * Four shift-and-mask rounds sum bits pairwise, then in nibbles, then in bytes,
 * and the final multiply-and-shift adds the four byte totals in one step. No
 * loop, no table, no branches: constant time whatever the input.
 */
function popcount32(value: number): number {
  let v = value | 0;
  v = v - ((v >>> 1) & 0x5555_5555);
  v = (v & 0x3333_3333) + ((v >>> 2) & 0x3333_3333);
  v = (v + (v >>> 4)) & 0x0f0f_0f0f;
  return (Math.imul(v, 0x0101_0101) >>> 24) & 0x3f;
}

/** Number of differing bits. 0 means identical, 64 means opposite. */
export function hammingDistance(a: Fingerprint, b: Fingerprint): number {
  return popcount32(a.hi ^ b.hi) + popcount32(a.lo ^ b.lo);
}

/** Similarity in [0,1]: 1 for identical fingerprints, 0 for opposite ones. */
export function fingerprintSimilarity(a: Fingerprint, b: Fingerprint): number {
  return 1 - hammingDistance(a, b) / FINGERPRINT_BITS;
}

/** Hex form, for storing a fingerprint in a column or a log line. */
export function fingerprintToHex(fp: Fingerprint): string {
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(fp.hi) + hex(fp.lo);
}

export function fingerprintFromHex(hex: string): Fingerprint {
  if (!/^[0-9a-f]{16}$/i.test(hex)) {
    throw new TypeError(`expected 16 hex characters, got ${JSON.stringify(hex)}`);
  }
  return {
    hi: Number.parseInt(hex.slice(0, 8), 16) | 0,
    lo: Number.parseInt(hex.slice(8), 16) | 0,
  };
}

/** Bands the fingerprint is cut into. Finds every pair within `BANDS - 1` bits. */
const BANDS = 4;
const BAND_BITS = FINGERPRINT_BITS / BANDS; // 16

/**
 * The band keys of a fingerprint: four 16-bit slices, each tagged with its
 * position so band 0 of one fingerprint cannot collide with band 1 of another.
 */
function bandKeys(fp: Fingerprint): number[] {
  const keys = new Array<number>(BANDS);
  for (let band = 0; band < BANDS; band++) {
    const bitOffset = band * BAND_BITS;
    // Bands 0 and 1 live in `lo`, bands 2 and 3 in `hi`.
    const word = bitOffset < 32 ? fp.lo : fp.hi;
    const shift = bitOffset % 32;
    const slice = (word >>> shift) & 0xffff;
    // Tag with the band index: (band << 16) | slice is unique per (band, slice).
    keys[band] = (band << 16) | slice;
  }
  return keys;
}

/**
 * An LSH index over SimHash fingerprints.
 *
 * Insert fingerprints, then ask whether a new one is a near-duplicate of
 * anything already inserted. Guarantees:
 *
 *   - **No false negatives within `BANDS - 1` bits.** A genuine near-duplicate
 *     is always found, by the pigeonhole argument in this file's header.
 *   - **No false positives at all.** Band collisions are only *candidates*;
 *     every one is verified with an exact Hamming distance before it is
 *     reported.
 */
export class NearDuplicateIndex<T> {
  /** band key → entries whose fingerprint has that band. */
  private readonly bands = new Map<number, Array<{ fp: Fingerprint; value: T }>>();
  private count = 0;

  /**
   * @param maxDistance Bits that may differ for two texts to count as
   *                    duplicates. Must stay below `BANDS` for the
   *                    no-false-negatives guarantee to hold.
   */
  constructor(private readonly maxDistance: number = 3) {
    if (!Number.isInteger(maxDistance) || maxDistance < 0) {
      throw new RangeError(`maxDistance must be a non-negative integer, got ${maxDistance}`);
    }
    if (maxDistance >= BANDS) {
      throw new RangeError(
        `maxDistance ${maxDistance} needs more than ${BANDS} bands to be exhaustive; ` +
          `raise BANDS or lower maxDistance`,
      );
    }
  }

  get size(): number {
    return this.count;
  }

  /**
   * The nearest indexed entry within `maxDistance`, or null.
   *
   * Returns the closest match rather than the first found, so a caller
   * reporting "duplicate of X" names the most defensible X.
   */
  findDuplicate(fp: Fingerprint): { value: T; distance: number } | null {
    let best: { value: T; distance: number } | null = null;
    // Candidates can repeat across bands; checking one twice is a popcount, so
    // deduplicating them would cost more than it saves.
    for (const key of bandKeys(fp)) {
      const bucket = this.bands.get(key);
      if (!bucket) continue;
      for (const entry of bucket) {
        const distance = hammingDistance(fp, entry.fp);
        if (distance <= this.maxDistance && (best === null || distance < best.distance)) {
          best = { value: entry.value, distance };
          if (distance === 0) return best; // cannot be beaten
        }
      }
    }
    return best;
  }

  add(fp: Fingerprint, value: T): void {
    const entry = { fp, value };
    for (const key of bandKeys(fp)) {
      const bucket = this.bands.get(key);
      if (bucket) bucket.push(entry);
      else this.bands.set(key, [entry]);
    }
    this.count += 1;
  }

  /**
   * Add only if no near-duplicate is present.
   *
   * @returns the existing near-duplicate when one was found and nothing was
   *          added, or null when the fingerprint was new and is now indexed.
   */
  addIfNew(fp: Fingerprint, value: T): { value: T; distance: number } | null {
    const duplicate = this.findDuplicate(fp);
    if (duplicate) return duplicate;
    this.add(fp, value);
    return null;
  }
}
