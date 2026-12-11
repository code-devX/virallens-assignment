import type { VersionStatus } from "../../contract/index.js";
import type { Queryable } from "../../db/pool.js";
import { pool, withTransaction } from "../../db/pool.js";
import { fromVectorLiteral, toVectorLiteral } from "../../db/vector.js";

/**
 * Data access for documents, versions and chunks.
 *
 * Every function here takes `userId` and puts it in the WHERE clause, even
 * when the row id is already a UUID that would be hard to guess. Tenant
 * isolation is an invariant of this file: if a query in here has no
 * `user_id = $n`, that is a bug.
 */

export interface DocumentRow {
  id: string;
  user_id: string;
  title: string;
  slug: string;
  created_at: Date;
  updated_at: Date;
}

export interface VersionRow {
  id: string;
  document_id: string;
  user_id: string;
  version_no: number;
  filename: string;
  mime_type: string;
  byte_size: number;
  storage_key: string;
  status: VersionStatus;
  is_active: boolean;
  page_count: number | null;
  char_count: number | null;
  chunk_count: number | null;
  error: string | null;
  created_at: Date;
  ready_at: Date | null;
  superseded_at: Date | null;
}

/** Column list for `document_versions v`. */
const V_COLS = [
  "v.id",
  "v.document_id",
  "v.user_id",
  "v.version_no",
  "v.filename",
  "v.mime_type",
  "v.byte_size",
  "v.storage_key",
  "v.status",
  "v.is_active",
  "v.page_count",
  "v.char_count",
  "v.chunk_count",
  "v.error",
  "v.created_at",
  "v.ready_at",
  "v.superseded_at",
].join(", ");

/** Same list without the alias, for RETURNING clauses. */
const V_COLS_BARE = V_COLS.split(", ")
  .map((c) => c.slice(2))
  .join(", ");

export class DocumentNotFound extends Error {
  constructor() {
    super("document not found");
    this.name = "DocumentNotFound";
  }
}

/* ── uploads ───────────────────────────────────────────────────────────────── */

/**
 * Create the version row for an upload, reusing the existing document when the
 * user already has one with this slug.
 *
 * It does not queue ingestion. The caller queues the job only after the bytes
 * are stored: a job committed here could be claimed by a worker before the
 * file exists, and would fail permanently on a read that was merely early.
 *
 * This is the "I often upload a newer version" path: the same title means a
 * new version of the same document, never a second document that competes
 * with it in retrieval.
 */
export async function createUploadVersion(input: {
  userId: string;
  documentId: string | null;
  title: string;
  slug: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  checksum: Buffer;
  storageKeyFor: (versionId: string) => string;
}): Promise<{ document: DocumentRow; version: VersionRow; isNewDocument: boolean }> {
  return withTransaction(async (client) => {
    let document: DocumentRow;
    let isNewDocument = false;

    if (input.documentId) {
      const existing = await client.query<DocumentRow>(
        `SELECT id, user_id, title, slug, created_at, updated_at
           FROM documents
          WHERE id = $1 AND user_id = $2
          FOR UPDATE`,
        [input.documentId, input.userId],
      );
      const row = existing.rows[0];
      if (!row) throw new DocumentNotFound();
      document = row;
    } else {
      // ON CONFLICT takes the row lock for us, so two concurrent uploads of
      // the same title cannot both allocate version 1. `xmax = 0` is the
      // standard way to tell an INSERT from an UPDATE in an upsert.
      const upserted = await client.query<DocumentRow & { inserted: boolean }>(
        `INSERT INTO documents (user_id, title, slug)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, slug) DO UPDATE SET updated_at = now()
         RETURNING id, user_id, title, slug, created_at, updated_at, (xmax = 0) AS inserted`,
        [input.userId, input.title, input.slug],
      );
      const row = upserted.rows[0] as DocumentRow & { inserted: boolean };
      document = row;
      isNewDocument = row.inserted;
    }

    const idResult = await client.query<{ id: string }>("SELECT gen_random_uuid() AS id");
    const versionId = (idResult.rows[0] as { id: string }).id;

    const inserted = await client.query<VersionRow>(
      `INSERT INTO document_versions
         (id, document_id, user_id, version_no, filename, mime_type, byte_size,
          checksum_sha256, storage_key, status)
       VALUES (
         $1, $2, $3,
         (SELECT coalesce(max(version_no), 0) + 1
            FROM document_versions WHERE document_id = $2),
         $4, $5, $6, $7, $8, 'pending'
       )
       RETURNING ${V_COLS_BARE}`,
      [
        versionId,
        document.id,
        input.userId,
        input.filename,
        input.mimeType,
        input.byteSize,
        input.checksum,
        input.storageKeyFor(versionId),
      ],
    );
    const version = inserted.rows[0] as VersionRow;

    return { document, version, isNewDocument };
  });
}

