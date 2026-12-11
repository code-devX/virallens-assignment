import { describe, expect, it } from "vitest";
import { DisjointSet } from "../../src/lib/disjoint-set.js";
import { BinaryHeap, selectTopK } from "../../src/lib/heap.js";
import { LruCache } from "../../src/lib/lru-cache.js";
import { TokenBucketLimiter } from "../../src/lib/token-bucket.js";
import {
  FINGERPRINT_BITS,
  NearDuplicateIndex,
  fingerprintFromHex,
  fingerprintSimilarity,
  fingerprintToHex,
  hammingDistance,
  simhash,
} from "../../src/lib/simhash.js";
import { splitSentences } from "../../src/lib/sentence-scanner.js";

/**
 * These test the data structures as data structures — against their stated
 * complexity guarantees and their stated edge cases, not against the one path
 * the application happens to take through them. A structure that is only
 * correct for its current caller is a trap for the next one.
 */

describe("DisjointSet", () => {
  it("starts with every element in its own set", () => {
    const dsu = new DisjointSet(5);
    expect(dsu.groups).toBe(5);
    for (let i = 0; i < 5; i++) expect(dsu.sizeOf(i)).toBe(1);
    expect(dsu.connected(0, 1)).toBe(false);
  });

  it("unions transitively", () => {
    // The property the PDF column grouping depends on: A~B and B~C implies
    // A~C, even though A and C were never compared.
    const dsu = new DisjointSet(4);
    dsu.union(0, 1);
    dsu.union(1, 2);
    expect(dsu.connected(0, 2)).toBe(true);
    expect(dsu.connected(0, 3)).toBe(false);
    expect(dsu.sizeOf(0)).toBe(3);
    expect(dsu.groups).toBe(2);
  });

  it("reports whether a union did anything", () => {
    const dsu = new DisjointSet(3);
    expect(dsu.union(0, 1)).toBe(true);
    expect(dsu.union(1, 0)).toBe(false);
    expect(dsu.groups).toBe(2);
  });

  it("produces the same grouping whatever order the unions arrive in", () => {
    // Determinism is a requirement, not a nicety: column order is derived from
    // these groups, and a PDF reprocessed must chunk identically.
    const pairs: Array<[number, number]> = [
      [0, 1],
      [2, 3],
      [1, 2],
      [5, 6],
    ];
    const forward = new DisjointSet(8);
    for (const [a, b] of pairs) forward.union(a, b);

    const reversed = new DisjointSet(8);
    for (const [a, b] of [...pairs].reverse()) reversed.union(a, b);

    expect(forward.groupsAsArrays()).toEqual([[0, 1, 2, 3], [4], [5, 6], [7]]);
    expect(reversed.groupsAsArrays()).toEqual(forward.groupsAsArrays());
  });

  it("stays shallow under a worst-case merge order", () => {
    // Without union-by-size this chain degenerates into a linked list and find
    // becomes O(n). The observable proxy for depth is that it completes at all
    // at this size without recursion, and that every element agrees on a root.
    const n = 200_000;
    const dsu = new DisjointSet(n);
    for (let i = 1; i < n; i++) dsu.union(i - 1, i);
    expect(dsu.groups).toBe(1);
    const root = dsu.find(0);
    expect(dsu.find(n - 1)).toBe(root);
    expect(dsu.sizeOf(0)).toBe(n);
  });

  it("rejects out-of-range and invalid indices", () => {
    const dsu = new DisjointSet(2);
    expect(() => dsu.find(2)).toThrow(RangeError);
    expect(() => dsu.find(-1)).toThrow(RangeError);
    expect(() => dsu.find(0.5)).toThrow(RangeError);
    expect(() => new DisjointSet(-1)).toThrow(RangeError);
  });

  it("handles an empty set", () => {
    const dsu = new DisjointSet(0);
    expect(dsu.groups).toBe(0);
    expect(dsu.groupsAsArrays()).toEqual([]);
  });
});

