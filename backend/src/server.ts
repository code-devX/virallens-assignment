import type { Server } from "node:http";
import { createApp } from "./app.js";
import { env, localDemoMode } from "./env.js";
import { logger } from "./logger.js";
import { closePool } from "./db/pool.js";
import { closeCache } from "./cache/redis.js";
import { runMigrations } from "./db/migrate.js";
import { embeddings } from "./ai/embeddings/index.js";
import { generationInfo } from "./ai/generation/index.js";
import { ensureStorageReady, storageRoot } from "./modules/documents/storage.js";
import { startIngestionWorker, type Worker } from "./modules/ingestion/worker.js";
import { warnAboutStaleEmbeddings } from "./modules/ingestion/stale-embeddings.js";

/**
 * Boot order: migrate, prepare storage, start the worker, then listen.
 *
 * Listening last is deliberate — the process must not accept a request it
 * cannot serve. If a migration fails the process exits non-zero and the
 * orchestrator keeps the previous version running.
 */

async function main(): Promise<void> {
  logger.info(
    {
      nodeEnv: env.NODE_ENV,
      generation: generationInfo.configured ? generationInfo.model : "not configured",
      embeddings: `${embeddings.name}:${embeddings.model} (${embeddings.dim}d)`,
      storageRoot,
    },
    "starting docchat api",
  );

  const { applied } = await runMigrations();
  if (applied.length > 0) logger.info({ applied }, "database schema updated");

  await ensureStorageReady();

  if (localDemoMode) {
    logger.warn(
      "Running in local-demo mode: NODE_ENV is production but every WEB_ORIGIN is " +
        "loopback, so the secure-cookie and session-secret guards are relaxed. Set a " +
        "real WEB_ORIGIN, a generated SESSION_SECRET and COOKIE_SECURE=true before " +
        "exposing this to anyone.",
    );
  }

  if (!generationInfo.configured) {
    logger.warn(
      "No generation API key is set. Uploads, retrieval and citations work; asking a " +
        "question returns the passages found and a generation_unavailable notice instead " +
        "of an answer. Add NVIDIA_API_KEY (or ANTHROPIC_API_KEY) to backend/.env to " +
        "enable answers.",
    );
  }

  await warnAboutStaleEmbeddings();

  const worker: Worker = startIngestionWorker();
  const app = createApp();

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(env.API_PORT, () => resolve(instance));
    instance.once("error", reject);
  });
  // Slightly above a typical 60s proxy idle timeout, so the proxy closes idle
  // connections rather than us racing it mid-response.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  logger.info({ port: env.API_PORT }, "api listening");

  installShutdownHandlers(server, worker);
}

/**
 * Graceful shutdown.
 *
 * Stop accepting connections, let in-flight requests finish (an SSE answer can
 * legitimately be mid-stream), stop the worker, then close the pool. A hard
 * deadline guarantees the process actually exits even if a socket hangs.
 */
function installShutdownHandlers(server: Server, worker: Worker): void {
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      logger.warn({ signal }, "second signal during shutdown — exiting now");
      process.exit(1);
    }
    shuttingDown = true;
    logger.info({ signal }, "shutting down");

    const deadline = setTimeout(() => {
      logger.error("graceful shutdown timed out — forcing exit");
      process.exit(1);
    }, 25_000);
    deadline.unref();

    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await worker.stop();
      await closePool();
      // Last: an in-flight question may still be reading the cache while the
      // server drains, and closing the socket under it would turn a clean
      // shutdown into a logged cache error.
      await closeCache();
      logger.info("shutdown complete");
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // An unhandled rejection or an uncaught exception means the process is in an
  // unknown state. Log it and let the orchestrator restart us rather than
  // continuing to serve from a corrupted one.
  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: reason }, "unhandled promise rejection");
    void shutdown("unhandledRejection");
  });
  process.on("uncaughtException", (error) => {
    logger.fatal({ err: error }, "uncaught exception");
    void shutdown("uncaughtException");
  });
}

main().catch((error: unknown) => {
  logger.fatal({ err: error }, "failed to start");
  process.exit(1);
});
