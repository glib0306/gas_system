import { createHash, randomBytes } from 'crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, toBase64Url, toSqlDateTime } from '@igpms/shared';

/**
 * Server-side sessions (SDD 10.2). The cookie holds a random 256-bit token.
 * Only its SHA-256 is stored, so a database copy cannot be used to log in.
 */
export interface SessionPolicy {
  /** Idle timeout. Each request moves the expiry forward. */
  idleMs: number;
  /** Absolute limit from login, whatever the activity. */
  absoluteMs: number;
}

export const DEFAULT_POLICY: SessionPolicy = { idleMs: 30 * 60_000, absoluteMs: 12 * 3_600_000 };

export interface Session {
  idHash: Buffer;
  userId: number;
  username: string;
  displayName: string;
  csrfToken: string;
  mfaRequired: boolean;
  mfaPassed: boolean;
  /** The user has an authenticator linked (users.mfa_secret_enc is set). */
  mfaEnrolled: boolean;
  expiresAt: number;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest();

export async function createSession(
  pool: Pool,
  userId: number,
  clientIp: string,
  userAgent: string | undefined,
  now: number,
  policy: SessionPolicy = DEFAULT_POLICY,
): Promise<{ token: string; csrfToken: string; expiresAt: number }> {
  const token = toBase64Url(randomBytes(32));
  const csrfToken = randomBytes(32).toString('hex');
  const expiresAt = now + policy.idleMs;
  await pool.query(
    `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, client_ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [hashToken(token), userId, csrfToken, toSqlDateTime(now), toSqlDateTime(now), toSqlDateTime(expiresAt), clientIp, userAgent?.slice(0, 255) ?? null],
  );
  return { token, csrfToken, expiresAt };
}

interface SessionRow extends RowDataPacket {
  id_hash: Buffer;
  user_id: number;
  csrf_token: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  mfa_passed: number;
  username: string;
  display_name: string;
  mfa_required: number;
  mfa_enrolled: number;
  status: string;
}

/**
 * Finds a live session. Expired sessions and disabled users are removed.
 * With touch (the default) the request counts as activity and slides the
 * idle expiry. Background checks pass touch = false.
 */
export async function loadSession(
  pool: Pool,
  token: string,
  now: number,
  policy: SessionPolicy = DEFAULT_POLICY,
  touch = true,
): Promise<Session | undefined> {
  const idHash = hashToken(token);
  const [[row]] = await pool.query<SessionRow[]>(
    `SELECT s.id_hash, s.user_id, s.csrf_token, s.created_at, s.last_seen_at, s.expires_at, s.mfa_passed,
            u.username, u.display_name, u.mfa_required, u.mfa_secret_enc IS NOT NULL AS mfa_enrolled, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id_hash = ?`,
    [idHash],
  );
  if (row === undefined) return undefined;
  const expired = fromSqlDateTime(row.expires_at) <= now || fromSqlDateTime(row.created_at) + policy.absoluteMs <= now;
  if (expired || row.status !== 'active') {
    await pool.query('DELETE FROM sessions WHERE id_hash = ?', [idHash]);
    return undefined;
  }
  let expiresAt = fromSqlDateTime(row.expires_at);
  // Slide the expiry, writing at most once a minute.
  if (touch && now - fromSqlDateTime(row.last_seen_at) >= 60_000) {
    expiresAt = Math.min(now + policy.idleMs, fromSqlDateTime(row.created_at) + policy.absoluteMs);
    await pool.query('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?', [toSqlDateTime(now), toSqlDateTime(expiresAt), idHash]);
  }
  return {
    idHash,
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    csrfToken: row.csrf_token,
    mfaRequired: row.mfa_required === 1,
    mfaPassed: row.mfa_passed === 1,
    mfaEnrolled: row.mfa_enrolled === 1,
    expiresAt,
  };
}

export async function markMfaPassed(pool: Pool, idHash: Buffer): Promise<void> {
  await pool.query('UPDATE sessions SET mfa_passed = 1 WHERE id_hash = ?', [idHash]);
}

export async function deleteSession(pool: Pool, idHash: Buffer): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE id_hash = ?', [idHash]);
}

export async function loadPermissions(pool: Pool, userId: number): Promise<Set<string>> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT p.code FROM user_roles ur
       JOIN role_permissions rp ON rp.role_id = ur.role_id
       JOIN permissions p ON p.id = rp.permission_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  return new Set(rows.map((r) => r.code as string));
}

/**
 * Permissions that only work in a session that passed MFA (SDD 10.3): the
 * administrator powers, AI model deployment and change approval. Roles that
 * hold any of them must also have MFA required (users.ts).
 */
export const MFA_PERMISSIONS: readonly string[] = ['user.manage', 'role.manage', 'system.admin', 'ai.deploy', 'change.approve'];

/**
 * Splits a user's permissions into those the session may use and those held
 * back because the session has not passed MFA.
 */
export function mfaGate(perms: Set<string>, mfaPassed: boolean): { granted: Set<string>; withheld: Set<string> } {
  if (mfaPassed) return { granted: perms, withheld: new Set() };
  const granted = new Set<string>();
  const withheld = new Set<string>();
  for (const p of perms) (MFA_PERMISSIONS.includes(p) ? withheld : granted).add(p);
  return { granted, withheld };
}
