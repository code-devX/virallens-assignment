/**
 * Test environment.
 *
 * `src/env.ts` validates at import time and throws on a bad config, which is
 * what we want in production and inconvenient in a unit test. Setting the
 * required values here lets any module be imported without a real deployment.
 *
 * Integration tests additionally need DATABASE_URL_TEST; they skip themselves
 * when it is absent (see tests/integration/helpers.ts).
 */
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL ??= "silent";
process.env.SESSION_SECRET ??= "test-only-session-secret-at-least-32-characters-long";
process.env.DATABASE_URL ??= process.env.DATABASE_URL_TEST ?? "postgres://localhost:5432/docchat_test";
process.env.STORAGE_DIR ??= "./var/test-storage";
process.env.EMBEDDING_PROVIDER ??= "local";
process.env.EMBEDDING_MODEL ??= "local-hash-v1";
process.env.EMBEDDING_DIM ??= "768";

/**
 * Generation is forced off, by assignment rather than `??=`.
 *
 * These names are commonly exported in a developer's shell, and `??=` leaves
 * an inherited value in place. That would make the suite's result depend on
 * whose machine it ran on: the tests that assert the unconfigured path would
 * fail, and worse, a run would start billing a real API. Any test that wants
 * generation must stub the provider, never reach for an ambient key.
 */
process.env.GENERATION_PROVIDER = "none";
process.env.ANTHROPIC_API_KEY = "";
process.env.NVIDIA_API_KEY = "";
