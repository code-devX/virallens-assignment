import type { Queryable } from "../../db/pool.js";
import { pool } from "../../db/pool.js";
import { toVectorLiteral } from "../../db/vector.js";

/**
 * The two candidate generators and the hydration query.
 *
 * Every statement here carries three non-negotiable predicates:
 *
 *   c.user_id = $userId      — tenant isolation
 *   v.is_active              — only the current version of each document
 *   v.status = 'ready'       — never a half-processed one
 *
 * They are repeated in each query rather than hidden in a view, because this
 * is the file a reviewer should be able to read to confirm that the privacy
 * and versioning promises hold. A view would make the predicates invisible at
 * the call site.
 */

export interface CandidateRow {
  id: string;
  /**
   * Which document this passage belongs to.
   *
   * Selected here rather than looked up afterwards because the per-document
   * match list covers every admissible candidate, not just the few that
   * survive diversification — a second query for those would be a round trip
   * for a column already on the row being read.
   */
  document_id: string;
  /** Cosine similarity in [0,1] for vector hits, ts_rank_cd for lexical ones. */
  score: number;
}

export interface ChunkDetailRow {
  id: string;
  document_id: string;
  version_id: string;
  ordinal: number;
  kind: "prose" | "table";
  heading_path: string | null;
  page_from: number | null;
  page_to: number | null;
  content: string;
  document_title: string;
  version_no: number;
}

interface ScopeParams {
  userId: string;
  documentIds?: readonly string[] | undefined;
}

/** Shared tail of both candidate queries. Returns SQL plus the next index. */
function scopeClause(scope: ScopeParams, values: unknown[]): string {
  values.push(scope.userId);
  let sql = `c.user_id = $${values.length} AND v.is_active AND v.status = 'ready'`;
  if (scope.documentIds && scope.documentIds.length > 0) {
    values.push([...scope.documentIds]);
    sql += ` AND c.document_id = ANY($${values.length}::uuid[])`;
  }
  return sql;
}

export interface CorpusState {
  /** Digest of the searchable corpus. Changes whenever anything searchable does. */
  fingerprint: string;
  /** Documents currently answering within the scope. */
  documents: number;
}

/**
 * A digest of exactly what this search can see.
 *
 * This is the cache's invalidation mechanism, so what goes into it decides
 * what can go stale. Each live version's id and title are included:
 *
 *   - a replacement publishes a new version row with a new id, and the old
 *     one stops being active, so the digest changes;
 *   - a deletion removes the row, so the digest changes;
 *   - a retried version only becomes active on success, so it enters the
 *     digest at the moment it starts answering and not before;
 *   - a rename changes no passage, but it does change what an answer calls
 *     its source, so the title is in here too.
 *
 * An active, ready version's passages are immutable — `retryVersion` refuses
 * a version that is active — so an id in this digest denotes one fixed set of
 * passages. That is what makes a cached ranking safe to reuse.
 *
 * Deliberately not cached itself: it is the thing that detects change, and a
 * cached detector detects nothing. One indexed aggregate, a few milliseconds.
 */
export async function corpusState(
  scope: ScopeParams,
  db: Queryable = pool,
): Promise<CorpusState> {
  const values: unknown[] = [scope.userId];
  let where = `v.user_id = $1 AND v.is_active AND v.status = 'ready'`;
  if (scope.documentIds && scope.documentIds.length > 0) {
    values.push([...scope.documentIds]);
    where += ` AND v.document_id = ANY($${values.length}::uuid[])`;
  }

  const { rows } = await db.query<{ fingerprint: string | null; documents: number }>(
    // Ordered by id, so the digest is a property of the set and not of the
    // order the planner happened to return rows in. An empty corpus yields
    // the digest of the empty string rather than null, so a user with no
    // documents still has one stable fingerprint.
    `SELECT md5(coalesce(string_agg(v.id::text || ':' || d.title, chr(10) ORDER BY v.id), '')) AS fingerprint,
            count(*)::int AS documents
       FROM document_versions v
       JOIN documents d ON d.id = v.document_id
      WHERE ${where}`,
    values,
  );

  const row = rows[0];
  return { fingerprint: row?.fingerprint ?? "", documents: row?.documents ?? 0 };
}

