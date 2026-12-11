import type { DocumentMatchDto, SourceDto } from "../../contract/index.js";
import { env } from "../../env.js";
import { logger } from "../../logger.js";
import { embedQuery, embeddingIdentity } from "../../ai/embeddings/index.js";
import * as redis from "../../cache/redis.js";
import { retrievalKey } from "../../cache/keys.js";
import { preview } from "../../util/text.js";
import { fingerprintSimilarity, simhash, type Fingerprint } from "../../lib/simhash.js";
import { fuseTopK } from "./fusion.js";
import * as repo from "./retrieval.repo.js";

/**
 * Retrieval: question in, citable passages out.
 *
 *   fingerprint the corpus
 *     → cached ranking?  ──yes──→ hydrate from Postgres
 *     → embed + lexical search (in parallel)
 *     → reciprocal rank fusion
 *     → confidence gate
 *     → per-document diversification
 *     → cache the ranking
 *     → neighbour expansion
 *
 * The confidence gate is the part that matters most for this product. "A wrong
 * answer is worse than no answer" means the system has to be willing to return
 * nothing, and the cheapest place to decide that is here, before any tokens
 * are spent: if the best passage is not similar enough to the question and no
 * keyword matched either, we return zero sources and the chat layer answers
 * "I could not find this in your documents" without calling the model at all.
 */

export interface RetrievalRequest {
  userId: string;
  question: string;
  documentIds?: readonly string[] | undefined;
  topK?: number;
}

export interface RetrievedPassage extends SourceDto {
  versionId: string;
  ordinal: number;
  kind: "prose" | "table";
  /** Adjacent chunks, included in the prompt but not separately citable. */
  context: { before: string | null; after: string | null };
  ranks: Record<string, number>;
}

export interface RetrievalResult {
  passages: RetrievedPassage[];
  /**
   * Every document holding an admissible passage, not just the few whose
   * passages became sources.
   *
   * This exists because the evidence set is deliberately narrow — eight
   * passages, at most four from any one document — and that makes "which of
   * my files covers this?" unanswerable from `passages` alone. A library of
   * twenty documents would look like three.
   */
  matches: DocumentMatchDto[];
  /**
   * Digest of the documents this search could see, at the moment it ran.
   *
   * Passed out so the layers above can key their own caches on it. An answer
   * cached against this value stops being addressable the instant any
   * document in scope is replaced, renamed or deleted, which is what lets the
   * chat layer reuse an answer without having to decide for itself whether
   * the evidence is still current.
   */
  corpusFingerprint: string;
  diagnostics: {
    vectorHits: number;
    lexicalHits: number;
    fusedCandidates: number;
    /** Passages admitted on term coverage rather than similarity. */
    lexicalRescues: number;
    bestVectorScore: number | null;
    /** True when the gate rejected everything we found. */
    belowThreshold: boolean;
    /** Documents the search could see, after any scope narrowing. */
    documentsSearched: number;
    /** True when the ranking came from Redis and nothing was embedded or searched. */
    fromCache: boolean;
    durationMs: number;
  };
}

/**
 * A finished ranking, with no passage text in it.
 *
 * This is the unit the cache stores, and the absence of content is the point:
 * a hit replays *which* passages answered and in what order, then reads them
 * from Postgres under the user's own id. So a cached ranking cannot resurrect
 * a deleted passage, cannot serve a superseded one, and cannot cross a tenant
 * boundary even if its key were guessed — the worst a bad entry can do is
 * name rows that no longer exist, which is detected and recomputed.
 */
interface Ranking {
  /** Selected chunk ids, in presentation order. Empty when nothing was admissible. */
  ids: string[];
  /** Cosine similarity per selected chunk, for reporting. */
  scores: Record<string, number>;
  /** Per-retriever fused ranks per selected chunk. */
  ranks: Record<string, Record<string, number>>;
  matches: DocumentMatchDto[];
  stats: {
    vectorHits: number;
    lexicalHits: number;
    fusedCandidates: number;
    lexicalRescues: number;
    bestVectorScore: number | null;
    belowThreshold: boolean;
  };
}

