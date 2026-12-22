import express from 'express';
import type { Pool as PromisePool, PoolConnection as PromiseConn, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import { newSetupCode, SETUP_CODE_TTL_MS } from './mfa.js';
import { hashPassword, passwordProblem } from './passwords.js';
import { MFA_PERMISSIONS } from './sessions.js';
import { auth, bool, intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';

/*
 * User administration (SDD 7.2, 8). Rules on top of the user.manage permission:
 * - Nobody can give or take away a role that carries a privileged permission
 *   (access, approval, audit) they do not hold themselves, so user.manage
 *   cannot be used to make someone, or oneself, Super Admin. Operating
 *   permissions such as alarm.ack are not limited this way: a System Admin
 *   creates operators without being one.
 *   One exception: holders of role.manage (the Super Administrator) may give
 *   and take ai.deploy without holding it, so they can create AI Engineers.
 * - The Auditor role cannot be combined with any other role (SDD 8.2).
 * - No user may hold both ai.deploy and change.approve, whatever the mix of
 *   roles, so nobody deploys an AI model and approves it (SDD 8.2).
 * - Users cannot disable themselves or remove their own user.manage.
 * - A password reset or disable ends the user's sessions.
 * - A role holding a permission in MFA_PERMISSIONS (administration, AI
 *   deployment, change approval) needs MFA required for the user (SDD 10.3).
 *   Giving such a role without it, or turning MFA off for such a user, is refused.
 * - When MFA becomes required for a user with no authenticator linked, or MFA
 *   is reset, the response carries a one-time setup code (mfaSetupCode). Only
 *   its hash is stored, and it is never written to the audit log. The user
 *   needs it to link an authenticator at their next login (SDD 10.3).
 */

/** Permissions that control access, approval or oversight. Only holders can hand them out. */
export const PRIVILEGED_PERMISSIONS = ['user.manage', 'role.manage', 'system.admin', 'change.approve', 'audit.view', 'ai.deploy'];

/**
 * Privileged permissions that holders of another permission may hand out
 * without holding them: the Super Administrator creates AI Engineers but does
 * not deploy models.
 */
const HANDED_OUT_BY: Readonly<Record<string, string>> = { 'ai.deploy': 'role.manage' };

const canHandOut = (perm: string, granter: Set<string>) => granter.has(perm) || (HANDED_OUT_BY[perm] !== undefined && granter.has(HANDED_OUT_BY[perm] as string));

export const USERNAME = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

interface RoleRow extends RowDataPacket {
  id: number;
  code: string;
  name: string;
  permissions: string | null;
}

async function loadRoles(db: PromisePool | PromiseConn): Promise<Map<string, { id: number; code: string; name: string; permissions: string[] }>> {
  const [rows] = await db.query<RoleRow[]>(
    `SELECT r.id, r.code, r.name, GROUP_CONCAT(p.code ORDER BY p.code) AS permissions
       FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id
      GROUP BY r.id, r.code, r.name
      ORDER BY r.id`,
  );
  return new Map(rows.map((r) => [r.code, { id: r.id, code: r.code, name: r.name, permissions: r.permissions === null ? [] : r.permissions.split(',') }]));
}

/** Checks a requested role list. Returns the role IDs. */
/** The roles in the list that need MFA (SDD 10.3). */
export function rolesNeedingMfa(codes: readonly string[], roles: Map<string, { permissions: string[] }>): string[] {
  return codes.filter((c) => roles.get(c)?.permissions.some((p) => MFA_PERMISSIONS.includes(p)) === true);
}

const mfaRoleError = (codes: string[]) =>
  new ApiError(400, 'MFA_REQUIRED_FOR_ROLE', `the role${codes.length > 1 ? 's' : ''} ${codes.join(', ')} need${codes.length > 1 ? '' : 's'} MFA: turn on mfaRequired`);

export function checkRoles(
  codes: unknown,
  roles: Map<string, { id: number; permissions: string[] }>,
  granterPermissions: Set<string>,
): { ids: number[]; codes: string[] } {
  if (!Array.isArray(codes) || codes.length > 20 || codes.some((c) => typeof c !== 'string')) throw badRequest('roles must be a list of role codes');
  const unique = [...new Set(codes as string[])].sort();
  const ids: number[] = [];
  for (const c of unique) {
    const role = roles.get(c);
    if (role === undefined) throw badRequest(`unknown role ${c}`);
    const missing = role.permissions.filter((p) => PRIVILEGED_PERMISSIONS.includes(p) && !canHandOut(p, granterPermissions));
    if (missing.length > 0) throw new ApiError(403, 'ROLE_ABOVE_GRANTER', `you cannot give the role ${c}: it has privileged permissions you do not hold (${missing.join(', ')})`);
    ids.push(role.id);
  }
  if (unique.includes('auditor') && unique.length > 1) throw badRequest('the auditor role cannot be combined with other roles (SDD 8.2)');
  const held = new Set(unique.flatMap((c) => roles.get(c)?.permissions ?? []));
  if (held.has('ai.deploy') && held.has('change.approve')) {
    throw new ApiError(400, 'SEPARATION_OF_DUTIES', 'these roles together give both ai.deploy and change.approve; one user cannot deploy AI models and approve changes (SDD 8.2)');
  }
  return { ids, codes: unique };
}

const userView = (r: RowDataPacket) => ({
  id: r.id as number,
  username: r.username as string,
  displayName: r.display_name as string,
  email: r.email as string | null,
  status: r.status as string,
  lockedUntil: isoTime(r.locked_until),
  mfaRequired: r.mfa_required === 1,
  mfaEnrolled: r.mfa_enrolled === 1,
  /** When the outstanding setup code stops working; null when there is none. */
  mfaSetupExpires: r.mfa_setup_pending === 1 ? isoTime(r.mfa_setup_expires) : null,
  roles: r.roles === null ? [] : (r.roles as string).split(','),
  lastLoginAt: isoTime(r.last_login),
  passwordChangedAt: isoTime(r.password_changed_at) as string,
  createdAt: isoTime(r.created_at) as string,
});

const USER_SELECT = `SELECT u.id, u.username, u.display_name, u.email, u.status, u.locked_until, u.mfa_required,
         u.mfa_secret_enc IS NOT NULL AS mfa_enrolled, u.mfa_setup_hash IS NOT NULL AS mfa_setup_pending, u.mfa_setup_expires,
         u.password_changed_at, u.created_at,
         (SELECT GROUP_CONCAT(r.code ORDER BY r.code) FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS roles,
         (SELECT MAX(le.ts) FROM login_events le WHERE le.user_id = u.id AND le.success = 1) AS last_login
    FROM users u`;

/** What an audit entry may show of a user. Never the password hash or MFA secret. */
const auditView = (u: ReturnType<typeof userView>) => ({
  username: u.username,
  displayName: u.displayName,
  email: u.email,
  status: u.status,
  mfaRequired: u.mfaRequired,
  roles: u.roles,
});

export function usersRouter(kit: RouteKit): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();

  const getUser = async (db: PromisePool | PromiseConn, id: number) => {
    const [[row]] = await db.query<RowDataPacket[]>(`${USER_SELECT} WHERE u.id = ?`, [id]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such user');
    return userView(row);
  };

  // Role names and permissions are not secret; route and user managers both need the list.
  r.get('/roles', authenticate(), requirePerm('user.manage', 'role.manage', 'system.admin', 'alarm.configure'), async (_req, res) => {
    const roles = await loadRoles(pool);
    res.json({ roles: [...roles.values()] });
  });

  r.get('/users', authenticate(), requirePerm('user.manage'), async (_req, res) => {
    const [rows] = await pool.query<RowDataPacket[]>(`${USER_SELECT} ORDER BY u.username`);
    res.json({ users: rows.map(userView) });
  });

  r.get('/users/:id', authenticate(), requirePerm('user.manage'), async (req, res) => {
    res.json(await getUser(pool, intParam(req.params.id, 'id')));
  });

  r.post('/users', authenticate(), requirePerm('user.manage'), async (req, res) => {
    const a = auth(res);
    const body = obj(req.body, 'body');
    const username = str(body, 'username', { min: 3, max: 64 }) as string;
    if (!USERNAME.test(username)) throw badRequest('username must be 3-64 lower-case letters, digits, dot, dash or underscore, starting with a letter or digit');
    const displayName = (str(body, 'displayName', { max: 128 }) as string).trim();
    const email = str(body, 'email', { max: 255, optional: true }) ?? null;
    if (email !== null && !EMAIL.test(email)) throw badRequest('email is not valid');
    const password = str(body, 'password', { max: 1024 }) as string;
    const problem = passwordProblem(password);
    if (problem !== undefined) throw badRequest(problem);
    const mfaRequired = bool(body, 'mfaRequired') ?? false;
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const allRoles = await loadRoles(pool);
    const roles = checkRoles(body.roles ?? [], allRoles, a.permissions);
    const needMfa = rolesNeedingMfa(roles.codes, allRoles);
    if (needMfa.length > 0 && !mfaRequired) throw mfaRoleError(needMfa);
    const hash = await hashPassword(password);
    const setup = mfaRequired ? newSetupCode() : undefined;

    const conn = await pool.getConnection();
    let id: number;
    try {
      await conn.beginTransaction();
      const [[dup]] = await conn.query<RowDataPacket[]>('SELECT id FROM users WHERE username = ?', [username]);
      if (dup !== undefined) throw new ApiError(409, 'USERNAME_TAKEN', 'that username is already used');
      const t = toSqlDateTime(now());
      const [ins] = await conn.query<ResultSetHeader>(
        `INSERT INTO users (username, display_name, email, password_hash, mfa_required, mfa_setup_hash, mfa_setup_expires, password_changed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [username, displayName, email, hash, mfaRequired, setup?.hash ?? null, setup === undefined ? null : toSqlDateTime(now() + SETUP_CODE_TTL_MS), t, t],
      );
      id = ins.insertId;
      for (const roleId of roles.ids) {
        await conn.query('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)', [id, roleId, a.session.userId, t]);
      }
      const created = await getUser(conn, id);
      await audit(req, res, { userId: a.session.userId, action: 'user.created', entity: 'user', entityId: String(id), after: { ...auditView(created), ...(setup !== undefined && { mfaSetupIssued: true }) }, reason }, conn);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    res.status(201).json({ ...(await getUser(pool, id)), ...(setup !== undefined && { mfaSetupCode: setup.code }) });
  });

  r.patch('/users/:id', authenticate(), requirePerm('user.manage'), async (req, res) => {
    const a = auth(res);
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const allowed = ['displayName', 'email', 'status', 'mfaRequired', 'roles', 'password', 'unlock', 'resetMfa', 'reason'];
    for (const k of Object.keys(body)) if (!allowed.includes(k)) throw badRequest(`unknown field ${k}`);
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const displayName = str(body, 'displayName', { max: 128, optional: true });
    const email = body.email === null ? null : str(body, 'email', { max: 255, optional: true });
    if (typeof email === 'string' && !EMAIL.test(email)) throw badRequest('email is not valid');
    const status = body.status;
    if (status !== undefined && status !== 'active' && status !== 'disabled') throw badRequest('status must be active or disabled');
    const mfaRequired = bool(body, 'mfaRequired');
    const unlock = bool(body, 'unlock') ?? false;
    const resetMfa = bool(body, 'resetMfa') ?? false;
    const password = str(body, 'password', { max: 1024, optional: true });
    if (password !== undefined) {
      const problem = passwordProblem(password);
      if (problem !== undefined) throw badRequest(problem);
    }
    const allRoles = await loadRoles(pool);
    const roles = body.roles === undefined ? undefined : checkRoles(body.roles, allRoles, a.permissions);
    const self = id === a.session.userId;
    if (self && status === 'disabled') throw new ApiError(409, 'SELF_DISABLE', 'you cannot disable your own account');
    if (self && roles !== undefined && !roles.codes.some((c) => allRoles.get(c)?.permissions.includes('user.manage'))) {
      throw new ApiError(409, 'SELF_LOCKOUT', 'you cannot remove your own user.manage permission');
    }
    const hash = password === undefined ? undefined : await hashPassword(password);

    const conn = await pool.getConnection();
    let endSessions = false;
    let setup: ReturnType<typeof newSetupCode> | undefined;
    try {
      await conn.beginTransaction();
      const [[lock]] = await conn.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ? FOR UPDATE', [id]);
      if (lock === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such user');
      const before = await getUser(conn, id);
      // Removing a role is also limited: nobody can take away a role above their own.
      if (roles !== undefined) {
        for (const c of before.roles.filter((x) => !roles.codes.includes(x))) checkRoles([c], allRoles, a.permissions);
      }
      // Only a change to roles or MFA is checked, so an account that broke the rule
      // before it existed can still be renamed, disabled or have its password reset.
      if (roles !== undefined || mfaRequired !== undefined) {
        const needMfa = rolesNeedingMfa(roles?.codes ?? before.roles, allRoles);
        if (needMfa.length > 0 && !(mfaRequired ?? before.mfaRequired)) throw mfaRoleError(needMfa);
      }
      const sets: string[] = [];
      const vals: unknown[] = [];
      const set = (col: string, v: unknown) => {
        sets.push(`${col} = ?`);
        vals.push(v);
      };
      if (displayName !== undefined) set('display_name', displayName.trim());
      if (email !== undefined) set('email', email);
      if (status !== undefined) {
        set('status', status);
        if (status === 'disabled') endSessions = true;
      }
      if (mfaRequired !== undefined) set('mfa_required', mfaRequired);
      // A setup code is issued when MFA is reset, or newly required while no
      // authenticator is linked; turning MFA off withdraws any code.
      const requiresMfa = mfaRequired ?? before.mfaRequired;
      if (requiresMfa && (resetMfa || (mfaRequired === true && !before.mfaRequired && !before.mfaEnrolled))) {
        setup = newSetupCode();
        set('mfa_setup_hash', setup.hash);
        set('mfa_setup_expires', toSqlDateTime(now() + SETUP_CODE_TTL_MS));
      } else if (!requiresMfa || resetMfa) {
        set('mfa_setup_hash', null);
        set('mfa_setup_expires', null);
      }
      if (unlock || status === 'active') {
        set('failed_logins', 0);
        set('locked_until', null);
      }
      if (resetMfa) {
        set('mfa_secret_enc', null);
        set('mfa_last_step', null);
        endSessions = true;
      }
      if (hash !== undefined) {
        set('password_hash', hash);
        set('password_changed_at', toSqlDateTime(now()));
        endSessions = true;
      }
      if (sets.length > 0) await conn.query(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, [...vals, id]);
      if (roles !== undefined) {
        await conn.query('DELETE FROM user_roles WHERE user_id = ?', [id]);
        for (const roleId of roles.ids) {
          await conn.query('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)', [id, roleId, a.session.userId, toSqlDateTime(now())]);
        }
        if (roles.codes.join(',') !== before.roles.join(',')) endSessions = true;
      }
      if (endSessions && !self) await conn.query('DELETE FROM sessions WHERE user_id = ?', [id]);
      const after = await getUser(conn, id);
      await audit(
        req,
        res,
        {
          userId: a.session.userId,
          action: hash !== undefined ? 'user.password_reset' : 'user.updated',
          entity: 'user',
          entityId: String(id),
          before: auditView(before),
          after: { ...auditView(after), ...(hash !== undefined && { passwordChanged: true }), ...(resetMfa && { mfaReset: true }), ...(setup !== undefined && { mfaSetupIssued: true }) },
          reason,
        },
        conn,
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    res.json({ ...(await getUser(pool, id)), ...(setup !== undefined && { mfaSetupCode: setup.code }) });
  });

  return r;
}
