import type { Queryable } from "../../db/pool.js";
import { pool } from "../../db/pool.js";

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  display_name: string | null;
  created_at: Date;
}

export interface SessionRow {
  id: string;
  user_id: string;
  expires_at: Date;
  email: string;
  display_name: string | null;
  user_created_at: Date;
}

export async function insertUser(
  input: { email: string; passwordHash: string; displayName: string | null },
  db: Queryable = pool,
): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1, $2, $3)
     RETURNING id, email, password_hash, display_name, created_at`,
    [input.email, input.passwordHash, input.displayName],
  );
  return rows[0] as UserRow;
}

export async function findUserByEmail(
  email: string,
  db: Queryable = pool,
): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(
    `SELECT id, email, password_hash, display_name, created_at FROM users WHERE email = $1`,
    [email],
  );
  return rows[0] ?? null;
}

export async function updatePasswordHash(
  userId: string,
  passwordHash: string,
  db: Queryable = pool,
): Promise<void> {
  await db.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [userId, passwordHash]);
}

export async function insertSession(
  input: {
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    userAgent: string | null;
    ip: string | null;
  },
  db: Queryable = pool,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO sessions (user_id, token_hash, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, $4, $5::inet)
     RETURNING id`,
    [input.userId, input.tokenHash, input.expiresAt, input.userAgent, input.ip],
  );
  return (rows[0] as { id: string }).id;
}

/**
 * Resolve a session token to its user, and record the touch. The write is the
 * same statement as the read so an authenticated request costs one round trip.
 */
export async function touchSessionByTokenHash(
  tokenHash: Buffer,
  db: Queryable = pool,
): Promise<SessionRow | null> {
  const { rows } = await db.query<SessionRow>(
    `UPDATE sessions s
        SET last_used_at = now()
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
      RETURNING s.id,
                s.user_id,
                s.expires_at,
                (SELECT u.email        FROM users u WHERE u.id = s.user_id) AS email,
                (SELECT u.display_name FROM users u WHERE u.id = s.user_id) AS display_name,
                (SELECT u.created_at   FROM users u WHERE u.id = s.user_id) AS user_created_at`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

export async function revokeSessionByTokenHash(
  tokenHash: Buffer,
  db: Queryable = pool,
): Promise<void> {
  await db.query(
    `UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash],
  );
}

export async function revokeAllSessions(userId: string, db: Queryable = pool): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );
  return rowCount ?? 0;
}

/** Housekeeping: drop rows that can no longer authenticate anything. */
export async function purgeExpiredSessions(db: Queryable = pool): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM sessions
      WHERE expires_at < now() - interval '7 days'
         OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '7 days')`,
  );
  return rowCount ?? 0;
}

export async function writeAudit(
  entry: {
    userId: string | null;
    action: string;
    subjectType: string;
    subjectId: string | null;
    metadata?: Record<string, unknown>;
    ip?: string | null;
  },
  db: Queryable = pool,
): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (user_id, action, subject_type, subject_id, metadata, ip)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::inet)`,
    [
      entry.userId,
      entry.action,
      entry.subjectType,
      entry.subjectId,
      JSON.stringify(entry.metadata ?? {}),
      entry.ip ?? null,
    ],
  );
}
