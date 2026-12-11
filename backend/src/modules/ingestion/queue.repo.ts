import type { Queryable } from "../../db/pool.js";
import { pool } from "../../db/pool.js";

export interface JobRow {
  id: string;
  version_id: string;
  user_id: string;
  attempts: number;
  max_attempts: number;
  /** An explicit rollback: may replace a newer active version. */
  restore: boolean;
}

/**
 * Claim one queued job.
 *
 * `FOR UPDATE SKIP LOCKED` is the whole reason this queue lives in Postgres:
 * several workers can poll the same table concurrently and each gets a
 * different row, with no broker to run and no chance of two workers ingesting
 * the same file. The claim and the status change are one statement, so a
 * worker that dies right after claiming leaves a `running` row that
 * `requeueStuckJobs` reclaims.
 */
export async function claimJob(workerId: string, db: Queryable = pool): Promise<JobRow | null> {
  const { rows } = await db.query<JobRow>(
    `UPDATE ingest_jobs
        SET status = 'running',
            attempts = attempts + 1,
            locked_at = now(),
            locked_by = $1
      WHERE id = (
        SELECT id FROM ingest_jobs
         WHERE status = 'queued' AND run_after <= now()
         ORDER BY run_after, created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING id, version_id, user_id, attempts, max_attempts, restore`,
    [workerId],
  );
  return rows[0] ?? null;
}

export async function completeJob(jobId: string, db: Queryable = pool): Promise<void> {
  await db.query(
    `UPDATE ingest_jobs
        SET status = 'done', locked_at = NULL, locked_by = NULL, last_error = NULL
      WHERE id = $1`,
    [jobId],
  );
}

/**
 * Record a failure. Retries back off (30s, 2m, 8m) and a job that has used up
 * its attempts stays `failed` for an operator to see, rather than silently
 * disappearing.
 */
/** Whether a failed attempt of this job will be tried again. Pure, so the
 * worker can word the user-facing message before writing anything. */
export function willRetry(job: JobRow, retryable: boolean): boolean {
  return retryable && job.attempts < job.max_attempts;
}

export async function failJob(
  job: JobRow,
  message: string,
  options: { retry: boolean },
  db: Queryable = pool,
): Promise<void> {
  const retrying = willRetry(job, options.retry);
  const backoffSeconds = 30 * 4 ** (job.attempts - 1);

  await db.query(
    `UPDATE ingest_jobs
        SET status = $2::job_status,
            last_error = $3,
            locked_at = NULL,
            locked_by = NULL,
            run_after = CASE WHEN $2 = 'queued' THEN now() + ($4 || ' seconds')::interval
                             ELSE run_after END
      WHERE id = $1`,
    [job.id, retrying ? "queued" : "failed", message.slice(0, 1000), String(backoffSeconds)],
  );
}

/**
 * Reclaim jobs whose worker vanished (deploy, OOM, lost connection). Called
 * on a timer; `locked_at` older than the lease means nobody is working on it.
 */
export async function requeueStuckJobs(
  leaseSeconds: number,
  db: Queryable = pool,
): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE ingest_jobs
        SET status = 'queued', locked_at = NULL, locked_by = NULL,
            last_error = coalesce(last_error, 'worker lease expired')
      WHERE status = 'running'
        AND locked_at < now() - ($1 || ' seconds')::interval
        AND attempts < max_attempts`,
    [String(leaseSeconds)],
  );
  return rowCount ?? 0;
}

/** Jobs whose lease expired and which have no attempts left. */
export async function failAbandonedJobs(
  leaseSeconds: number,
  db: Queryable = pool,
): Promise<string[]> {
  const { rows } = await db.query<{ version_id: string }>(
    `UPDATE ingest_jobs
        SET status = 'failed', locked_at = NULL, locked_by = NULL,
            last_error = 'processing stopped unexpectedly and ran out of retries'
      WHERE status = 'running'
        AND locked_at < now() - ($1 || ' seconds')::interval
        AND attempts >= max_attempts
      RETURNING version_id`,
    [String(leaseSeconds)],
  );
  return rows.map((r) => r.version_id);
}

export async function queueDepth(
  db: Queryable = pool,
): Promise<{ queued: number; running: number; failed: number }> {
  const { rows } = await db.query<{ status: string; count: number }>(
    `SELECT status::text AS status, count(*)::int AS count FROM ingest_jobs GROUP BY status`,
  );
  const byStatus = new Map(rows.map((r) => [r.status, r.count]));
  return {
    queued: byStatus.get("queued") ?? 0,
    running: byStatus.get("running") ?? 0,
    failed: byStatus.get("failed") ?? 0,
  };
}
