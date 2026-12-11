import { createClient, type RedisClientType } from "redis";
import { env } from "../env.js";
import { logger } from "../logger.js";

/**
 * The optional Redis cache.
 *
 * Two properties govern every line of this file.
 *
 * **It is optional.** With no `REDIS_URL` the app runs exactly as it did
 * before: `enabled` is false and each operation is a no-op. §4 of the
 * engineering standards says a missing optional capability is never a 500,
 * and a cache is the purest case of that.
 *
 * **It can never slow a question down.** A cache that hangs is worse than no
 * cache, so every command races a short timer and a loser is treated as a
 * miss. No command error propagates to a caller: `get` returns null, `put`
 * returns quietly, and the request proceeds as though the cache were cold.
 * This is why the methods have no error branch at the call sites.
 *
 * ── Deleted means gone, here too ──────────────────────────────────────────
 *
 * Guarantee #6 says deleting user content leaves no copies. Everything cached
 * here derives from a user's documents or questions, so Postgres cascades are
 * not enough on their own. Two mechanisms, deliberately belt and braces:
 *
 *   1. Every cached value's key contains a fingerprint of the user's live
 *      document set (see `corpusFingerprint`). Changing or deleting a
 *      document changes the fingerprint, so the old entries become
 *      unreachable the moment the document does — no invalidation step to
 *      forget, and no window in which stale evidence can be served.
 *   2. Unreachable is not the same as gone, so every write also records its
 *      key in a per-user index set, and `purgeUser` deletes the lot. That is
 *      what "delete my data" calls, and it is exact rather than a keyspace
 *      scan.
 *
 * A TTL on every entry is the third line of defence, bounding how long
 * anything survives even if both mechanisms were somehow bypassed.
 */

const PREFIX = "dc";

/** Where a user's own key index lives. Not itself a cached value. */
const indexKey = (userId: string): string => `${PREFIX}:idx:${userId}`;

export interface CacheStats {
  hits: number;
  misses: number;
  writes: number;
  /** Commands that failed or timed out. Each one was served as a miss. */
  errors: number;
}

const stats: CacheStats = { hits: 0, misses: 0, writes: 0, errors: 0 };

/**
 * Connection state.
 *
 * `client` is created once at boot but connected lazily, so a Redis that is
 * down at startup does not delay or fail the boot — the app simply runs
 * uncached until Redis answers.
 */
let client: RedisClientType | null = null;
let connecting: Promise<void> | null = null;
let reported = false;

export const cacheEnabled: boolean = env.REDIS_URL.length > 0;

/** What the health endpoint names this backend. */
export const cacheBackend: string = cacheEnabled ? "redis" : "none";

function build(): RedisClientType {
  const created: RedisClientType = createClient({
    url: env.REDIS_URL,
    socket: {
      connectTimeout: env.REDIS_COMMAND_TIMEOUT_MS * 4,
      // Bounded exponential backoff. Without a cap a long outage pushes the
      // retry delay towards minutes, so the cache would stay cold long after
      // Redis came back.
      reconnectStrategy: (attempts) => Math.min(1000 * 2 ** Math.min(attempts, 5), 30_000),
    },
  });

  // Required: an 'error' event with no listener is an unhandled error that
  // takes the process down, which would make an optional cache able to stop
  // the app. Logged once per outage rather than per retry, because the
  // reconnect strategy fires continuously while Redis is away.
  created.on("error", (error: Error) => {
    stats.errors += 1;
    if (!reported) {
      reported = true;
      logger.warn({ err: error.message }, "redis unavailable — serving every request uncached");
    }
  });
  created.on("ready", () => {
    reported = false;
    logger.info("redis connected");
  });

  return created;
}

/**
 * Hand back a connected client, or null if there is not one.
 *
 * Never throws and never waits longer than the command timeout: a caller on
 * the critical path of a question cannot afford to block on a dead cache.
 */