describe("BinaryHeap", () => {
  const ascending = (a: number, b: number) => a - b;

  it("pops in comparator order", () => {
    const heap = new BinaryHeap<number>(ascending);
    for (const n of [5, 3, 8, 1, 9, 2]) heap.push(n);
    expect(heap.drainSorted()).toEqual([1, 2, 3, 5, 8, 9]);
  });

  it("peeks without removing", () => {
    const heap = new BinaryHeap<number>(ascending);
    heap.push(4);
    heap.push(2);
    expect(heap.peek()).toBe(2);
    expect(heap.size).toBe(2);
  });

  it("is empty-safe", () => {
    const heap = new BinaryHeap<number>(ascending);
    expect(heap.pop()).toBeUndefined();
    expect(heap.peek()).toBeUndefined();
    expect(heap.isEmpty).toBe(true);
  });

  it("replaceRoot swaps the root in one sift", () => {
    const heap = new BinaryHeap<number>(ascending);
    for (const n of [1, 4, 7]) heap.push(n);
    expect(heap.replaceRoot(10)).toBe(1);
    expect(heap.drainSorted()).toEqual([4, 7, 10]);
  });

  it("replaceRoot on an empty heap inserts instead", () => {
    const heap = new BinaryHeap<number>(ascending);
    expect(heap.replaceRoot(3)).toBeUndefined();
    expect(heap.size).toBe(1);
    expect(heap.peek()).toBe(3);
  });

  it("builds from an array in one pass and keeps the invariant", () => {
    const values = [9, 4, 7, 1, 8, 2, 6];
    const heap = BinaryHeap.from(values, ascending);
    expect(heap.size).toBe(values.length);
    expect(heap.drainSorted()).toEqual([1, 2, 4, 6, 7, 8, 9]);
  });

  it("agrees with Array.sort on random input", () => {
    // The real invariant: for any input, draining equals sorting. Fixed cases
    // can pass while a sift bug survives in an untested branch.
    let seed = 0x2f6e_2b1;
    const random = () => {
      // xorshift32 — deterministic, so a failure is reproducible.
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x1_0000_0000;
    };
    for (let trial = 0; trial < 60; trial++) {
      const size = 1 + Math.floor(random() * 50);
      const values = Array.from({ length: size }, () => Math.floor(random() * 100));
      const heap = new BinaryHeap<number>(ascending);
      for (const v of values) heap.push(v);
      expect(heap.drainSorted()).toEqual([...values].sort(ascending));
    }
  });

  it("works with a max-heap comparator", () => {
    const heap = new BinaryHeap<number>((a, b) => b - a);
    for (const n of [3, 9, 1]) heap.push(n);
    expect(heap.peek()).toBe(9);
  });
});

