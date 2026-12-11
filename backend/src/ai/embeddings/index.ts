import { env } from "../../env.js";
import * as redis from "../../cache/redis.js";
import { decodeVector, encodeVector } from "../../cache/codec.js";
import { queryEmbeddingKey } from "../../cache/keys.js";
import { LruCache } from "../../lib/lru-cache.js";
import { logger } from "../../logger.js";
import { mapLimit } from "../../util/async.js";
import { truncateToTokens } from "../../util/tokens.js";
import { createLocalEmbeddings } from "./local.js";
import { createNvidiaEmbeddings } from "./nvidia.js";
import { createOpenAiEmbeddings } from "./openai.js";
import { createVoyageEmbeddings } from "./voyage.js";
import type { EmbeddingInputType, EmbeddingProvider } from "./types.js";

/** Hard ceiling per input, well under every provider's limit. */
const MAX_INPUT_TOKENS = 7000;

function build(): EmbeddingProvider {
  switch (env.EMBEDDING_PROVIDER) {
    case "voyage":
      return createVoyageEmbeddings(env.VOYAGE_API_KEY, env.EMBEDDING_MODEL, env.EMBEDDING_DIM);
    case "nvidia":
      return createNvidiaEmbeddings(
        env.NVIDIA_API_KEY,
        env.NVIDIA_BASE_URL,
        env.EMBEDDING_MODEL,
        env.EMBEDDING_DIM,
      );
    case "openai":
      return createOpenAiEmbeddings(
        env.OPENAI_API_KEY,
        env.OPENAI_BASE_URL,
        env.EMBEDDING_MODEL,
        env.EMBEDDING_DIM,
      );
    case "local":
      logger.warn(
        { dim: env.EMBEDDING_DIM },
        "EMBEDDING_PROVIDER=local — hashed lexical embeddings only. " +
          "Semantic retrieval quality is materially reduced; set EMBEDDING_PROVIDER=voyage for real use.",
      );
      return createLocalEmbeddings(env.EMBEDDING_DIM, env.EMBEDDING_MODEL);
  }
}

export const embeddings: EmbeddingProvider = build();

/**
 * How an embedding's origin is recorded on the row that stores it.
 *
 * One expression, used by the writer, by the reuse filter and by the boot-time
 * staleness check. They must agree exactly: if the reuse filter spelled this
 * differently from the writer it would never match, and the saving would
 * silently disappear; if the writer and the checker disagreed, every row would
 * look stale forever.
 */
export const embeddingIdentity = `${embeddings.name}:${embeddings.model}`;

/**
 * Embed in provider-sized batches with bounded concurrency. Inputs are
 * truncated rather than dropped, so a single oversized chunk cannot fail a
 * whole document.
 */
export async function embedTexts(
  texts: readonly string[],
  inputType: EmbeddingInputType,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const prepared = texts.map((t) => truncateToTokens(t, MAX_INPUT_TOKENS));

  const batches: string[][] = [];
  for (let i = 0; i < prepared.length; i += env.EMBED_BATCH_SIZE) {
    batches.push(prepared.slice(i, i + env.EMBED_BATCH_SIZE));
  }

  const results = await mapLimit(batches, 3, (batch) => embeddings.embed(batch, inputType));
  return results.flat();
}

/**
 * Cache of recently embedded questions.
 *
 * Embedding the question is a network round-trip on the critical path of every
 * answer, and it is billed per call. People re-ask things: they refresh the
 * page, they retry a question they have just rephrased back to its original
 * wording, they reopen a conversation. An embedding is a pure function of
 * (text, model), so a repeat is answerable locally and can never be stale.
 *
 * `LruCache` keeps this O(1) in both directions — see `src/lib/lru-cache.ts`.
 * 512 entries is a few megabytes at 1024 dimensions and comfortably covers the
 * working set of a single user's session; LRU is the right policy because
 * question re-asks cluster in time.
 *
 * Only queries are cached, never documents. A document chunk is embedded once
 * at ingestion and never again, so caching it would hold memory for a value
 * with no second reader.
 *
 * The cache is partitioned by user. A vector is a function of the text alone,
 * so sharing entries would leak no document content — but a shared entry makes
 * a repeat answer faster, and that timing difference would tell one user that
 * someone else recently asked exactly the same question. Nothing taken from a
 * user's documents or questions may be observable by anyone else, so the user
 * is part of the key, and a required argument rather than an option.
 */
