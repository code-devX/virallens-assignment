import { pool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { ensureStorageReady } from "../../src/modules/documents/storage.js";
import { ingestVersion } from "../../src/modules/ingestion/pipeline.js";
import { uploadDocument } from "../../src/modules/documents/document.service.js";
import { signup } from "../../src/modules/auth/auth.service.js";

/**
 * Integration-test harness.
 *
 * These tests need a real Postgres with pgvector, because the things they
 * check are database guarantees — a cascade, a partial unique index, a
 * tenant-scoped WHERE clause — and a mocked client would only prove the mock
 * agrees with itself.
 *
 * They skip themselves when DATABASE_URL_TEST is not set, so `npm test` works
 * on a laptop with no database. Start one with:
 *
 *   docker run --rm -p 55432:5432 -e POSTGRES_PASSWORD=test \
 *     -e POSTGRES_DB=docchat_test -e POSTGRES_USER=test pgvector/pgvector:pg16
 *   export DATABASE_URL_TEST=postgres://test:test@localhost:55432/docchat_test
 */
export const databaseAvailable = Boolean(process.env.DATABASE_URL_TEST);

let prepared = false;

export async function prepareDatabase(): Promise<void> {
  if (prepared) return;
  await runMigrations();
  await ensureStorageReady();
  prepared = true;
}

/** Wipe every table. `users` cascades to everything owned by a user. */
export async function truncateAll(): Promise<void> {
  await pool.query("TRUNCATE users, audit_log RESTART IDENTITY CASCADE");
}

let userCounter = 0;

/** Every test user's password, so a test can re-confirm it. */
export const TEST_PASSWORD = "integration-test-password";

export async function createUser(): Promise<{ id: string; email: string }> {
  userCounter += 1;
  const email = `user${userCounter}.${Date.now()}@example.test`;
  const session = await signup(
    { email, password: TEST_PASSWORD },
    { userAgent: "vitest", ip: null },
  );
  return { id: session.user.id, email: session.user.email };
}

/**
 * Upload a text document and run ingestion synchronously, so a test can
 * assert on the indexed result without racing the background worker.
 */
export async function uploadAndIngest(input: {
  userId: string;
  filename: string;
  content: string;
  documentId?: string;
  title?: string;
}): Promise<{
  documentId: string;
  versionId: string;
  chunkCount: number;
  reusedEmbeddings: number;
}> {
  const result = await uploadDocument({
    userId: input.userId,
    filename: input.filename,
    bytes: Buffer.from(input.content, "utf8"),
    ...(input.documentId ? { documentId: input.documentId } : {}),
    ...(input.title ? { title: input.title } : {}),
  });
  const outcome = await ingestVersion(result.version.id, { restore: false });
  // Close the upload's job as the worker would, so the version's queue state
  // matches a processed upload (and a later reprocess is not refused).
  await pool.query(`UPDATE ingest_jobs SET status = 'done' WHERE version_id = $1`, [
    result.version.id,
  ]);
  return {
    documentId: result.document.id,
    versionId: result.version.id,
    chunkCount: outcome.chunkCount,
    reusedEmbeddings: outcome.reusedEmbeddings,
  };
}

export async function countChunks(where: {
  userId?: string;
  versionId?: string;
  documentId?: string;
}): Promise<number> {
  const clauses: string[] = [];
  const values: unknown[] = [];
  for (const [column, value] of Object.entries({
    user_id: where.userId,
    version_id: where.versionId,
    document_id: where.documentId,
  })) {
    if (value === undefined) continue;
    values.push(value);
    clauses.push(`${column} = $${values.length}`);
  }
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM chunks${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""}`,
    values,
  );
  return rows[0]?.count ?? 0;
}

/** The handbook used by most tests. Markdown, so structure is predictable. */
export const HANDBOOK_V1 = `# Employee Handbook

## Leave

### Parental leave

Eligible employees receive 18 weeks of paid parental leave. The entitlement begins on the date of birth or placement.

### Annual leave

Employees accrue 25 days of annual leave per calendar year.

## Expenses

Expense claims must be submitted within 30 days. The approval threshold is 500 GBP.

| Category | Limit | Approver |
| --- | --- | --- |
| Travel | 2000 | Line manager |
| Equipment | 1200 | Department head |
`;

/** Same document, later revision: the parental-leave figure changed. */
export const HANDBOOK_V2 = `# Employee Handbook

## Leave

### Parental leave

Eligible employees receive 26 weeks of paid parental leave. The entitlement begins on the date of birth or placement.

### Annual leave

Employees accrue 30 days of annual leave per calendar year.

## Expenses

Expense claims must be submitted within 14 days. The approval threshold is 750 GBP.
`;

/** A third revision, for out-of-order publishing: parental leave changed again. */
export const HANDBOOK_V3 = `# Employee Handbook

## Leave

### Parental leave

Eligible employees receive 52 weeks of paid parental leave. The entitlement begins on the date of birth or placement.
`;

export const FIRE_POLICY = `# Fire Safety Policy

## Assembly

The fire assembly point is the north car park. Wardens sweep each floor before leaving.
`;