describe("selectTopK", () => {
  const byScoreDesc = (a: { id: string; score: number }, b: { id: string; score: number }) =>
    b.score - a.score || a.id.localeCompare(b.id);

  const candidates = [
    { id: "c", score: 0.3 },
    { id: "a", score: 0.9 },
    { id: "e", score: 0.1 },
    { id: "b", score: 0.7 },
    { id: "d", score: 0.2 },
  ];

  it("returns the k best, best first", () => {
    expect(selectTopK(candidates, 3, byScoreDesc).map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("matches sort-then-slice for every k", () => {
    // The equivalence that justifies using it at all.
    const sorted = [...candidates].sort(byScoreDesc);
    for (let k = 0; k <= candidates.length + 2; k++) {
      expect(selectTopK(candidates, k, byScoreDesc)).toEqual(sorted.slice(0, k));
    }
  });

  it("returns everything when k exceeds the input size", () => {
    expect(selectTopK(candidates, 99, byScoreDesc)).toHaveLength(candidates.length);
  });

  it("returns nothing for k = 0 and rejects a negative k", () => {
    expect(selectTopK(candidates, 0, byScoreDesc)).toEqual([]);
    expect(() => selectTopK(candidates, -1, byScoreDesc)).toThrow(RangeError);
  });

  it("handles an empty input", () => {
    expect(selectTopK([], 5, byScoreDesc)).toEqual([]);
  });

  it("breaks ties by the comparator's own tiebreak", () => {
    const tied = [
      { id: "z", score: 0.5 },
      { id: "a", score: 0.5 },
      { id: "m", score: 0.5 },
    ];
    expect(selectTopK(tied, 2, byScoreDesc).map((c) => c.id)).toEqual(["a", "m"]);
  });

  it("consumes a lazy iterable without materialising it", () => {
    function* generate(): Generator<{ id: string; score: number }> {
      for (let i = 0; i < 1000; i++) yield { id: `id-${i}`, score: i };
    }
    const top = selectTopK(generate(), 3, byScoreDesc);
    expect(top.map((c) => c.score)).toEqual([999, 998, 997]);
  });
});

describe("LruCache", () => {
  it("stores and retrieves", () => {
    const cache = new LruCache<string, number>(3);
    cache.set("a", 1);
    expect(cache.get("a")).toBe(1);
    expect(cache.get("missing")).toBeUndefined();
  });

  it("evicts the least recently used entry", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    expect(cache.has("a")).toBe(false);
    expect(cache.keysByRecency()).toEqual(["c", "b"]);
  });

  it("counts a read as a use, so a hot key survives", () => {
    // The whole point of LRU over FIFO: "a" was inserted first but read last.
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
  });

  it("overwrites without growing, and promotes on overwrite", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 11);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBe(11);
    cache.set("c", 3);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("a")).toBe(true);
  });

  it("does not corrupt the list when the most recent key is re-read", () => {
    // The classic LRU bug: moveToFront on the existing head unlinks the node
    // and relinks it against stale pointers, detaching the list.
    const cache = new LruCache<string, number>(3);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("b")).toBe(2);
    expect(cache.get("b")).toBe(2);
    expect(cache.keysByRecency()).toEqual(["b", "a"]);
    cache.set("c", 3);
    expect(cache.keysByRecency()).toEqual(["c", "b", "a"]);
  });

  it("deletes", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    expect(cache.size).toBe(0);
    cache.set("b", 2);
    expect(cache.keysByRecency()).toEqual(["b"]);
  });

  it("clears", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.keysByRecency()).toEqual([]);
    cache.set("c", 3);
    expect(cache.get("c")).toBe(3);
  });

  it("tracks hits, misses and evictions", () => {
    const cache = new LruCache<string, number>(1);
    cache.set("a", 1);
    cache.get("a");
    cache.get("b");
    cache.set("c", 3);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, evictions: 1, size: 1 });
  });

  it("works at capacity 1 and rejects a non-positive capacity", () => {
    const cache = new LruCache<string, number>(1);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.has("a")).toBe(false);
    expect(cache.get("b")).toBe(2);
    expect(() => new LruCache<string, number>(0)).toThrow(RangeError);
    expect(() => new LruCache<string, number>(1.5)).toThrow(RangeError);
  });

  it("stays consistent under a long mixed workload", () => {
    // Against a reference implementation, because pointer bugs in a linked
    // list surface as divergence after hundreds of operations, not the first.
    const capacity = 8;
    const cache = new LruCache<number, number>(capacity);
    const reference: number[] = []; // most-recent first
    let seed = 12_345;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fff_ffff;
      return seed % n;
    };

    for (let step = 0; step < 4000; step++) {
      const key = random(20);
      const read = random(2) === 0;
      if (read) {
        const present = reference.includes(key);
        expect(cache.get(key) !== undefined).toBe(present);
        if (present) {
          reference.splice(reference.indexOf(key), 1);
          reference.unshift(key);
        }
      } else {
        cache.set(key, key * 10);
        const at = reference.indexOf(key);
        if (at !== -1) reference.splice(at, 1);
        reference.unshift(key);
        if (reference.length > capacity) reference.pop();
      }
      expect(cache.keysByRecency()).toEqual(reference);
    }
  });
});