/**
 * Lexical-only matches are kept even below the vector threshold: an exact
 * "clause 7.3(c)" hit is a good answer whose embedding similarity is often
 * mediocre. This is the rank a lexical hit must reach to survive the gate.
 */
const LEXICAL_RESCUE_RANK = 3;
/**
 * …and it must be a real match, not merely the best of a weak field.
 *
 * The lexical query is deliberately permissive — it relaxes the question's
 * terms from AND to OR so a long question still matches something (see
 * `lexicalCandidates`). The cost of that recall is that a passage sharing one
 * incidental word reaches rank 1 whenever nothing better exists, which is how
 * a question the documents do not cover acquires a source.
 *
 * A relative bar ("within 35% of the best hit") cannot fix this: when every
 * hit is weak, a fraction of weak is still weak. So the bar is absolute. A
 * rescued passage must contain at least this fraction of the distinct terms
 * the question actually asked for.
 *
 * Half is deliberate. "equipment spending limit and who approves it" against a
 * table holding Equipment / Limit / Approver covers 3 of 4 terms and is
 * rescued; "remote work in Portugal" against a paragraph about work-related
 * expenses covers 1 of 4 and is not.
 */
const LEXICAL_RESCUE_COVERAGE = 0.5;
/** At most this many passages from one document, so one file cannot crowd out the rest. */
const MAX_PER_DOCUMENT = 4;
/**
 * Relevance-versus-novelty weight for MMR selection.
 *
 * 0.75 keeps relevance firmly in charge — this is a question-answering system,
 * not a summary generator, and the best passage must always be first. The
 * remaining quarter is enough to break a tie between two passages that say the
 * same thing, which is the only case that needs breaking. Lower values start
 * promoting loosely-related passages over the second-best real answer.
 */
const MMR_LAMBDA = 0.75;

export async function retrieve(request: RetrievalRequest): Promise<RetrievalResult> {
  const startedAt = performance.now();
  const topK = request.topK ?? env.RETRIEVAL_TOP_K;
  const scope = { userId: request.userId, documentIds: request.documentIds };

  // What this search can see, read live on every question.
  //
  // Deliberately never cached: this is the value that decides whether
  // anything else may be reused, so a stale copy of it would make every
  // other cache stale with it. One indexed aggregate.
  const corpus = await repo.corpusState(scope);

  const key = redis.cacheEnabled
    ? retrievalKey({
        userId: request.userId,
        embeddingIdentity,
        corpusFingerprint: corpus.fingerprint,
        question: request.question,
        scope: request.documentIds && request.documentIds.length > 0 ? request.documentIds : null,
        topK,
        minScore: env.RETRIEVAL_MIN_SCORE,
      })
    : null;

  if (key) {
    const stored = await readRanking(key);
    if (stored) {
      // The stored ids are only a claim about which rows answered. Reading
      // them back is what makes it true, and a short read is how a
      // document deleted since is caught — fall through and search again.
      const chunks = await loadRanked(request.userId, stored.ids);
      if (chunks) {
        return assemble({
          userId: request.userId,
          ranking: stored,
          chunks,
          startedAt,
          documentsSearched: corpus.documents,
          corpusFingerprint: corpus.fingerprint,
          fromCache: true,
        });
      }
    }
  }

  const { ranking, chunks } = await computeRanking(request, topK);

  // Cached even when nothing was admissible. A question the documents do not
  // answer is precisely the one worth remembering: it costs an embedding call
  // and two index scans to learn nothing, and people re-ask it.
  if (key) await writeRanking(request.userId, key, ranking);

  return assemble({
    userId: request.userId,
    ranking,
    chunks,
    startedAt,
    documentsSearched: corpus.documents,
    corpusFingerprint: corpus.fingerprint,
    fromCache: false,
  });
}

