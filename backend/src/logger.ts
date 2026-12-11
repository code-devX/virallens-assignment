import { pino } from "pino";
import { env, isProd } from "./env.js";

/**
 * Document text is the most sensitive thing this service holds, so the logger
 * is built to make leaking it awkward: these keys are redacted wherever they
 * appear, and the ingestion/chat paths log counts and ids rather than content.
 */
const REDACT = [
  "req.headers.cookie",
  "req.headers.authorization",
  "res.headers['set-cookie']",
  "*.password",
  "*.passwordHash",
  "*.token",
  "*.tokenHash",
  "*.apiKey",
  "*.content",
  "*.excerpt",
  "*.question",
  "*.answer",
  "*.text",
];

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: { paths: REDACT, censor: "[redacted]" },
  base: { service: "docchat-api" },
  formatters: { level: (label) => ({ level: label }) },
  timestamp: pino.stdTimeFunctions.isoTime,
  ...(isProd
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname,service" },
        },
      }),
});

export type Logger = typeof logger;
