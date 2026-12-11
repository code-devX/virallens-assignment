import type { HealthDto } from "../../contract/index.js";
import { Router } from "express";
import { env, generationConfigured } from "../../env.js";
import { pingDatabase } from "../../db/pool.js";
import { embeddings } from "../../ai/embeddings/index.js";
import { checkGeneration, generationInfo } from "../../ai/generation/index.js";
import { cacheBackend, cacheEnabled, cacheStats, check as checkCache } from "../../cache/redis.js";
import { queueDepth } from "../../modules/ingestion/queue.repo.js";

export const healthRouter: Router = Router();

export const APP_VERSION = process.env.APP_VERSION ?? "1.0.0";

/**
 * Three levels, because they answer different questions:
 *
 *   /live   — is the process up? No dependencies touched. Used by the
 *             container healthcheck and by any restart policy, so a database
 *             blip must never restart a healthy API.
 *   /ready  — can it serve traffic? Checks the database only, because that is
 *             the one dependency without which no request works.
 *   /        — full report, including the AI providers. Costs upstream calls,
 *             so it is for humans and dashboards, not for a liveness probe.
 */

healthRouter.get("/live", (_req, res) => {
  res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
});

healthRouter.get("/ready", async (_req, res) => {
  try {
    const latencyMs = await pingDatabase();
    res.json({ status: "ok", database: { ok: true, latencyMs } });
  } catch (error) {
    res.status(503).json({
      status: "unavailable",
      database: { ok: false, detail: (error as Error).message },
    });
  }
});

healthRouter.get("/", async (_req, res) => {
  const [database, generation, embedding, cache, queue] = await Promise.all([
    check(async () => ({ latencyMs: await pingDatabase() })),
    check(async () => {
      if (!generationConfigured) throw new Error("No generation API key is set");
      await checkGeneration();
      return {};
    }),
    check(async () => {
      await embeddings.check();
      return {};
    }),
    check(async () => {
      await checkCache();
      return {};
    }),
    queueDepth().catch(() => null),
  ]);

  const payload: HealthDto & { queue: unknown; cacheStats?: unknown } = {
    // The cache is deliberately not part of this verdict. It is an
    // optimisation: with Redis down the app answers every question correctly,
    // only slower, and reporting that as degraded would page someone for a
    // problem with no user-visible symptom beyond latency.
    status: database.ok ? (generation.ok && embedding.ok ? "ok" : "degraded") : "degraded",
    version: APP_VERSION,
    checks: {
      database: {
        ok: database.ok,
        latencyMs: database.ok ? (database.value.latencyMs as number) : null,
        ...(database.ok ? {} : { detail: database.detail }),
      },
      generation: {
        ok: generation.ok,
        provider: generationInfo.provider,
        model: generationInfo.model,
        ...(generation.ok ? {} : { detail: generation.detail }),
      },
      embeddings: {
        ok: embedding.ok,
        provider: embeddings.name,
        model: embeddings.model,
        dim: env.EMBEDDING_DIM,
        ...(embedding.ok ? {} : { detail: embedding.detail }),
      },
      // Omitted when no REDIS_URL is set: there is nothing to report on a
      // capability that was never asked for, and an `ok: false` there would
      // read as a fault rather than a choice.
      ...(cacheEnabled
        ? {
            cache: {
              ok: cache.ok,
              backend: cacheBackend,
              ...(cache.ok ? {} : { detail: cache.detail }),
            },
          }
        : {}),
    },
    queue,
    ...(cacheEnabled ? { cacheStats: cacheStats() } : {}),
  };

  // 200 even when degraded: the body says what is wrong, and a non-200 here
  // would take the service out of a load balancer over an upstream outage it
  // can still partly work through.
  res.json(payload);
});

type CheckResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; detail: string; value: Record<string, unknown> };

async function check(fn: () => Promise<Record<string, unknown>>): Promise<CheckResult> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, detail: (error as Error).message.slice(0, 200), value: {} };
  }
}
