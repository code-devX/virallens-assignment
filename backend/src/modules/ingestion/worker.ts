import { hostname } from "node:os";
import { env } from "../../env.js";
import { logger } from "../../logger.js";
import { AppError } from "../../errors.js";
import { sleep } from "../../util/async.js";
import * as documents from "../documents/document.repo.js";
import { purgeExpiredSessions } from "../auth/auth.repo.js";
import * as queue from "./queue.repo.js";
import { ingestVersion, PermanentIngestError } from "./pipeline.js";

/**
 * In-process ingestion worker.
 *
 * It runs inside the API process on purpose. Ingestion is bursty and
 * short-lived, the queue is already in Postgres, and a separate worker service
 * would double the deploy surface for no benefit at this size. Because the
 * claim uses SKIP LOCKED, scaling out is *only* a matter of running more API
 * replicas — nothing in here assumes it is the only worker.
 *
 * Trade-off, stated plainly: a very large document competes for CPU with
 * request handling in the same process. The fix when that bites is to run the
 * same binary with INGEST_CONCURRENCY=0 on the web replicas and a dedicated
 * worker replica with it set high. That is a config change, not a rewrite.
 */

/** How long a claimed job may stay claimed before another worker takes it. */
const LEASE_SECONDS = 15 * 60;
const MAINTENANCE_INTERVAL_MS = 60_000;

export interface Worker {
  stop(): Promise<void>;
}

export function startIngestionWorker(): Worker {
  const workerId = `${hostname()}:${process.pid}`;
  const log = logger.child({ component: "ingest-worker", workerId });
  const controller = new AbortController();
  const loops: Promise<void>[] = [];

  for (let slot = 0; slot < env.INGEST_CONCURRENCY; slot++) {
    loops.push(runLoop(workerId, slot, controller.signal, log));
  }
  loops.push(runMaintenance(controller.signal, log));

  log.info({ concurrency: env.INGEST_CONCURRENCY }, "ingestion worker started");

  return {
    async stop() {
      controller.abort();
      // Let in-flight jobs finish: a half-ingested document is not published,
      // but finishing cleanly avoids a pointless retry after the restart.
      await Promise.allSettled(loops);
      log.info("ingestion worker stopped");
    },
  };
}

async function runLoop(
  workerId: string,
  slot: number,
  signal: AbortSignal,
  log: typeof logger,
): Promise<void> {
  const slotId = `${workerId}#${slot}`;
  let idleStreak = 0;

  while (!signal.aborted) {
    let job: queue.JobRow | null = null;
    try {
      job = await queue.claimJob(slotId);
    } catch (error) {
      log.error({ err: error }, "could not claim a job");
      await sleep(5_000);
      continue;
    }

    if (!job) {
      idleStreak += 1;
      // Back off while idle so an empty queue is not a busy poll, but stay
      // responsive right after an upload.
      await sleep(Math.min(env.INGEST_POLL_MS * Math.min(idleStreak, 4), 10_000));
      continue;
    }
    idleStreak = 0;

    await processJob(job, log);
  }
}

async function processJob(job: queue.JobRow, log: typeof logger): Promise<void> {
  const jobLog = log.child({ jobId: job.id, versionId: job.version_id, attempt: job.attempts });
  try {
    const outcome = await ingestVersion(job.version_id, { restore: job.restore });
    await queue.completeJob(job.id);
    jobLog.info(
      {
        published: outcome.published,
        chunkCount: outcome.chunkCount,
        durationMs: outcome.durationMs,
      },
      "ingestion succeeded",
    );
  } catch (error) {
    const classified = classify(error);
    const retrying = queue.willRetry(job, !classified.isPermanent);
    // "Retrying automatically" is only true while attempts remain; the last
    // failure says what to do instead.
    const message = retrying
      ? classified.userMessage
      : classified.isPermanent
        ? classified.userMessage
        : "Processing failed after several attempts. Try reprocessing it, or upload the file again.";

    // The user-visible status is set first: whatever happens to the job row,
    // the document must not sit at "processing" forever.
    await documents
      .markVersionFailed(job.version_id, message)
      .catch((e: unknown) => jobLog.error({ err: e }, "could not mark version failed"));

    await queue
      .failJob(job, classified.logMessage, { retry: !classified.isPermanent })
      .catch((e: unknown) => jobLog.error({ err: e }, "could not record the job failure"));

    if (retrying) {
      jobLog.warn({ err: error, reason: classified.logMessage }, "ingestion failed, will retry");
    } else {
      jobLog.error({ err: error, reason: classified.logMessage }, "ingestion failed permanently");
    }
  }
}

interface Classified {
  isPermanent: boolean;
  /** Safe to show the user. */
  userMessage: string;
  /** For the log and the job row. */
  logMessage: string;
}

function classify(error: unknown): Classified {
  if (error instanceof PermanentIngestError) {
    return { isPermanent: true, userMessage: error.userMessage, logMessage: error.message };
  }
  if (error instanceof AppError) {
    // Embedding/generation outages are transient: retry with backoff.
    const transient =
      error.code === "embedding_unavailable" ||
      error.code === "rate_limited" ||
      error.code === "upstream_error";
    return {
      isPermanent: !transient,
      userMessage: transient
        ? "Processing was interrupted by a temporary problem. Retrying automatically."
        : error.message,
      logMessage: `${error.code}: ${error.message}`,
    };
  }
  return {
    isPermanent: false,
    userMessage: "Processing failed unexpectedly. Retrying automatically.",
    logMessage: error instanceof Error ? error.message : String(error),
  };
}

/** Lease reclamation and routine housekeeping. */
async function runMaintenance(signal: AbortSignal, log: typeof logger): Promise<void> {
  while (!signal.aborted) {
    try {
      const requeued = await queue.requeueStuckJobs(LEASE_SECONDS);
      if (requeued > 0) log.warn({ requeued }, "requeued jobs with expired leases");

      const abandoned = await queue.failAbandonedJobs(LEASE_SECONDS);
      for (const versionId of abandoned) {
        await documents.markVersionFailed(
          versionId,
          "Processing stopped unexpectedly. Try uploading the file again.",
        );
      }
      if (abandoned.length > 0) log.error({ count: abandoned.length }, "abandoned jobs failed");

      const purged = await purgeExpiredSessions();
      if (purged > 0) log.debug({ purged }, "purged expired sessions");
    } catch (error) {
      log.error({ err: error }, "maintenance pass failed");
    }
    await sleep(MAINTENANCE_INTERVAL_MS);
  }
}
