import { logger } from "../logger.js";
import { closePool } from "./pool.js";
import { runMigrations } from "./migrate.js";

const { applied } = await runMigrations();
logger.info({ applied }, applied.length ? "migrations applied" : "nothing to apply");
await closePool();