/**
 * Queue a version for ingestion. Returns false, and changes nothing, when a job
 * for it is already queued or running.
 *
 * The conflict check lives in the statement rather than in a read beforehand:
 * two reprocess clicks racing each other both pass a "not running" read, but
 * only one of them can win this upsert's WHERE clause.
 *
 * `restore` marks an explicit rollback, which may replace a newer active
 * version; an upload never may. See `publishVersion`.
 */
export async function enqueueIngest(
  input: { versionId: string; userId: string; restore: boolean },
  db: Queryable = pool,
): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ingest_jobs (version_id, user_id, status, run_after, restore)
     VALUES ($1, $2, 'queued', now(), $3)
     ON CONFLICT (version_id) DO UPDATE
       SET status = 'queued', attempts = 0, run_after = now(), restore = EXCLUDED.restore,
           locked_at = NULL, locked_by = NULL, last_error = NULL
     WHERE ingest_jobs.status NOT IN ('queued', 'running')
     RETURNING id`,
    [input.versionId, input.userId, input.restore],
  );
  return rows.length > 0;
}

/** Make every character of `text` match itself in a LIKE pattern. */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

/* ── reads ─────────────────────────────────────────────────────────────────── */

export interface DocumentListRow extends DocumentRow {
  version_count: number;
  /** Active version if there is one, else the newest version. */
  latest: VersionRow | null;
  /** Newest version that is not answering yet: being read, or failed. */
  incoming: VersionRow | null;
}

export async function listDocuments(
  input: {
    userId: string;
    limit: number;
    cursor?: { updatedAt: Date; id: string } | undefined;
    q?: string | undefined;
  },
  db: Queryable = pool,
): Promise<DocumentListRow[]> {
  const values: unknown[] = [input.userId, input.limit];
  let where = "d.user_id = $1";

  if (input.q) {
    // A substring match, so the user's text is a literal: `%` and `_` in a
    // title search mean a percent sign and an underscore, not wildcards.
    values.push(`%${escapeLikePattern(input.q)}%`);
    where += ` AND d.title ILIKE $${values.length} ESCAPE '\\'`;
  }
  if (input.cursor) {
    values.push(input.cursor.updatedAt, input.cursor.id);
    where +=
      ` AND (d.updated_at, d.id) < ` +
      `($${values.length - 1}::timestamptz, $${values.length}::uuid)`;
  }

  const { rows } = await db.query<DocumentListRow>(
    `SELECT d.id, d.user_id, d.title, d.slug, d.created_at, d.updated_at,
            (SELECT count(*)::int FROM document_versions dv WHERE dv.document_id = d.id)
              AS version_count,
            (SELECT to_jsonb(x) FROM (
               SELECT ${V_COLS}
                 FROM document_versions v
                WHERE v.document_id = d.id
                ORDER BY v.is_active DESC, v.version_no DESC
                LIMIT 1
             ) x) AS latest,
            (SELECT to_jsonb(x) FROM (
               SELECT ${V_COLS}
                 FROM document_versions v
                WHERE v.document_id = d.id
                  AND v.status IN ('pending', 'processing', 'failed')
                  -- Newer than whatever is answering, so a version that
                  -- failed long ago stops being reported once a later one
                  -- takes over.
                  AND v.version_no > COALESCE(
                        (SELECT a.version_no FROM document_versions a
                          WHERE a.document_id = d.id AND a.is_active), 0)
                ORDER BY v.version_no DESC
                LIMIT 1
             ) x) AS incoming
       FROM documents d
      WHERE ${where}
      ORDER BY d.updated_at DESC, d.id DESC
      LIMIT $2`,
    values,
  );
  return rows;
}

export async function getDocumentWithVersions(
  userId: string,
  documentId: string,
  db: Queryable = pool,
): Promise<{ document: DocumentRow; versions: VersionRow[] } | null> {
  const documentResult = await db.query<DocumentRow>(
    `SELECT id, user_id, title, slug, created_at, updated_at
       FROM documents WHERE id = $1 AND user_id = $2`,
    [documentId, userId],
  );
  const document = documentResult.rows[0];
  if (!document) return null;

  const versions = await db.query<VersionRow>(
    `SELECT ${V_COLS}
       FROM document_versions v
      WHERE v.document_id = $1 AND v.user_id = $2
      ORDER BY v.version_no DESC`,
    [documentId, userId],
  );
  return { document, versions: versions.rows };
}

export async function getVersion(
  userId: string,
  versionId: string,
  db: Queryable = pool,
): Promise<VersionRow | null> {
  const { rows } = await db.query<VersionRow>(
    `SELECT ${V_COLS} FROM document_versions v WHERE v.id = $1 AND v.user_id = $2`,
    [versionId, userId],
  );
  return rows[0] ?? null;
}

/** Unscoped by design: used by the ingestion worker, which owns the job row. */
export async function getVersionForWorker(
  versionId: string,
  db: Queryable = pool,
): Promise<VersionRow | null> {
  const { rows } = await db.query<VersionRow>(
    `SELECT ${V_COLS} FROM document_versions v WHERE v.id = $1`,
    [versionId],
  );
  return rows[0] ?? null;
}

export async function renameDocument(
  userId: string,
  documentId: string,
  title: string,
  slug: string,
  db: Queryable = pool,
): Promise<DocumentRow | null> {
  const { rows } = await db.query<DocumentRow>(
    `UPDATE documents SET title = $3, slug = $4
      WHERE id = $1 AND user_id = $2
      RETURNING id, user_id, title, slug, created_at, updated_at`,
    [documentId, userId, title, slug],
  );
  return rows[0] ?? null;
}

/* ── ingestion writes ──────────────────────────────────────────────────────── */

/**
 * Show a version as processing. The active version is left alone: its status
 * stays `ready` so it keeps answering questions while it is re-ingested, and
 * the swap happens atomically in `publishVersion`.
 */
export async function markVersionProcessing(
  versionId: string,
  db: Queryable = pool,
): Promise<void> {
  await db.query(
    `UPDATE document_versions
        SET status = 'processing', error = NULL
      WHERE id = $1 AND NOT is_active`,
    [versionId],
  );
}

/**
 * Record an ingestion failure.
 *
 * A failed *reprocess* of the active version must not take the document out of
 * retrieval: the chunks it already has are still correct. So the active
 * version keeps its status and only gains the error message; any other version
 * becomes `failed`. `is_active` is never written here — only `publishVersion`
 * and deletion change which version is live.
 */
export async function markVersionFailed(
  versionId: string,
  message: string,
  db: Queryable = pool,
): Promise<void> {
  await db.query(
    `UPDATE document_versions
        SET status = CASE WHEN is_active THEN status ELSE 'failed'::version_status END,
            error = $2
      WHERE id = $1`,
    [versionId, message.slice(0, 500)],
  );
}

export interface PublishResult {
  /** False when the version was deleted, or a newer version is already live. */
  published: boolean;
  supersededVersionIds: string[];
  chunkCount: number;
}

export interface ChunkToInsert {
  ordinal: number;
  kind: "prose" | "table";
  headingPath: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  content: string;
  contentTokens: number;
  embedding: number[];
}

/**
 * Replace a version's chunks and make it the one retrievable version of its
 * document, atomically.
 *
 * The ordering matters and is the whole point of this function:
 *
 *   1. clear this version's old chunks (so a reprocess is idempotent),
 *   2. insert the new ones,
 *   3. demote the previously active version and *delete its chunks*,
 *   4. promote this version.
 *
 * Because it is one transaction, there is no window in which a query could see
 * both versions, or neither. Step 3 deleting the old chunks is deliberate:
 * "I can't have answers coming from the old one" is then true by construction
 * rather than by a filter somebody has to remember to write. The superseded
 * version's row and its original file stay, so its history is intact and it
 * can be reprocessed to roll back.
 *
 * Versions can finish out of order (a shorter file, a retry, two workers). The
 * document row is locked first, so concurrent publishes of one document
 * serialise, and an upload whose document already has a *newer* active
 * version is recorded as superseded instead of published. Only an explicit
 * rollback (`restore`) may replace a newer version.
 */
export async function publishVersion(input: {
  versionId: string;
  documentId: string;
  userId: string;
  chunks: readonly ChunkToInsert[];
  embeddingModel: string;
  pageCount: number | null;
  charCount: number;
  restore: boolean;
}): Promise<PublishResult> {
  return withTransaction(async (client) => {
    // Lock the document and this version. Publishes of one document then run
    // one at a time, and deletion (which takes the same locks) cannot remove
    // either row halfway through.
    const locked = await client.query(
      `SELECT 1
         FROM documents d
         JOIN document_versions v ON v.document_id = d.id
        WHERE d.id = $1 AND d.user_id = $2 AND v.id = $3
          FOR UPDATE`,
      [input.documentId, input.userId, input.versionId],
    );
    // Deleted while it was being processed. Deletion wins; nothing to publish.
    if (locked.rowCount === 0) return { published: false, supersededVersionIds: [], chunkCount: 0 };

    if (!input.restore) {
      const newer = await client.query(
        `SELECT 1
           FROM document_versions active
           JOIN document_versions self ON self.id = $3
          WHERE active.document_id = $1 AND active.user_id = $2 AND active.is_active
            AND active.version_no > self.version_no`,
        [input.documentId, input.userId, input.versionId],
      );
      if ((newer.rowCount ?? 0) > 0) {
        await client.query(`DELETE FROM chunks WHERE version_id = $1`, [input.versionId]);
        await client.query(
          `UPDATE document_versions
              SET status = 'superseded', superseded_at = now(), error = NULL,
                  page_count = $2, char_count = $3, chunk_count = 0
            WHERE id = $1 AND NOT is_active`,
          [input.versionId, input.pageCount, input.charCount],
        );
        return { published: false, supersededVersionIds: [], chunkCount: 0 };
      }
    }

    await client.query(`DELETE FROM chunks WHERE version_id = $1`, [input.versionId]);

    for (const batch of batched(input.chunks, 100)) {
      const values: unknown[] = [];
      const tuples: string[] = [];
      for (const chunk of batch) {
        const base = values.length;
        values.push(
          input.versionId,
          input.documentId,
          input.userId,
          chunk.ordinal,
          chunk.kind,
          chunk.headingPath,
          chunk.pageFrom,
          chunk.pageTo,
          chunk.content,
          chunk.contentTokens,
          toVectorLiteral(chunk.embedding),
          input.embeddingModel,
        );
        tuples.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::chunk_kind,` +
            ` $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10},` +
            ` $${base + 11}::vector, $${base + 12})`,
        );
      }
      await client.query(
        `INSERT INTO chunks
           (version_id, document_id, user_id, ordinal, kind, heading_path,
            page_from, page_to, content, content_tokens, embedding, embedding_model)
         VALUES ${tuples.join(", ")}`,
        values,
      );
    }

    // Demote whatever was active (anything but this version).
    const demoted = await client.query<{ id: string }>(
      `UPDATE document_versions
          SET is_active = false, status = 'superseded', superseded_at = now()
        WHERE document_id = $1 AND user_id = $2 AND id <> $3 AND is_active
        RETURNING id`,
      [input.documentId, input.userId, input.versionId],
    );
    const supersededVersionIds = demoted.rows.map((r) => r.id);

    if (supersededVersionIds.length > 0) {
      await client.query(`DELETE FROM chunks WHERE version_id = ANY($1::uuid[])`, [
        supersededVersionIds,
      ]);
    }

    await client.query(
      `UPDATE document_versions
          SET status = 'ready', is_active = true, ready_at = now(), error = NULL,
              page_count = $2, char_count = $3, chunk_count = $4,
              embedding_model = $5, superseded_at = NULL
        WHERE id = $1`,
      [
        input.versionId,
        input.pageCount,
        input.charCount,
        input.chunks.length,
        input.embeddingModel,
      ],
    );

    return { published: true, supersededVersionIds, chunkCount: input.chunks.length };
  });
}