/** Nearest neighbours by cosine distance over the HNSW index. */
export async function vectorCandidates(
  input: ScopeParams & { embedding: readonly number[]; limit: number },
  db: Queryable = pool,
): Promise<CandidateRow[]> {
  const values: unknown[] = [];
  values.push(toVectorLiteral(input.embedding));
  const vectorParam = `$${values.length}::vector`;
  const where = scopeClause(input, values);
  values.push(input.limit);

  const { rows } = await db.query<CandidateRow>(
    `SELECT c.id,
            c.document_id,
            -- pgvector's <=> is cosine *distance*; invert for similarity.
            (1 - (c.embedding <=> ${vectorParam}))::float8 AS score
       FROM chunks c
       JOIN document_versions v ON v.id = c.version_id
      WHERE ${where}
      ORDER BY c.embedding <=> ${vectorParam}
      LIMIT $${values.length}`,
    values,
  );
  return rows;
}

/**
 * Lexical candidates.
 *
 * `plainto_tsquery` parses the question as plain words: it stems, drops
 * stopwords, never throws on punctuation (`to_tsquery` does), and gives no
 * character in the question an operator meaning. That last property matters:
 * `websearch_to_tsquery` reads " -rent" as an exclusion, and once the query is
 * relaxed to OR below, `period | !rent` matches every passage that does not
 * mention rent. A question is not a search expression.
 *
 * But it joins the terms with AND, and that is wrong for candidate
 * generation. Asked "what is the equipment spending limit and who approves
 * it", the AND query requires every one of equipment/spending/limit/approves
 * in a single passage; a handbook that says "Equipment | 1200 | Department
 * head" has no "spending" in it and matches nothing, so a question the
 * document plainly answers comes back empty.
 *
 * So the parsed query's connectives are relaxed to OR by rewriting its text
 * form, which keeps Postgres's own stemming and stopword removal. It cannot be
 * injected through: it operates on an already-parsed `tsquery`, whose only
 * operators are the `&` that `plainto_tsquery` itself wrote.
 *
 * Precision is then the ranking's job, not the filter's: `ts_rank_cd` (cover
 * density) rewards
 * passages where more of the query's terms appear close together, so a
 * passage matching four terms still outranks one matching a single term.
 */
export async function lexicalCandidates(
  input: ScopeParams & { query: string; limit: number },
  db: Queryable = pool,
): Promise<CandidateRow[]> {
  const values: unknown[] = [];
  values.push(input.query);
  const strict = `plainto_tsquery('english', $${values.length})`;
  const relaxed = `replace(${strict}::text, '&', '|')::tsquery`;
  const where = scopeClause(input, values);
  values.push(input.limit);

  const { rows } = await db.query<CandidateRow>(
    `WITH q AS (SELECT ${relaxed} AS query)
     SELECT c.id,
            c.document_id,
            ts_rank_cd(c.tsv, q.query, 32)::float8 AS score
       FROM chunks c
       JOIN document_versions v ON v.id = c.version_id
      CROSS JOIN q
      WHERE ${where} AND c.tsv @@ q.query
      ORDER BY score DESC, c.id
      LIMIT $${values.length}`,
    values,
  );
  return rows;
}

/**
 * What fraction of the question's distinct terms a chunk actually contains.
 *
 * `ts_rank_cd` has no absolute scale, so it cannot answer "is this a real
 * match?" — only "is this a better match than that one?". On a small corpus
 * the best lexical hit can still be a passage sharing one incidental word,
 * which is how an uncovered question ends up with a source. Term coverage is
 * absolute: it measures a chunk against the question, not against its rivals.
 *
 * Both sides are already-stemmed lexemes, so this compares `tsvector_to_array`
 * with the lexemes of the *strict* (AND) query — the terms the question
 * actually asked for, before the query was relaxed for recall.
 *
 * Called only for the handful of candidates seeking a lexical rescue, never
 * for every candidate.
 */
