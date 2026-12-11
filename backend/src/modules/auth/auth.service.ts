import type { UserDto } from "../../contract/index.js";
import { AppError, isUniqueViolation } from "../../errors.js";
import { logger } from "../../logger.js";
import * as repo from "./auth.repo.js";
import { equalizeTiming, hashPassword, needsRehash, verifyPassword } from "./password.js";
import { createSessionToken, sessionExpiry } from "./session.js";

export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: Date;
  sessionId: string;
}

export interface RequestFingerprint {
  userAgent: string | null;
  ip: string | null;
}

export interface SignedInSession {
  user: UserDto;
  token: string;
  expiresAt: Date;
}

function toDto(row: {
  id: string;
  email: string;
  display_name: string | null;
  created_at: Date;
}): UserDto {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at.toISOString(),
  };
}

async function startSession(
  user: { id: string; email: string; display_name: string | null; created_at: Date },
  fingerprint: RequestFingerprint,
): Promise<SignedInSession> {
  const { token, tokenHash } = createSessionToken();
  const expiresAt = sessionExpiry();
  await repo.insertSession({
    userId: user.id,
    tokenHash,
    expiresAt,
    userAgent: fingerprint.userAgent?.slice(0, 400) ?? null,
    ip: fingerprint.ip,
  });
  return { user: toDto(user), token, expiresAt };
}

export async function signup(
  input: { email: string; password: string; displayName?: string | undefined },
  fingerprint: RequestFingerprint,
): Promise<SignedInSession> {
  const passwordHash = await hashPassword(input.password);
  try {
    const user = await repo.insertUser({
      email: input.email,
      passwordHash,
      displayName: input.displayName?.trim() || null,
    });
    await repo.writeAudit({
      userId: user.id,
      action: "user.signup",
      subjectType: "user",
      subjectId: user.id,
      ip: fingerprint.ip,
    });
    logger.info({ userId: user.id }, "user signed up");
    return await startSession(user, fingerprint);
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Deliberate: sign-up is the one place the product must tell you the
      // address is taken, otherwise the form is unusable. Sign-in stays
      // non-enumerable.
      throw new AppError("email_taken", "An account with that email already exists.");
    }
    throw error;
  }
}

export async function login(
  input: { email: string; password: string },
  fingerprint: RequestFingerprint,
): Promise<SignedInSession> {
  const user = await repo.findUserByEmail(input.email);
  if (!user) {
    await equalizeTiming(input.password);
    throw new AppError("invalid_credentials", "That email and password do not match.");
  }

  const ok = await verifyPassword(input.password, user.password_hash);
  if (!ok) {
    logger.warn({ userId: user.id }, "failed sign-in attempt");
    throw new AppError("invalid_credentials", "That email and password do not match.");
  }

  // Opportunistic upgrade: the user just gave us the plaintext, so if the
  // stored hash predates a parameter bump, rewrite it now.
  if (needsRehash(user.password_hash)) {
    void hashPassword(input.password)
      .then((hash) => repo.updatePasswordHash(user.id, hash))
      .catch((error: unknown) => logger.error({ err: error }, "password rehash failed"));
  }

  return startSession(user, fingerprint);
}

/**
 * Check a signed-in user's password again before an irreversible action.
 *
 * A session cookie proves only that this browser signed in at some point. A
 * borrowed laptop or a stolen cookie must not be enough to erase an account's
 * data, so destructive endpoints ask for the password as well.
 */
export async function confirmPassword(
  user: { id: string; email: string },
  password: string,
): Promise<void> {
  const row = await repo.findUserByEmail(user.email);
  const ok = row !== null && row.id === user.id && (await verifyPassword(password, row.password_hash));
  if (!ok) {
    logger.warn({ userId: user.id }, "failed password confirmation");
    throw new AppError("invalid_credentials", "That password is not correct.");
  }
}

export async function resolveSession(tokenHash: Buffer): Promise<AuthenticatedUser | null> {
  const row = await repo.touchSessionByTokenHash(tokenHash);
  if (!row) return null;
  return {
    id: row.user_id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.user_created_at,
    sessionId: row.id,
  };
}

export async function logout(tokenHash: Buffer, userId: string | null): Promise<void> {
  await repo.revokeSessionByTokenHash(tokenHash);
  if (userId) {
    await repo.writeAudit({
      userId,
      action: "user.logout",
      subjectType: "user",
      subjectId: userId,
    });
  }
}

export async function logoutEverywhere(userId: string): Promise<number> {
  const count = await repo.revokeAllSessions(userId);
  await repo.writeAudit({
    userId,
    action: "user.logout_all",
    subjectType: "user",
    subjectId: userId,
    metadata: { sessionsRevoked: count },
  });
  return count;
}

export const toUserDto = toDto;