/* ── deletion ──────────────────────────────────────────────────────────────── */

export interface DeletionReceipt {
  documentIds: string[];
  versionIds: string[];
  storageKeys: string[];
  chunksDeleted: number;
  /** Past answers whose quoted passages came from what was deleted. */
  answersRedacted: number;
}

/** What a redacted answer reads as. Stored, so every client shows the same. */
export const REDACTED_ANSWER =
  "This answer was removed because a document it quoted has been deleted.";

/**
 * Strip deleted content out of chat history, in the deleting transaction.
 *
 * An assistant message stores the passages it was shown (`sources`), the
 * markers it resolved (`citations`), and an answer written from them. Deleting
 * the chunks alone would leave all three behind, so "deleted means gone" would
 * be true of the index and false of the transcript. The user's own questions
 * are their words, not the document's, and stay.
 *
 * `match` is one JSONB containment pattern; the messages_user_idx index keeps
 * the scan to this user's messages.
 */
async function redactAnswersQuoting(
  client: Queryable,
  userId: string,
  match: { documentId: string; versionNo?: number },
): Promise<number> {
  const pattern = JSON.stringify([match]);
  const { rowCount } = await client.query(
    `UPDATE messages
        SET content = $3, sources = '[]'::jsonb, citations = '[]'::jsonb,
            matches = '[]'::jsonb,
            rewritten_query = NULL, no_answer_reason = 'source_deleted'
      WHERE user_id = $1 AND role = 'assistant'
        AND (sources @> $2::jsonb OR citations @> $2::jsonb)`,
    [userId, pattern, REDACTED_ANSWER],
  );
  return rowCount ?? 0;
}