async function ready(): Promise<RedisClientType | null> {
  if (!cacheEnabled) return null;
  client ??= build();
  if (client.isReady) return client;

  // One shared connect attempt, so a burst of concurrent questions does not
  // open a connection each.
  connecting ??= client
    .connect()
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => {
      connecting = null;
    });

  await withTimeout(connecting, env.REDIS_COMMAND_TIMEOUT_MS * 4);
  return client.isReady ? client : null;
}

/**
 * Resolve to null if `work` has not finished in time.
 *
 * The pending promise is abandoned rather than cancelled — Redis commands are
 * not cancellable, and a late reply is simply ignored. `catch` is attached so
 * a rejection after the race is over is not an unhandled rejection.
 */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    // Do not hold the event loop open for a cache timer.
    timer.unref();
  });
  try {
    return await Promise.race([work.catch(() => null), expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Read a cached string. A miss, an error and a timeout are indistinguishable here, by design. */
export async function get(key: string): Promise<string | null> {
  const connection = await ready();
  if (!connection) return null;

  const value = await withTimeout(connection.get(key), env.REDIS_COMMAND_TIMEOUT_MS);
  if (typeof value === "string") {
    stats.hits += 1;
    return value;
  }
  stats.misses += 1;
  return null;
}

/**
 * Write a cached string and record it in the user's key index.
 *
 * Both commands go in one pipeline: two round trips on every cache write
 * would cost more than the hit saves. The index entry outlives the value's
 * TTL, which is harmless — `purgeUser` deleting a key that has already
 * expired is a no-op, and the index itself expires too.
 */
export async function put(
  userId: string,
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  const connection = await ready();
  if (!connection) return;

  const index = indexKey(userId);
  const work = connection
    .multi()
    .set(key, value, { EX: ttlSeconds })
    .sAdd(index, key)
    // Refreshed on every write, so an active user's index never expires out
    // from under their values.
    .expire(index, ttlSeconds + 3600)
    .exec();

  const result = await withTimeout(work, env.REDIS_COMMAND_TIMEOUT_MS);
  if (result !== null) stats.writes += 1;
}

/**
 * Delete everything cached for one user.
 *
 * Called when a document or an account goes away. Exact rather than a
 * `SCAN MATCH`: a scan is O(keyspace) and can miss a key written while it
 * runs, and "deleted means gone" cannot rest on a best-effort sweep.
 *
 * Returns the number of keys removed, which the deletion receipt and the
 * tests both read.
 */
export async function purgeUser(userId: string): Promise<number> {
  const connection = await ready();
  if (!connection) return 0;

  const index = indexKey(userId);
  const keys = await withTimeout(connection.sMembers(index), env.REDIS_COMMAND_TIMEOUT_MS);
  if (keys === null) return 0;
  if (keys.length === 0) {
    await withTimeout(connection.del(index), env.REDIS_COMMAND_TIMEOUT_MS);
    return 0;
  }

  // The index goes in the same DEL: if it survived while its members did not,
  // a later purge would report keys it had already removed.
  const removed = await withTimeout(
    connection.del([...keys, index]),
    env.REDIS_COMMAND_TIMEOUT_MS,
  );
  return removed === null ? 0 : keys.length;
}

/** PING, for the health report. Throws, because a health check wants the reason. */
export async function check(): Promise<void> {
  if (!cacheEnabled) throw new Error("No REDIS_URL is set");
  const connection = await ready();
  if (!connection) throw new Error("Redis is not reachable");
  const reply = await withTimeout(connection.ping(), env.REDIS_COMMAND_TIMEOUT_MS);
  if (reply === null) throw new Error("Redis did not answer PING in time");
}

export function cacheStats(): CacheStats {
  return { ...stats };
}

/** Close on shutdown, so the process is not held open by an idle socket. */
export async function closeCache(): Promise<void> {
  if (!client) return;
  const open = client;
  client = null;
  try {
    await open.close();
  } catch {
    // Shutting down; a cache that will not close cleanly is not worth a log line.
  }
}

/** Test-only: zero the counters between cases. */
export function __resetCacheStats(): void {
  stats.hits = 0;
  stats.misses = 0;
  stats.writes = 0;
  stats.errors = 0;
}
