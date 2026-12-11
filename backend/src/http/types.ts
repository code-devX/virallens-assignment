import type { Logger } from "pino";
import type { AuthenticatedUser } from "../modules/auth/auth.service.js";

declare global {
  namespace Express {
    interface Request {
      /** Correlates every log line and the error body the client receives. */
      requestId: string;
      /** Request-scoped child logger carrying requestId and userId. */
      log: Logger;
      /** Present only after `requireAuth`. */
      user?: AuthenticatedUser;
      /** Raw session cookie, needed by sign-out to revoke the exact session. */
      sessionToken?: string;
    }
  }
}

export {};