/**
 * The passages and embeddings of a document's currently-active version.
 *
 * Used to avoid re-embedding text that has not changed. "I often upload a newer
 * version of a document" is one of this product's stated requirements, and a
 * new version of a long contract is usually the old one with a few clauses
 * edited — so most of its chunks are byte-identical to chunks whose embedding
 * is already stored. Computing them again is a paid API call per chunk and a
 * proportional wait, for a vector the database is already holding.
 *
 * Scoped to the embedding model that produced the vectors, not just to the
 * text. A vector only has meaning relative to its own model, so reusing one
 * across a provider change would store a vector that does not represent its
 * text — fast, wrong, and completely silent, because the row still has the
 * right width and the right content. Width alone is not the guard: two
 * different models commonly share a dimension.
 *
 * Tenant-scoped like every other read here. `embedding::text` renders
 * pgvector's own format, which `fromVectorLiteral` parses back.
 */
export async function loadActiveVersionEmbeddings(
  input: { userId: string; documentId: string; embeddingModel: string },
  db: Queryable = pool,
): Promise<Array<{ content: string; embedding: number[] }>> {
  const { rows } = await db.query<{ content: string; embedding: string }>(
    `SELECT c.content, c.embedding::text AS embedding
       FROM chunks c
       JOIN document_versions v ON v.id = c.version_id
      WHERE c.user_id = $1
        AND c.document_id = $2
        AND c.embedding_model = $3
        AND v.is_active
        AND v.status = 'ready'
      ORDER BY c.ordinal`,
    [input.userId, input.documentId, input.embeddingModel],
  );

  const out: Array<{ content: string; embedding: number[] }> = [];
  for (const row of rows) {
    try {
      out.push({ content: row.content, embedding: fromVectorLiteral(row.embedding) });
    } catch {
      // A stored vector of the wrong width means the embedding model changed
      // without a re-index. Skipping it degrades to recomputing, which is
      // correct and slow, rather than reusing a vector from another model,
      // which would be fast and wrong.
      continue;
    }
  }
  return out;
}

