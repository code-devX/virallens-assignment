import { selectTopK } from "../../lib/heap.js";

/**
 * Reciprocal Rank Fusion.
 *
 * The two retrievers return incomparable numbers: pgvector gives cosine
 * similarity in [0,1], `ts_rank_cd` gives an unbounded lexical score whose
 * scale depends on the query. Normalising them against each other means
 * inventing a conversion that is wrong for most queries. RRF sidesteps that by
 * throwing the magnitudes away and fusing *ranks*:
 *
 *     score(d) = Σ over retrievers 1 / (k + rank(d))
 *
 * It needs no tuning per corpus, it is robust to one retriever being
 * badly calibrated, and a document both retrievers like beats one that only
 * tops a single list. k = 60 is the value from the original paper and the
 * usual default.
 *
 * Why hybrid at all: embeddings handle "what's our policy on working from
 * abroad" against a section titled "Remote work"; lexical search handles
 * "SKU 44812-B" and "clause 7.3(c)", which embeddings routinely miss. A
 * document corpus has both kinds of question.
 */

export const RRF_K = 60;

export interface RankedList<T extends { id: string }> {
  /** Ordered best-first. */
  items: readonly T[];
  /** Relative influence of this retriever. */
  weight?: number;
}

export interface FusedResult {
  id: string;
  score: number;
  /** Per-retriever rank, 1-based. Absent when the retriever missed it. */
  ranks: Record<string, number>;
}

/**
 * Order fused results best-first.
 *
 * Ties break on id so the ordering is a *total* order: identical scores would
 * otherwise come out in whatever order the accumulator happened to iterate,
 * and an answer that cannot be reproduced cannot be audited. The tests depend
 * on it too.
 */
const bestFirst = (a: FusedResult, b: FusedResult): number =>
  b.score - a.score || a.id.localeCompare(b.id);

export function reciprocalRankFusion<T extends { id: string }>(
  lists: Record<string, RankedList<T>>,
  k: number = RRF_K,
): FusedResult[] {
  return [...accumulate(lists, k).values()].sort(bestFirst);
}

/** Sum each document's reciprocal-rank contributions across the lists. */
function accumulate<T extends { id: string }>(
  lists: Record<string, RankedList<T>>,
  k: number,
): Map<string, FusedResult> {
  const accumulator = new Map<string, FusedResult>();

  for (const [name, list] of Object.entries(lists)) {
    const weight = list.weight ?? 1;
    list.items.forEach((item, index) => {
      const rank = index + 1;
      const existing = accumulator.get(item.id);
      const contribution = weight / (k + rank);
      if (existing) {
        existing.score += contribution;
        existing.ranks[name] = rank;
      } else {
        accumulator.set(item.id, {
          id: item.id,
          score: contribution,
          ranks: { [name]: rank },
        });
      }
    });
  }

  return accumulator;
}

/**
 * Fuse, but return only the `limit` best results.
 *
 * Retrieval asks for a couple of dozen candidates out of a fused set that is
 * twice `RETRIEVAL_CANDIDATES`, and sorting the whole set to read the front of
 * it is O(n log n) work to answer an O(n log k) question. `selectTopK` keeps a
 * bounded heap of the current best k instead, so cost scales with the size of
 * the answer rather than the size of the input — which matters because
 * `RETRIEVAL_CANDIDATES` is an environment variable someone will raise.
 *
 * Identical output to `reciprocalRankFusion(...).slice(0, limit)`, and a test
 * asserts that equivalence for every limit rather than trusting it.
 */
export function fuseTopK<T extends { id: string }>(
  lists: Record<string, RankedList<T>>,
  limit: number,
  k: number = RRF_K,
): FusedResult[] {
  return selectTopK(accumulate(lists, k).values(), limit, bestFirst);
}
