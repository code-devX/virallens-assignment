import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { pool } from "./pool.js";

/**
 * Forward-only SQL migrations, applied inside one advisory lock so that
 * several API replicas booting together cannot race.
 *
 * Each file's SHA-256 is recorded. Editing an applied migration is rejected:
 * on a shared database that silently diverges schema from code.
 */

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);

/** 64-bit key for pg_advisory_lock — arbitrary but fixed. */
const LOCK_KEY = 8_273_461_028_374_610n;

interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

/**
 * The embedding dimension is a schema decision but it is configured at
 * runtime, so migrations may reference it. Only this allow-list is
 * substituted, and the value is validated as an integer by `env`.
 */
function substitute(sql: string): string {
  return sql.replace(/\$\{EMBEDDING_DIM\}/g, String(env.EMBEDDING_DIM));
}

async function loadMigrations(): Promise<Migration[]> {
  const entries = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b, "en"));

  return Promise.all(
    entries.map(async (name) => {
      const raw = await readFile(path.join(MIGRATIONS_DIR, name), "utf8");
      const sql = substitute(raw);
      return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

export async function runMigrations(): Promise<{ applied: string[] }> {
  const migrations = await loadMigrations();
  const client = await pool.connect();
  const applied: string[] = [];

  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY.toString()]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name        text PRIMARY KEY,
        checksum    text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now(),
        duration_ms integer NOT NULL
      )
    `);

    const { rows } = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM schema_migrations",
    );
    const seen = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const migration of migrations) {
      const existing = seen.get(migration.name);
      if (existing) {
        if (existing !== migration.checksum) {
          throw new Error(
            `Migration ${migration.name} was modified after it was applied. ` +
              "Applied migrations are immutable — add a new migration instead. " +
              (migration.name === "0002_chunks.sql"
                ? "If you changed EMBEDDING_DIM, the embeddings must be rebuilt: " +
                  "start from an empty database or write a migration that re-indexes."
                : ""),
          );
        }
        continue;
      }

      const started = performance.now();
      // Each migration is one transaction: it applies completely or not at all.
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO schema_migrations (name, checksum, duration_ms) VALUES ($1, $2, $3)",
          [migration.name, migration.checksum, Math.round(performance.now() - started)],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }
      applied.push(migration.name);
      logger.info(
        { migration: migration.name, durationMs: Math.round(performance.now() - started) },
        "migration applied",
      );
    }

    if (applied.length === 0) logger.debug({ count: migrations.length }, "schema up to date");
    return { applied };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY.toString()]).catch(() => {});
    client.release();
  }
}