/**
 * Delete a document outright: rows, embeddings and the list of files to unlink.
 *
 * `chunks` and `document_versions` cascade from `documents`, so one DELETE
 * removes the index too — there is no path where a deleted document's text
 * stays searchable. Returning the storage keys lets the caller unlink the
 * bytes; the count is for the audit record.
 */
export async function deleteDocument(
  userId: string,
  documentId: string,
): Promise<DeletionReceipt | null> {
  return withTransaction(async (client) => {
    const owned = await client.query<{ id: string }>(
      `SELECT id FROM documents WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [documentId, userId],
    );
    if (!owned.rows[0]) return null;

    const versions = await client.query<{ id: string; storage_key: string }>(
      `SELECT id, storage_key FROM document_versions WHERE document_id = $1 AND user_id = $2`,
      [documentId, userId],
    );
    const chunks = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM chunks WHERE document_id = $1 AND user_id = $2`,
      [documentId, userId],
    );

    const answersRedacted = await redactAnswersQuoting(client, userId, { documentId });
    await client.query(`DELETE FROM documents WHERE id = $1 AND user_id = $2`, [
      documentId,
      userId,
    ]);

    return {
      documentIds: [documentId],
      versionIds: versions.rows.map((r) => r.id),
      storageKeys: versions.rows.map((r) => r.storage_key),
      chunksDeleted: chunks.rows[0]?.count ?? 0,
      answersRedacted,
    };
  });
}