/** Search, fuse, gate and diversify. Everything that a cache hit skips. */
async function computeRanking(
  request: RetrievalRequest,
  topK: number,
): Promise<{ ranking: Ranking; chunks: repo.ChunkDetailRow[] }> {
  const candidateLimit = env.RETRIEVAL_CANDIDATES;
  const scope = { userId: request.userId, documentIds: request.documentIds };

  // Both retrievers run concurrently: one is an HNSW probe, the other a GIN
  // lookup, and neither depends on the other's output.
  const [vectorHits, lexicalHits] = await Promise.all([
    embedQuery({ userId: request.userId, text: request.question }).then((embedding) =>
      repo.vectorCandidates({ ...scope, embedding, limit: candidateLimit }),
    ),
    repo.lexicalCandidates({ ...scope, query: request.question, limit: candidateLimit }),
  ]);

  // Fuse, keeping only as many candidates as the stages below can consume.
  // `fuseTopK` selects through a bounded heap rather than sorting the whole
  // fused set: O(n log k) instead of O(n log n), with memory proportional to
  // the answer rather than the input.
  const fusionLimit = Math.max(topK * 4, LEXICAL_RESCUE_RANK + topK);
  const fused = fuseTopK(
    {
      // Slight tilt towards the vector list: it generalises, and the lexical
      // list is already rescued separately when it is confidently right.
      vector: { items: vectorHits, weight: 1.0 },
      lexical: { items: lexicalHits, weight: 0.85 },
    },
    fusionLimit,
  );

  const vectorScoreById = new Map(vectorHits.map((hit) => [hit.id, hit.score]));
  const bestVectorScore = vectorHits.length > 0 ? (vectorHits[0] as { score: number }).score : null;

  // ── confidence gate ──────────────────────────────────────────────────────
  // Pass 1: similarity. A passage close enough to the question needs nothing
  // else. Everything else is only a candidate for the lexical rescue below.
  const clearsVectorFloor = (id: string): boolean => {
    const score = vectorScoreById.get(id);
    return score !== undefined && score >= env.RETRIEVAL_MIN_SCORE;
  };

  const rescueCandidates = fused.filter((candidate) => {
    if (clearsVectorFloor(candidate.id)) return false;
    const lexicalRank = candidate.ranks.lexical;
    return lexicalRank !== undefined && lexicalRank <= LEXICAL_RESCUE_RANK;
  });

  // Pass 2: term coverage, for those few candidates only. One query, bounded
  // by LEXICAL_RESCUE_RANK, and skipped entirely when nothing is in contention.
  const coverage = await repo.lexicalCoverage({
    ...scope,
    query: request.question,
    chunkIds: rescueCandidates.map((candidate) => candidate.id),
  });

  const rescued = new Set(
    rescueCandidates
      .filter((candidate) => (coverage.get(candidate.id) ?? 0) >= LEXICAL_RESCUE_COVERAGE)
      .map((candidate) => candidate.id),
  );

  const admissible = fused.filter(
    (candidate) => clearsVectorFloor(candidate.id) || rescued.has(candidate.id),
  );

  const stats = {
    vectorHits: vectorHits.length,
    lexicalHits: lexicalHits.length,
    fusedCandidates: fused.length,
    lexicalRescues: rescued.size,
    bestVectorScore,
    belowThreshold: fused.length > 0 && admissible.length === 0,
  };

  // ── which documents hold an answer ───────────────────────────────────────
  //
  // Computed from every admissible candidate, before the per-document cap and
  // the diversity selection throw most of them away. That ordering is the
  // whole point: the selection below is tuned to give a reader the best few
  // passages, which is the wrong set for "which of my files mentions this".
  //
  // Free of extra queries — the candidate rows already carry their document
  // id, and only the titles need reading, one row per matched document rather
  // than one per passage.
  const matches = await documentMatches({
    userId: request.userId,
    admissible: admissible.map((candidate) => candidate.id),
    documentOf: documentIdByChunk(vectorHits, lexicalHits),
    vectorScoreById,
  });

  if (admissible.length === 0) {
    logger.debug({ userId: request.userId, ...stats }, "retrieval found nothing admissible");
    return { ranking: { ids: [], scores: {}, ranks: {}, matches, stats }, chunks: [] };
  }

  // Hydrate more than we need so diversification has something to choose from.
  const shortlist = admissible.slice(0, Math.max(topK * 3, topK));
  const chunks = await repo.loadChunks({
    userId: request.userId,
    chunkIds: shortlist.map((c) => c.id),
  });
  const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));

  // ── diversify: maximal marginal relevance ────────────────────────────────
  //
  // Taking the top-k by score alone produces evidence sets that are three
  // phrasings of one passage. That is actively misleading: three near-identical
  // quotations read as three independent confirmations and are one, and they
  // crowd out the passage that would have added something. A reader checking an
  // answer needs the best passage *and then something different*.
  //
  // So selection is greedy MMR rather than a plain prefix. At each step pick
  // the candidate maximising
  //
  //     λ · relevance − (1 − λ) · max similarity to anything already chosen
  //
  // which is the standard formulation (Carbonell & Goldstein, 1998). Relevance
  // is the fused rank, normalised to [0,1] so λ has a consistent meaning.
  // Similarity is Hamming distance between SimHash fingerprints — already
  // computed, needs no extra database round-trip, and measures exactly the
  // thing in question: is this passage *textually* saying what that one said.
  //
  // Cost is O(k · |shortlist|) fingerprint comparisons, each an XOR and two
  // popcounts. With k = 8 and a shortlist of 24 that is 192 integer operations.
  const selected: typeof chunks = [];
  const selectedFingerprints: Fingerprint[] = [];
  const perDocument = new Map<string, number>();

  const pool = shortlist
    .map((candidate, rank) => {
      const chunk = chunkById.get(candidate.id);
      if (!chunk) return null; // deleted between the search and the hydration
      return {
        chunk,
        // Rank-based, so relevance is comparable across queries in a way raw
        // fused scores are not.
        relevance: 1 - rank / Math.max(1, shortlist.length - 1),
        fingerprint: simhash(chunk.content),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  while (selected.length < topK && pool.length > 0) {
    let bestIndex = -1;
    let bestValue = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < pool.length; i++) {
      const entry = pool[i] as (typeof pool)[number];

      // The per-document cap stays a hard constraint rather than a penalty: one
      // verbose file must not be able to supply the whole evidence set however
      // relevant its passages look.
      if ((perDocument.get(entry.chunk.document_id) ?? 0) >= MAX_PER_DOCUMENT) continue;

      let maxSimilarity = 0;
      for (const chosen of selectedFingerprints) {
        const similarity = fingerprintSimilarity(entry.fingerprint, chosen);
        if (similarity > maxSimilarity) maxSimilarity = similarity;
      }

      const value = MMR_LAMBDA * entry.relevance - (1 - MMR_LAMBDA) * maxSimilarity;
      if (value > bestValue) {
        bestValue = value;
        bestIndex = i;
      }
    }

    // Every remaining candidate is blocked by the per-document cap.
    if (bestIndex === -1) break;

    const [chosen] = pool.splice(bestIndex, 1) as [(typeof pool)[number]];
    selected.push(chosen.chunk);
    selectedFingerprints.push(chosen.fingerprint);
    perDocument.set(
      chosen.chunk.document_id,
      (perDocument.get(chosen.chunk.document_id) ?? 0) + 1,
    );
  }

  const fusedById = new Map(fused.map((candidate) => [candidate.id, candidate]));
  const scores: Record<string, number> = {};
  const ranks: Record<string, Record<string, number>> = {};
  for (const chunk of selected) {
    // Report cosine similarity, not the RRF score: a reviewer can interpret
    // "0.62 similar" and cannot interpret "0.0164".
    scores[chunk.id] = round(vectorScoreById.get(chunk.id) ?? 0, 4);
    ranks[chunk.id] = fusedById.get(chunk.id)?.ranks ?? {};
  }

  logger.debug(
    { userId: request.userId, selected: selected.length, documents: perDocument.size, ...stats },
    "retrieval ranked",
  );

  return {
    ranking: { ids: selected.map((chunk) => chunk.id), scores, ranks, matches, stats },
    chunks: selected,
  };
}

/* ── hydration ─────────────────────────────────────────────────────────────── */

/**
 * Turn a ranking plus its rows into citable passages.
 *
 * Shared by both paths on purpose: a cached answer and a freshly searched one
 * must be byte-identical, and the surest way to guarantee that is for one
 * function to produce both.
 */
async function assemble(input: {
  userId: string;
  ranking: Ranking;
  chunks: readonly repo.ChunkDetailRow[];
  startedAt: number;
  documentsSearched: number;
  corpusFingerprint: string;
  fromCache: boolean;
}): Promise<RetrievalResult> {
  const { ranking, chunks } = input;
  const diagnostics = {
    ...ranking.stats,
    documentsSearched: input.documentsSearched,
    fromCache: input.fromCache,
    durationMs: 0,
  };

  if (chunks.length === 0) {
    diagnostics.durationMs = Math.round(performance.now() - input.startedAt);
    return {
      passages: [],
      matches: ranking.matches,
      corpusFingerprint: input.corpusFingerprint,
      diagnostics,
    };
  }

  // ── neighbour expansion ──────────────────────────────────────────────────
  const selected = chunks;
  const neighbours = await repo.loadNeighbours({
    userId: input.userId,
    anchors: selected.map((chunk) => ({ versionId: chunk.version_id, ordinal: chunk.ordinal })),
  });
  const neighbourKey = (versionId: string, ordinal: number) => `${versionId}:${ordinal}`;
  const neighbourMap = new Map(
    neighbours.map((chunk) => [neighbourKey(chunk.version_id, chunk.ordinal), chunk]),
  );
  const selectedIds = new Set(selected.map((chunk) => chunk.id));

  const passages: RetrievedPassage[] = selected.map((chunk, index) => {
    const before = neighbourMap.get(neighbourKey(chunk.version_id, chunk.ordinal - 1));
    const after = neighbourMap.get(neighbourKey(chunk.version_id, chunk.ordinal + 1));
    return {
      ref: `S${index + 1}`,
      chunkId: chunk.id,
      documentId: chunk.document_id,
      documentTitle: chunk.document_title,
      versionId: chunk.version_id,
      versionNo: chunk.version_no,
      ordinal: chunk.ordinal,
      kind: chunk.kind,
      pageFrom: chunk.page_from,
      pageTo: chunk.page_to,
      headingPath: chunk.heading_path,
      excerpt: chunk.content,
      score: ranking.scores[chunk.id] ?? 0,
      context: {
        // Skip a neighbour that is itself a selected passage, so the prompt
        // does not carry the same text twice.
        before: before && !selectedIds.has(before.id) ? tail(before.content) : null,
        after: after && !selectedIds.has(after.id) ? head(after.content) : null,
      },
      ranks: ranking.ranks[chunk.id] ?? {},
    };
  });

  diagnostics.durationMs = Math.round(performance.now() - input.startedAt);
  logger.debug(
    { userId: input.userId, selected: passages.length, ...diagnostics },
    "retrieval complete",
  );

  return {
    passages,
    matches: ranking.matches,
    corpusFingerprint: input.corpusFingerprint,
    diagnostics,
  };
}

/**
 * Read the ranked rows back, in the ranking's own order.
 *
 * Returns null when any id has gone, which is the signal to search again
 * rather than answer from a partial set. Renumbering the survivors would be
 * worse than recomputing: the refs are positional, so a missing [S3] would
 * silently shift every later citation onto a different passage.
 *
 * The ordering is restored here rather than trusted from Postgres, which
 * returns rows in whatever order it likes.
 */
async function loadRanked(
  userId: string,
  ids: readonly string[],
): Promise<repo.ChunkDetailRow[] | null> {
  if (ids.length === 0) return [];
  const rows = await repo.loadChunks({ userId, chunkIds: ids });
  if (rows.length !== ids.length) return null;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered: repo.ChunkDetailRow[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) return null;
    ordered.push(row);
  }
  return ordered;
}

