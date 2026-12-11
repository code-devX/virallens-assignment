import { z } from "zod";

/**
 * One validated, frozen view of the process environment.
 *
 * Everything the app can be configured with is declared here, so a bad deploy
 * fails at boot with a readable list of problems rather than at the first
 * request that happens to touch the missing value.
 */

const flag = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
  .transform((v) => v === true || v === "true" || v === "1");

const bool = flag.default(false);
/** Same parser, opposite default: for a capability that is on unless turned off. */
const boolOn = flag.default(true);

const csv = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * True when every origin allowed to talk to this API is on this machine.
 *
 * `docker compose up` is exactly that case: a local demo on
 * http://localhost:3000, served over plain HTTP, with NODE_ENV=production
 * because the images are production builds. The two production guards below
 * would otherwise refuse to boot it — which is correct for a real deployment
 * and wrong for a demo nobody outside the machine can reach.
 */
function loopbackOnly(origins: readonly string[]): boolean {
  if (origins.length === 0) return false;
  return origins.every((origin) => {
    try {
      return LOOPBACK_HOSTS.has(new URL(origin).hostname);
    } catch {
      return false;
    }
  });
}

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    // Reverse proxies in front of the API. 0 means clients connect directly,
    // and X-Forwarded-For is ignored — a direct client can write any value in
    // it, so trusting it there would let anyone pick their own address and
    // walk past per-IP rate limits.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    WEB_ORIGIN: csv("http://localhost:3000"),

    SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    COOKIE_SECURE: bool,

    DATABASE_URL: z.string().url(),
    DATABASE_SSL: bool,
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

    STORAGE_DIR: z.string().min(1).default("./var/storage"),
    MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(200).default(25),
    MAX_PDF_PAGES: z.coerce.number().int().min(1).max(10_000).default(1200),

    // Which service writes the answers. "auto" picks whichever key is
    // present, so a demo needs one key and no second setting; naming a
    // provider explicitly makes a deploy fail at boot rather than silently
    // answer from the wrong one if both keys happen to be set.
    GENERATION_PROVIDER: z.enum(["auto", "anthropic", "nvidia", "none"]).default("auto"),

    ANTHROPIC_API_KEY: z.string().trim().default(""),
    ANSWER_MODEL: z.string().min(1).default("claude-opus-5-5"),
    ANSWER_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
    REWRITE_MODEL: z.string().min(1).default("claude-haiku-5-5"),

    NVIDIA_API_KEY: z.string().trim().default(""),
    NVIDIA_BASE_URL: z.string().url().default("https://integrate.api.nvidia.com/v1"),
    // Chosen by measurement, not by size: on this product's own prompt the
    // 4B model answered in ~0.3s with correct citations and refused an
    // injected instruction that a 30B model obeyed. See docs/architecture.md.
    NVIDIA_ANSWER_MODEL: z.string().min(1).default("nvidia/nemotron-3.5-bolt-e4b"),
    NVIDIA_REWRITE_MODEL: z.string().min(1).default("nvidia/nemotron-3.5-bolt-e4b"),

    EMBEDDING_PROVIDER: z.enum(["voyage", "openai", "nvidia", "local"]).default("local"),
    EMBEDDING_MODEL: z.string().min(1).default("local-hash-v1"),
    EMBEDDING_DIM: z.coerce.number().int().min(64).max(4096).default(768),
    VOYAGE_API_KEY: z.string().trim().default(""),
    OPENAI_API_KEY: z.string().trim().default(""),
    OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),

    RETRIEVAL_CANDIDATES: z.coerce.number().int().min(4).max(400).default(40),
    RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(40).default(8),
    RETRIEVAL_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.28),
    CHUNK_TARGET_TOKENS: z.coerce.number().int().min(120).max(4000).default(700),
    CHUNK_OVERLAP_TOKENS: z.coerce.number().int().min(0).max(1000).default(90),

    /**
     * Redis, for the answer/ranking/embedding caches. Empty disables all
     * three and the app runs exactly as it did before — a cache is an
     * optimisation, never a dependency.
     */
    REDIS_URL: z
      .string()
      .trim()
      .default("")
      .refine((v) => v === "" || /^rediss?:\/\//.test(v), {
        message: "must be a redis:// or rediss:// URL, or empty to disable the cache",
      }),
    /**
     * How long any one cache command may take before it is abandoned and
     * treated as a miss. Small on purpose: this sits on the critical path of
     * every question, and a cache that hangs must cost a few milliseconds
     * rather than the request.
     */
    REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(10).max(5_000).default(150),
    /**
     * A question's embedding is a pure function of its text and the model, so
     * it cannot go stale and is kept for a month. The ranking and the answer
     * are tied to the documents that produced them, and the key already
     * stops them being served after a change — the shorter TTL is there to
     * bound how long an unreachable entry occupies memory.
     */
    CACHE_EMBEDDING_TTL_SECONDS: z.coerce.number().int().min(60).max(31_536_000).default(2_592_000),
    CACHE_RETRIEVAL_TTL_SECONDS: z.coerce.number().int().min(60).max(31_536_000).default(86_400),
    CACHE_ANSWER_TTL_SECONDS: z.coerce.number().int().min(60).max(31_536_000).default(86_400),
    /**
     * Whether a repeated question may reuse a stored answer instead of
     * generating a new one. Only ever applies when the evidence is identical
     * and the conversation had no earlier turns; see `cache/keys.ts`.
     */
    CACHE_ANSWERS: boolOn,

    INGEST_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
    INGEST_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1500),
    EMBED_BATCH_SIZE: z.coerce.number().int().min(1).max(256).default(32),
  })
  .superRefine((v, ctx) => {
    if (v.EMBEDDING_PROVIDER === "voyage" && !v.VOYAGE_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["VOYAGE_API_KEY"],
        message: "required when EMBEDDING_PROVIDER=voyage",
      });
    }
    if (v.EMBEDDING_PROVIDER === "openai" && !v.OPENAI_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OPENAI_API_KEY"],
        message: "required when EMBEDDING_PROVIDER=openai",
      });
    }
    if (v.EMBEDDING_PROVIDER === "nvidia" && !v.NVIDIA_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["NVIDIA_API_KEY"],
        message: "required when EMBEDDING_PROVIDER=nvidia",
      });
    }
    if (v.GENERATION_PROVIDER === "anthropic" && !v.ANTHROPIC_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ANTHROPIC_API_KEY"],
        message: "required when GENERATION_PROVIDER=anthropic",
      });
    }
    if (v.GENERATION_PROVIDER === "nvidia" && !v.NVIDIA_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["NVIDIA_API_KEY"],
        message: "required when GENERATION_PROVIDER=nvidia",
      });
    }
    if (v.CHUNK_OVERLAP_TOKENS >= v.CHUNK_TARGET_TOKENS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CHUNK_OVERLAP_TOKENS"],
        message: "must be smaller than CHUNK_TARGET_TOKENS",
      });
    }
    if (v.RETRIEVAL_TOP_K > v.RETRIEVAL_CANDIDATES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["RETRIEVAL_TOP_K"],
        message: "must not exceed RETRIEVAL_CANDIDATES",
      });
    }
    // These two guards exist so a real deployment cannot be stood up with a
    // sample secret or a cookie that travels in clear text. They are relaxed
    // for a loopback-only origin set, where no third party can reach the
    // service and refusing to boot would only break the local demo.
    if (v.NODE_ENV === "production" && !loopbackOnly(v.WEB_ORIGIN)) {
      if (/change-me|dev-only|insecure/i.test(v.SESSION_SECRET)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["SESSION_SECRET"],
          message:
            "looks like the example value — generate one with `openssl rand -base64 48`. " +
            "Required because WEB_ORIGIN is not loopback-only.",
        });
      }
      if (!v.COOKIE_SECURE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["COOKIE_SECURE"],
          message:
            "must be true when WEB_ORIGIN is not loopback-only — the session cookie " +
            "would otherwise be sent over plain HTTP",
        });
      }
    }
  });