const QUERY_CACHE_CAPACITY = 512;
const queryCache = new LruCache<string, readonly number[]>(QUERY_CACHE_CAPACITY);

/**
 * The key is (user, provider, model, text). User: see above. Provider and
 * model: two models' vectors are not comparable, so serving one model's vector
 * for another's request would silently corrupt every similarity score
 * downstream. NUL separates the parts because it cannot occur in a user id or
 * a model name, so no two distinct tuples can produce the same key.
 */
function queryCacheKey(userId: string, text: string): string {
  return `${userId}\u0000${embeddings.name}\u0000${embeddings.model}\u0000${text}`;
}

export async function embedQuery(input: { userId: string; text: string }): Promise<number[]> {
  const { userId, text } = input;
  const key = queryCacheKey(userId, text);
  const cached = queryCache.get(key);
  // Copied on the way out. The caller receives a mutable array and pgvector
  // formatting elsewhere is free to normalise in place; handing out the cached
  // instance would let one request corrupt the next one's vector.
  if (cached) return [...cached];

  // Second tier: Redis, when it is configured.
  //
  // Worth a round trip because the thing it replaces is far more expensive —
  // a measured ~750 ms call to the provider, on the critical path before any
  // search can start. The in-process tier above still comes first: it is a
  // map lookup, it needs no socket, and it absorbs the re-asks that arrive
  // within one session.
  //
  // Nothing here can go stale. An embedding is a pure function of (text,
  // model), both of which are in the key, so a document change cannot
  // invalidate it and a model change cannot be served the wrong vector.
  const shared = cacheKeyFor(userId, text);
  if (shared) {
    const stored = await redis.get(shared);
    const revived = stored === null ? null : decodeVector(stored, env.EMBEDDING_DIM);
    if (revived) {
      queryCache.set(key, Object.freeze([...revived]));
      return revived;
    }
  }

  const [vector] = await embedTexts([text], "query");
  if (!vector) throw new Error("embedding provider returned no vector for the query");
  queryCache.set(key, Object.freeze([...vector]));
  if (shared) {
    // Awaited, not fired and forgotten: the write is a pipelined SET bounded
    // by the cache's own command timeout, and letting it settle here keeps
    // the next request's hit deterministic instead of racing this one.
    await redis.put(userId, shared, encodeVector(vector), env.CACHE_EMBEDDING_TTL_SECONDS);
  }
  return vector;
}

/** Null when there is no shared cache, so callers can skip the work entirely. */
function cacheKeyFor(userId: string, text: string): string | null {
  if (!redis.cacheEnabled) return null;
  return queryEmbeddingKey({ userId, embeddingIdentity, question: text });
}

/**
 * Drop every cached query of one user. Called by "delete my data": the keys
 * hold the text of the user's questions, and deleted means gone, in memory as
 * well as on disk. O(capacity), on a rare path. Each replica holds its own
 * cache, so another replica's entries age out under LRU instead.
 */
export function forgetUserQueries(userId: string): number {
  const prefix = `${userId}\u0000`;
  let removed = 0;
  for (const key of queryCache.keysByRecency()) {
    if (key.startsWith(prefix) && queryCache.delete(key)) removed += 1;
  }
  return removed;
}

/**
 * Drop everything cached for one user, in this process and in Redis.
 *
 * The in-process half is the same local eviction as above. The Redis half
 * matters for a different reason: guarantee #6 says deleted means gone, and
 * the shared cache holds question embeddings, rankings and answers derived
 * from the user's documents. Keying on the corpus fingerprint already makes
 * those unreachable the instant a document changes — this makes them absent.
 *
 * Returns both counts so the caller can log what it removed.
 */
export async function forgetUser(userId: string): Promise<{ local: number; shared: number }> {
  const local = forgetUserQueries(userId);
  const shared = await redis.purgeUser(userId);
  return { local, shared };
}

/** Cache counters, for the health endpoint and for tests. */
export function queryCacheStats(): ReturnType<LruCache<string, readonly number[]>["stats"]> {
  return queryCache.stats();
}

/** Test-only: drop the cache between cases. */
export function __resetQueryCache(): void {
  queryCache.clear();
}

export type { EmbeddingProvider, EmbeddingInputType } from "./types.js";
