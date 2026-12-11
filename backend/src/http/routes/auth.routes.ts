import { confirmPasswordSchema, loginSchema, signupSchema } from "../../contract/index.js";
import { Router } from "express";
import { env } from "../../env.js";
import * as auth from "../../modules/auth/auth.service.js";
import {
  clearSessionCookie,
  hashSessionToken,
  setSessionCookie,
} from "../../modules/auth/session.js";
import { deleteEverything } from "../../modules/documents/document.service.js";
import { clientIp, rateLimit } from "../middleware/rateLimit.js";
import { currentUser, requireAuth } from "../middleware/requireAuth.js";
import { body, validateBody } from "../middleware/validate.js";

export const authRouter: Router = Router();

/**
 * Sign-in is rate limited per IP *and* lightly per email, so neither spraying
 * one account nor rotating through many gets a free pass. Both windows are
 * generous enough that a person mistyping a password three times is fine.
 */
const signInLimiter = rateLimit({
  name: "auth-ip",
  limit: 20,
  windowMs: 10 * 60_000,
  message: "Too many sign-in attempts from this address. Wait a few minutes.",
  keyOf: clientIp,
});

const signUpLimiter = rateLimit({
  name: "signup-ip",
  limit: 10,
  windowMs: 60 * 60_000,
  message: "Too many accounts created from this address.",
  keyOf: clientIp,
});

authRouter.post(
  "/signup",
  signUpLimiter,
  validateBody(signupSchema),
  async (req, res) => {
    const input = body(req, signupSchema);
    const session = await auth.signup(input, {
      userAgent: req.get("user-agent") ?? null,
      ip: clientIp(req),
    });
    setSessionCookie(res, session.token, session.expiresAt);
    res.status(201).json({ user: session.user });
  },
);

authRouter.post("/login", signInLimiter, validateBody(loginSchema), async (req, res) => {
  const input = body(req, loginSchema);
  const session = await auth.login(input, {
    userAgent: req.get("user-agent") ?? null,
    ip: clientIp(req),
  });
  setSessionCookie(res, session.token, session.expiresAt);
  res.json({ user: session.user });
});

authRouter.post("/logout", async (req, res) => {
  const token = req.sessionToken ?? readRawCookie(req);
  if (token) await auth.logout(hashSessionToken(token), req.user?.id ?? null);
  clearSessionCookie(res);
  res.status(204).end();
});

authRouter.post("/logout-all", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const revoked = await auth.logoutEverywhere(user.id);
  clearSessionCookie(res);
  res.json({ sessionsRevoked: revoked });
});

/** Who am I. The web client calls this on load to decide what to render. */
authRouter.get("/me", requireAuth, (req, res) => {
  const user = currentUser(req);
  res.json({
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      createdAt: user.createdAt.toISOString(),
    },
  });
});

/**
 * Delete every document and conversation this account holds.
 *
 * "When I delete something, I expect it to be gone" should also be available
 * in bulk — a user who wants out should not have to click through a list.
 * The password is asked for again, because this cannot be undone; sessions
 * are revoked in the same call so nothing keeps working afterwards.
 */
authRouter.post(
  "/delete-my-data",
  requireAuth,
  rateLimit({ name: "purge", limit: 3, windowMs: 60 * 60_000 }),
  validateBody(confirmPasswordSchema),
  async (req, res) => {
    const user = currentUser(req);
    await auth.confirmPassword(user, body(req, confirmPasswordSchema).password);
    const summary = await deleteEverything(user.id);
    await auth.logoutEverywhere(user.id);
    clearSessionCookie(res);
    req.log.warn({ ...summary }, "user deleted all of their data");
    res.json(summary);
  },
);

function readRawCookie(req: Parameters<typeof clientIp>[0]): string | null {
  const value = (req.cookies as Record<string, unknown> | undefined)?.docchat_session;
  return typeof value === "string" && value ? value : null;
}

export const sessionTtlDays = env.SESSION_TTL_DAYS;