/* ── the per-document match list ───────────────────────────────────────────── */

/** Which document each candidate came from, taken off the rows we already have. */
function documentIdByChunk(
  ...lists: readonly (readonly repo.CandidateRow[])[]
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const list of lists) {
    for (const row of list) map.set(row.id, row.document_id);
  }
  return map;
}

async function documentMatches(input: {
  userId: string;
  admissible: readonly string[];
  documentOf: ReadonlyMap<string, string>;
  vectorScoreById: ReadonlyMap<string, number>;
}): Promise<DocumentMatchDto[]> {
  if (input.admissible.length === 0) return [];

  const tally = new Map<string, { passages: number; bestScore: number | null }>();
  for (const chunkId of input.admissible) {
    const documentId = input.documentOf.get(chunkId);
    if (!documentId) continue;
    const entry = tally.get(documentId) ?? { passages: 0, bestScore: null };
    entry.passages += 1;
    const score = input.vectorScoreById.get(chunkId);
    // Left null when no passage of this document appeared in the vector list
    // at all: it is here on term coverage, and a similarity figure would
    // misstate why.
    if (score !== undefined && (entry.bestScore === null || score > entry.bestScore)) {
      entry.bestScore = score;
    }
    tally.set(documentId, entry);
  }

  const names = await repo.loadDocumentNames({
    userId: input.userId,
    documentIds: [...tally.keys()],
  });

  const matches: DocumentMatchDto[] = [];
  for (const name of names) {
    const entry = tally.get(name.id);
    if (!entry) continue;
    matches.push({
      documentId: name.id,
      documentTitle: name.title,
      versionNo: name.version_no,
      passages: entry.passages,
      bestScore: entry.bestScore === null ? null : round(entry.bestScore, 4),
    });
  }

  // Strongest first, then by passage count, then by title. The last key makes
  // the order total rather than dependent on row arrival: an answer that
  // cannot be reproduced cannot be audited.
  matches.sort(
    (a, b) =>
      (b.bestScore ?? -1) - (a.bestScore ?? -1) ||
      b.passages - a.passages ||
      a.documentTitle.localeCompare(b.documentTitle),
  );
  return matches;
}