export type Env = z.infer<typeof schema>;

function load(source: NodeJS.ProcessEnv): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  return Object.freeze(parsed.data);
}

export const env = load(process.env);

/** Exported for tests that need to assert on validation behaviour. */
export const __loadEnvForTest = load;

export const isProd = env.NODE_ENV === "production";
export const isTest = env.NODE_ENV === "test";

/**
 * True when production-grade guards were relaxed because every allowed origin
 * is on this machine. The server logs a warning at boot so this is never
 * silently the case on something that is actually exposed.
 */
export const localDemoMode = isProd && env.WEB_ORIGIN.every((o) => {
  try {
    return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(o).hostname);
  } catch {
    return false;
  }
});

/**
 * The resolved generation settings.
 *
 * Each provider names its own models, so the pair is resolved here rather
 * than leaving one `ANSWER_MODEL` that means a different thing depending on
 * which key is set — a setting whose meaning depends on another setting is
 * how a deploy ends up asking NVIDIA for a Claude model.
 */
export type GenerationChoice =
  | { provider: "none" }
  | { provider: "anthropic"; apiKey: string; answerModel: string; rewriteModel: string; effort: string }
  | { provider: "nvidia"; apiKey: string; baseUrl: string; answerModel: string; rewriteModel: string };

function resolveGeneration(): GenerationChoice {
  const wanted =
    env.GENERATION_PROVIDER === "auto"
      ? env.NVIDIA_API_KEY
        ? "nvidia"
        : env.ANTHROPIC_API_KEY
          ? "anthropic"
          : "none"
      : env.GENERATION_PROVIDER;

  if (wanted === "nvidia") {
    return {
      provider: "nvidia",
      apiKey: env.NVIDIA_API_KEY,
      baseUrl: env.NVIDIA_BASE_URL,
      answerModel: env.NVIDIA_ANSWER_MODEL,
      rewriteModel: env.NVIDIA_REWRITE_MODEL,
    };
  }
  if (wanted === "anthropic") {
    return {
      provider: "anthropic",
      apiKey: env.ANTHROPIC_API_KEY,
      answerModel: env.ANSWER_MODEL,
      rewriteModel: env.REWRITE_MODEL,
      effort: env.ANSWER_EFFORT,
    };
  }
  return { provider: "none" };
}

export const generation = resolveGeneration();

/** Generation is optional at boot: the app runs, chat reports it is unconfigured. */
export const generationConfigured = generation.provider !== "none";