describe("TokenBucketLimiter", () => {
  /** A hand-cranked clock, so the tests are instant and deterministic. */
  function makeClock() {
    let now = 1_000;
    return { now: () => now, advance: (ms: number) => void (now += ms) };
  }

  it("allows a burst up to capacity, then refuses", () => {
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 3,
      refillPerSecond: 1,
      clock: clock.now,
    });
    expect(limiter.take("k").allowed).toBe(true);
    expect(limiter.take("k").allowed).toBe(true);
    expect(limiter.take("k").allowed).toBe(true);
    expect(limiter.take("k").allowed).toBe(false);
  });

  it("refills continuously rather than on a boundary", () => {
    // The fixed-window flaw this replaced: no instant exists at which the full
    // allowance becomes available again.
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 2,
      refillPerSecond: 1,
      clock: clock.now,
    });
    limiter.take("k");
    limiter.take("k");
    expect(limiter.take("k").allowed).toBe(false);

    clock.advance(500); // half a token
    expect(limiter.take("k").allowed).toBe(false);
    clock.advance(500); // one full token
    expect(limiter.take("k").allowed).toBe(true);
    expect(limiter.take("k").allowed).toBe(false);
  });

  it("never exceeds capacity however long it idles", () => {
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 2,
      refillPerSecond: 10,
      clock: clock.now,
    });
    clock.advance(3_600_000);
    expect(limiter.take("k").allowed).toBe(true);
    expect(limiter.take("k").allowed).toBe(true);
    expect(limiter.take("k").allowed).toBe(false);
  });

  it("reports when to retry, and the estimate is accurate", () => {
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      refillPerSecond: 2, // one token every 500ms
      clock: clock.now,
    });
    limiter.take("k");
    const refused = limiter.take("k");
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBe(500);

    clock.advance(refused.retryAfterMs);
    expect(limiter.take("k").allowed).toBe(true);
  });

  it("does not punish a client for retrying while refused", () => {
    // A bucket that accrued debt would delay recovery for a client that polls,
    // turning a rate limit into an indefinite ban.
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      refillPerSecond: 1,
      clock: clock.now,
    });
    limiter.take("k");
    for (let i = 0; i < 50; i++) expect(limiter.take("k").allowed).toBe(false);
    clock.advance(1_000);
    expect(limiter.take("k").allowed).toBe(true);
  });

  it("keeps clients independent", () => {
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      refillPerSecond: 1,
      clock: clock.now,
    });
    expect(limiter.take("alice").allowed).toBe(true);
    expect(limiter.take("alice").allowed).toBe(false);
    expect(limiter.take("bob").allowed).toBe(true);
  });

  it("bounds memory by evicting the least recently seen client", () => {
    const clock = makeClock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      refillPerSecond: 1,
      maxBuckets: 4,
      clock: clock.now,
    });
    for (let i = 0; i < 100; i++) limiter.take(`client-${i}`);
    expect(limiter.trackedKeys).toBe(4);
  });

  it("rejects nonsensical configuration", () => {
    expect(() => new TokenBucketLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow(RangeError);
    expect(() => new TokenBucketLimiter({ capacity: 1, refillPerSecond: 0 })).toThrow(RangeError);
  });
});

describe("simhash", () => {
  const CLAUSE =
    "Each party shall keep confidential all information disclosed by the other " +
    "party and shall not use it for any purpose other than performing this agreement.";

  it("is deterministic", () => {
    expect(simhash(CLAUSE)).toEqual(simhash(CLAUSE));
  });

  it("is insensitive to case, punctuation and whitespace", () => {
    const noisy = `  ${CLAUSE.toUpperCase().replace(/ /g, "   ")}  `;
    expect(hammingDistance(simhash(CLAUSE), simhash(noisy))).toBe(0);
  });

  it("gives near-identical fingerprints to near-identical text", () => {
    const edited = CLAUSE.replace("confidential", "strictly confidential");
    expect(hammingDistance(simhash(CLAUSE), simhash(edited))).toBeLessThanOrEqual(8);
  });

  it("gives distant fingerprints to unrelated text", () => {
    const unrelated =
      "Travel expenses are reimbursed at the standard mileage rate, provided the " +
      "journey was approved in advance by a line manager.";
    expect(hammingDistance(simhash(CLAUSE), simhash(unrelated))).toBeGreaterThan(12);
  });

  it("separates near-duplicates from unrelated text by a clear margin", () => {
    // The property duplicate detection actually relies on. A fingerprint that
    // is merely deterministic is useless if the two populations overlap.
    const variants = [
      CLAUSE.replace("shall not use it", "shall not use the same"),
      CLAUSE.replace("Each party", "Either party"),
      `${CLAUSE} `,
    ];
    const unrelated = [
      "Annual leave accrues at 25 days per calendar year for full-time staff.",
      "The equipment limit is 1200 and must be approved by a department head.",
      "Invoices are settled within 30 days of receipt by the finance team.",
    ];
    const base = simhash(CLAUSE);
    const worstVariant = Math.max(...variants.map((v) => hammingDistance(base, simhash(v))));
    const bestUnrelated = Math.min(...unrelated.map((u) => hammingDistance(base, simhash(u))));
    expect(worstVariant).toBeLessThan(bestUnrelated);
  });

  it("maps similarity onto [0,1]", () => {
    const fp = simhash(CLAUSE);
    expect(fingerprintSimilarity(fp, fp)).toBe(1);
    expect(fingerprintSimilarity({ hi: 0, lo: 0 }, { hi: ~0, lo: ~0 })).toBe(0);
    expect(hammingDistance({ hi: 0, lo: 0 }, { hi: ~0, lo: ~0 })).toBe(FINGERPRINT_BITS);
  });

  it("round-trips through hex", () => {
    const fp = simhash(CLAUSE);
    const hex = fingerprintToHex(fp);
    expect(hex).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprintFromHex(hex)).toEqual(fp);
    expect(() => fingerprintFromHex("nope")).toThrow(TypeError);
  });

  it("handles empty and very short input", () => {
    expect(simhash("")).toEqual({ hi: 0, lo: 0 });
    expect(simhash("   ")).toEqual({ hi: 0, lo: 0 });
    expect(simhash("a")).toEqual(simhash("A"));
    expect(simhash("ab")).not.toEqual(simhash("ba"));
  });

  it("distributes bits rather than collapsing onto a few", () => {
    // A weak hash would leave most fingerprints sharing most bits, and every
    // test above could still pass while duplicate detection matched everything.
    //
    // The corpus has to be genuinely diverse for this to mean anything. An
    // earlier version of this test used 200 variations on one sentence and
    // failed — correctly: SimHash is *supposed* to give near-identical
    // fingerprints to near-identical text, so shared bits there were the
    // feature working, not a biased hash.
    let seed = 0x6d2b_79f5;
    const nextWord = (): string => {
      let word = "";
      const length = 3 + (seed >>> 29);
      for (let i = 0; i < length; i++) {
        seed = (Math.imul(seed, 48_271) + 11) & 0x7fff_ffff;
        word += String.fromCharCode(97 + (seed % 26));
      }
      return word;
    };
    const texts = Array.from({ length: 200 }, () =>
      Array.from({ length: 12 }, nextWord).join(" "),
    );
    const fingerprints = texts.map(simhash);
    const setBits = new Int32Array(FINGERPRINT_BITS);
    for (const fp of fingerprints) {
      for (let bit = 0; bit < 32; bit++) {
        if ((fp.lo >>> bit) & 1) setBits[bit] = (setBits[bit] as number) + 1;
        if ((fp.hi >>> bit) & 1) setBits[bit + 32] = (setBits[bit + 32] as number) + 1;
      }
    }
    // Every bit position should vary across the corpus — never stuck at 0 or 1.
    for (let bit = 0; bit < FINGERPRINT_BITS; bit++) {
      const ones = setBits[bit] as number;
      expect(ones, `bit ${bit} is constant across 200 inputs`).toBeGreaterThan(0);
      expect(ones, `bit ${bit} is constant across 200 inputs`).toBeLessThan(texts.length);
    }
  });
});