/* ── the ranking cache ─────────────────────────────────────────────────────── */

/**
 * Read a stored ranking.
 *
 * Validated field by field rather than trusted, because a cache is shared,
 * long-lived state written by a possibly older build of this file. A value
 * that does not parse reads as a miss — the cost is one recomputation, where
 * trusting it would put malformed ids into a tenant-scoped query.
 */
async function readRanking(key: string): Promise<Ranking | null> {
  const raw = await redis.get(key);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRanking(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeRanking(userId: string, key: string, ranking: Ranking): Promise<void> {
  await redis.put(userId, key, JSON.stringify(ranking), env.CACHE_RETRIEVAL_TTL_SECONDS);
}

function isRanking(value: unknown): value is Ranking {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Array.isArray(v.ids) &&
    v.ids.every((id) => typeof id === "string") &&
    typeof v.scores === "object" &&
    v.scores !== null &&
    typeof v.ranks === "object" &&
    v.ranks !== null &&
    Array.isArray(v.matches) &&
    v.matches.every(isDocumentMatch) &&
    typeof v.stats === "object" &&
    v.stats !== null
  );
}

function isDocumentMatch(value: unknown): value is DocumentMatchDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.documentId === "string" &&
    typeof v.documentTitle === "string" &&
    typeof v.versionNo === "number" &&
    typeof v.passages === "number" &&
    (v.bestScore === null || typeof v.bestScore === "number")
  );
}

/** Neighbour context is trimmed: it is there for continuity, not for bulk. */
const CONTEXT_CHARS = 360;
const head = (text: string) => preview(text, CONTEXT_CHARS);
const tail = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= CONTEXT_CHARS ? flat : `…${flat.slice(-CONTEXT_CHARS)}`;
};

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