export async function lexicalCoverage(
  input: ScopeParams & { query: string; chunkIds: readonly string[] },
  db: Queryable = pool,
): Promise<Map<string, number>> {
  if (input.chunkIds.length === 0) return new Map();

  const values: unknown[] = [input.query];
  const where = scopeClause(input, values);
  values.push([...input.chunkIds]);

  const { rows } = await db.query<{ id: string; coverage: number }>(
    `WITH terms AS (
       SELECT DISTINCT m[1] AS lexeme
         FROM regexp_matches(
                plainto_tsquery('english', $1)::text, '''([^'']+)''', 'g') AS m
     ),
     total AS (SELECT GREATEST(count(*), 1)::float8 AS n FROM terms)
     SELECT c.id,
            (SELECT count(*) FROM terms t
              WHERE t.lexeme = ANY(tsvector_to_array(c.tsv)))::float8 / total.n AS coverage
       FROM chunks c
       JOIN document_versions v ON v.id = c.version_id
      CROSS JOIN total
      WHERE ${where} AND c.id = ANY($${values.length}::uuid[])`,
    values,
  );
  return new Map(rows.map((row) => [row.id, row.coverage]));
}

/** Load the chosen chunks, still tenant-scoped. */
export async function loadChunks(
  input: { userId: string; chunkIds: readonly string[] },
  db: Queryable = pool,
): Promise<ChunkDetailRow[]> {
  if (input.chunkIds.length === 0) return [];
  const { rows } = await db.query<ChunkDetailRow>(
    `SELECT c.id, c.document_id, c.version_id, c.ordinal, c.kind, c.heading_path,
            c.page_from, c.page_to, c.content,
            d.title AS document_title, v.version_no
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN document_versions v ON v.id = c.version_id
      WHERE c.user_id = $1 AND c.id = ANY($2::uuid[])`,
    [input.userId, [...input.chunkIds]],
  );
  return rows;
}

export interface DocumentNameRow {
  id: string;
  title: string;
  version_no: number;
}

/**
 * Titles for the documents the search matched.
 *
 * The candidate rows carry document ids, not names. Joining the name onto
 * every candidate would repeat one title across up to forty rows; this reads
 * one row per *document*, which is the cardinality the caller needs.
 *
 * Still tenant-scoped, and still restricted to the active version, so a title
 * can never be reported against a version that is no longer answering.
 */
export async function loadDocumentNames(
  input: { userId: string; documentIds: readonly string[] },
  db: Queryable = pool,
): Promise<DocumentNameRow[]> {
  if (input.documentIds.length === 0) return [];
  const { rows } = await db.query<DocumentNameRow>(
    `SELECT d.id, d.title, v.version_no
       FROM documents d
       JOIN document_versions v ON v.document_id = d.id AND v.is_active
      WHERE d.user_id = $1 AND d.id = ANY($2::uuid[])`,
    [input.userId, [...input.documentIds]],
  );
  return rows;
}

/**
 * Immediate neighbours of the chosen chunks, used to restore context that
 * chunk boundaries cut through (a sentence that starts in the previous chunk,
 * a table whose header landed in the one before).
 */
export async function loadNeighbours(
  input: { userId: string; anchors: readonly { versionId: string; ordinal: number }[] },
  db: Queryable = pool,
): Promise<ChunkDetailRow[]> {
  if (input.anchors.length === 0) return [];
  const versionIds = input.anchors.map((a) => a.versionId);
  const ordinals = input.anchors.map((a) => a.ordinal);

  const { rows } = await db.query<ChunkDetailRow>(
    `SELECT c.id, c.document_id, c.version_id, c.ordinal, c.kind, c.heading_path,
            c.page_from, c.page_to, c.content,
            d.title AS document_title, v.version_no
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN document_versions v ON v.id = c.version_id
       JOIN unnest($2::uuid[], $3::int[]) AS a(version_id, ordinal)
         ON a.version_id = c.version_id
        AND c.ordinal BETWEEN a.ordinal - 1 AND a.ordinal + 1
      WHERE c.user_id = $1 AND v.is_active AND v.status = 'ready'`,
    [input.userId, versionIds, ordinals],
  );
  return rows;
}