describe("NearDuplicateIndex", () => {
  it("finds an exact duplicate", () => {
    const index = new NearDuplicateIndex<string>(3);
    const fp = simhash("Expense claims must be submitted within 30 days.");
    expect(index.addIfNew(fp, "first")).toBeNull();
    expect(index.addIfNew(fp, "second")).toEqual({ value: "first", distance: 0 });
    expect(index.size).toBe(1);
  });

  it("finds no false positives", () => {
    const index = new NearDuplicateIndex<string>(3);
    index.add(simhash("Annual leave accrues at 25 days per calendar year."), "leave");
    expect(index.findDuplicate(simhash("The equipment limit is 1200 USD."))).toBeNull();
  });

  it("finds every duplicate within maxDistance — no false negatives", () => {
    // The pigeonhole guarantee. Band collisions are a heuristic for *candidate*
    // generation; this asserts the heuristic never misses a true pair, by
    // checking the index against an exhaustive pairwise scan.
    const index = new NearDuplicateIndex<number>(3);
    const base = simhash("Each party shall keep all disclosed information confidential.");
    const fingerprints = [base];

    // Construct fingerprints at known distances by flipping bits directly.
    for (let flips = 1; flips <= 3; flips++) {
      let lo = base.lo;
      for (let bit = 0; bit < flips; bit++) lo ^= 1 << (bit * 7);
      fingerprints.push({ hi: base.hi, lo: lo | 0 });
    }

    index.add(base, 0);
    for (let i = 1; i < fingerprints.length; i++) {
      const fp = fingerprints[i] as { hi: number; lo: number };
      const distance = hammingDistance(base, fp);
      expect(distance).toBeLessThanOrEqual(3);
      // Exhaustive truth: it IS within range, so the index must find it.
      expect(index.findDuplicate(fp), `missed a pair at distance ${distance}`).not.toBeNull();
    }
  });

  it("returns the closest match, not merely the first", () => {
    const index = new NearDuplicateIndex<string>(3);
    const base = simhash("The approval threshold is 500 GBP for all categories.");
    index.add({ hi: base.hi, lo: (base.lo ^ 0b111) | 0 }, "three-bits-off");
    index.add(base, "exact");
    expect(index.findDuplicate(base)).toEqual({ value: "exact", distance: 0 });
  });

  it("refuses a maxDistance it cannot honour exhaustively", () => {
    // Four bands can only guarantee distances below four. Accepting a larger
    // value would silently turn a guarantee into a coin flip.
    expect(() => new NearDuplicateIndex<string>(4)).toThrow(RangeError);
    expect(() => new NearDuplicateIndex<string>(-1)).toThrow(RangeError);
  });

  it("treats distance 0 as exact-match-only when configured that way", () => {
    const index = new NearDuplicateIndex<string>(0);
    const fp = simhash("Invoices are settled within 30 days.");
    index.add(fp, "original");
    expect(index.findDuplicate(fp)).toEqual({ value: "original", distance: 0 });
    expect(index.findDuplicate({ hi: fp.hi, lo: (fp.lo ^ 1) | 0 })).toBeNull();
  });
});