/** Delete one non-active version (history cleanup). */
export async function deleteVersion(
  userId: string,
  versionId: string,
): Promise<{ receipt: DeletionReceipt; wasActive: boolean } | null> {
  return withTransaction(async (client) => {
    // Document row first, then the version: the same order `publishVersion`
    // locks in, so the two cannot deadlock, and a version cannot be published
    // while it is being deleted.
    const found = await client.query<{
      id: string;
      document_id: string;
      version_no: number;
      storage_key: string;
      is_active: boolean;
    }>(
      `SELECT v.id, v.document_id, v.version_no, v.storage_key, v.is_active
         FROM documents d
         JOIN document_versions v ON v.document_id = d.id
        WHERE v.id = $1 AND v.user_id = $2 AND d.user_id = $2
          FOR UPDATE`,
      [versionId, userId],
    );
    const version = found.rows[0];
    if (!version) return null;
    if (version.is_active) {
      return {
        wasActive: true,
        receipt: {
          documentIds: [],
          versionIds: [],
          storageKeys: [],
          chunksDeleted: 0,
          answersRedacted: 0,
        },
      };
    }

    const chunks = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM chunks WHERE version_id = $1`,
      [versionId],
    );
    const answersRedacted = await redactAnswersQuoting(client, userId, {
      documentId: version.document_id,
      versionNo: version.version_no,
    });
    await client.query(`DELETE FROM document_versions WHERE id = $1 AND user_id = $2`, [
      versionId,
      userId,
    ]);

    return {
      wasActive: false,
      receipt: {
        documentIds: [],
        versionIds: [versionId],
        storageKeys: [version.storage_key],
        chunksDeleted: chunks.rows[0]?.count ?? 0,
        answersRedacted,
      },
    };
  });
}

/**
 * Everything the user owns: documents and conversations. Used by "delete my
 * data". Conversations go too, because their answers quote the documents and
 * their questions are the user's own content.
 */
export async function deleteAllUserContent(
  userId: string,
): Promise<DeletionReceipt & { conversationsDeleted: number }> {
  return withTransaction(async (client) => {
    const versions = await client.query<{ id: string; storage_key: string; document_id: string }>(
      `SELECT id, storage_key, document_id FROM document_versions WHERE user_id = $1`,
      [userId],
    );
    const chunks = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM chunks WHERE user_id = $1`,
      [userId],
    );
    const conversations = await client.query(`DELETE FROM conversations WHERE user_id = $1`, [
      userId,
    ]);
    await client.query(`DELETE FROM documents WHERE user_id = $1`, [userId]);

    return {
      documentIds: [...new Set(versions.rows.map((r) => r.document_id))],
      versionIds: versions.rows.map((r) => r.id),
      storageKeys: versions.rows.map((r) => r.storage_key),
      chunksDeleted: chunks.rows[0]?.count ?? 0,
      answersRedacted: 0,
      conversationsDeleted: conversations.rowCount ?? 0,
    };
  });
}

export async function countReadyDocuments(
  userId: string,
  db: Queryable = pool,
): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM document_versions
      WHERE user_id = $1 AND is_active AND status = 'ready'`,
    [userId],
  );
  return rows[0]?.count ?? 0;
}

function* batched<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}
