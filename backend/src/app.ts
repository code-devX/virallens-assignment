import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import { env, isProd } from "./env.js";
import { AppError } from "./errors.js";
import { requireFetchHeader } from "./http/middleware/csrf.js";
import { errorHandler } from "./http/middleware/errorHandler.js";
import { notFoundHandler } from "./http/middleware/notFound.js";
import { requestContext } from "./http/middleware/requestContext.js";
import { requireAuth } from "./http/middleware/requireAuth.js";
import { authRouter } from "./http/routes/auth.routes.js";
import { chatRouter } from "./http/routes/chat.routes.js";
import { documentsRouter } from "./http/routes/documents.routes.js";
import { healthRouter } from "./http/routes/health.routes.js";
import "./http/types.js";

/**
 * The HTTP app, built as a factory so tests can mount it without starting a
 * listener or a worker.
 *
 * Middleware order is load-bearing and goes: observability → security →
 * parsing → routes → errors. In particular the request id is assigned before
 * anything can fail, so every error the client sees has one.
 */
export function createApp(): Express {
  const app = express();

  // `req.ip` keys the rate limits, so it must be an address the client cannot
  // choose. X-Forwarded-For is honoured only for the configured number of
  // proxies; with none configured it is ignored and the socket address is used.
  app.set("trust proxy", env.TRUST_PROXY_HOPS > 0 ? env.TRUST_PROXY_HOPS : false);
  app.disable("x-powered-by");
  app.set("etag", false);

  app.use(requestContext);

  app.use(
    helmet({
      // This process serves JSON and file downloads, never HTML, so the
      // strictest possible policy applies.
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { "default-src": ["'none'"], "frame-ancestors": ["'none'"] },
      },
      crossOriginResourcePolicy: { policy: "same-site" },
      referrerPolicy: { policy: "no-referrer" },
      hsts: isProd ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    }),
  );

  app.use(
    cors({
      // Explicit allow-list. `credentials: true` with a reflected origin would
      // mean any site could read a signed-in user's documents.
      origin(origin, callback) {
        if (!origin) return callback(null, true); // curl, server-to-server
        if (env.WEB_ORIGIN.includes(origin)) return callback(null, true);
        callback(new AppError("forbidden", `Origin ${origin} is not allowed.`));
      },
      credentials: true,
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "X-Requested-With", "X-Request-Id"],
      exposedHeaders: ["X-Request-Id", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"],
      maxAge: 86_400,
    }),
  );

  // 1 MB is ample for the JSON this API takes; file bytes arrive as multipart
  // and are capped separately by multer.
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

  app.use("/api/health", healthRouter);

  // Everything that changes state must prove it was issued by our own client.
  app.use(requireFetchHeader);

  app.use("/api/auth", authRouter);
  app.use("/api/documents", requireAuth, documentsRouter);
  app.use("/api/chat", requireAuth, chatRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
