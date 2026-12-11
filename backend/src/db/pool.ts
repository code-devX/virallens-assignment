import pg from "pg";
import { env } from "../env.js";
import { logger } from "../logger.js";

/**
 * `pg` returns BIGINT as a string to avoid silent precision loss. Every bigint
 * column here is a count or a byte size well inside Number.MAX_SAFE_INTEGER,
 * so parse them to numbers and keep the DTOs honest.
 */
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));
// NUMERIC — only used for scores.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number.parseFloat(v));

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DATABASE_POOL_MAX,
  ssl: env.DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  // Keep one slow query from pinning a connection forever.
  statement_timeout: 30_000,
  application_name: "docchat-api",
});

pool.on("error", (error) => {
  // An idle client died (e.g. database restart). `pg` replaces it; just record it.
  logger.error({ err: error }, "idle postgres client error");
});

export type Queryable = Pick<pg.PoolClient, "query">;

/** Run `fn` inside a transaction, rolling back on any throw. */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      logger.error({ err: rollbackError }, "rollback failed");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function pingDatabase(): Promise<number> {
  const started = performance.now();
  await pool.query("SELECT 1");
  return Math.round(performance.now() - started);
}

export async function closePool(): Promise<void> {
  await pool.end();
}