describe("splitSentences", () => {
  it("splits on a terminator followed by a capital", () => {
    expect(splitSentences("One thing happened. Another thing followed.")).toEqual([
      "One thing happened.",
      "Another thing followed.",
    ]);
  });

  it("keeps abbreviations whole", () => {
    // Each of these would strand half a citation if split.
    expect(splitSentences("See Fig. 3 for the layout.")).toHaveLength(1);
    expect(splitSentences("Dr. Chen signed the report.")).toHaveLength(1);
    expect(splitSentences("Refer to No. 4 in the appendix.")).toHaveLength(1);
    expect(splitSentences("Costs, e.g. travel, are capped.")).toHaveLength(1);
  });

  it("keeps decimals and clause numbers whole", () => {
    expect(splitSentences("The total was 1,200.00 for the quarter.")).toHaveLength(1);
    expect(splitSentences("This is governed by clause 7.3 of the agreement.")).toHaveLength(1);
  });

  it("still splits after a number that ends a sentence", () => {
    expect(splitSentences("The policy changed in 2019. The limit rose.")).toEqual([
      "The policy changed in 2019.",
      "The limit rose.",
    ]);
  });

  it("treats a run of terminators as one boundary", () => {
    expect(splitSentences("Really?! Yes.")).toEqual(["Really?!", "Yes."]);
    expect(splitSentences("Wait... Then it stopped.")).toEqual(["Wait...", "Then it stopped."]);
  });

  it("does not split mid-token", () => {
    expect(splitSentences("Visit example.com for details.")).toHaveLength(1);
    expect(splitSentences("Section 7.3(c) applies here.")).toHaveLength(1);
  });

  it("splits on a hard line break", () => {
    expect(splitSentences("Equipment limit\nApprover: department head")).toEqual([
      "Equipment limit",
      "Approver: department head",
    ]);
  });

  it("keeps a trailing fragment with no terminator", () => {
    expect(splitSentences("Complete sentence. Trailing fragment")).toEqual([
      "Complete sentence.",
      "Trailing fragment",
    ]);
  });

  it("handles a sentence opening with a quote or bracket", () => {
    expect(splitSentences('He agreed. "That is the limit," she said.')).toEqual([
      "He agreed.",
      '"That is the limit," she said.',
    ]);
  });

  it("loses no text", () => {
    // The invariant that matters most: these pieces are reassembled into the
    // chunks that get cited, so dropping a clause would silently alter evidence.
    const inputs = [
      "One. Two. Three.",
      "See Fig. 3 for the layout. It is on page 7.",
      "Really?! Yes. Then 1,200.00 was approved.",
      "Trailing fragment with no terminator",
      "A.\nB.\nC.",
    ];
    for (const input of inputs) {
      const rejoined = splitSentences(input).join(" ").replace(/\s+/g, " ");
      const expected = input.replace(/\s+/g, " ").trim();
      expect(rejoined, `text lost in: ${input}`).toBe(expected);
    }
  });

  it("handles empty and whitespace-only input", () => {
    expect(splitSentences("")).toEqual([]);
    expect(splitSentences("   ")).toEqual([]);
  });

  it("never loops or hangs on pathological punctuation", () => {
    // The step-back in the AFTER_SPACE state rewinds the cursor, so an input
    // that lands on it repeatedly is the shape that would hang.
    expect(() => splitSentences(". . . . .")).not.toThrow();
    expect(() => splitSentences("!?!?!?!? A")).not.toThrow();
    expect(() => splitSentences("A. B. C. D. E.")).not.toThrow();
    expect(splitSentences("A. B. C.").length).toBeGreaterThan(0);
  });
});
