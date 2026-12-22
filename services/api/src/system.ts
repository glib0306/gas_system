import express from 'express';
import { readFileSync } from 'fs';
import path from 'path';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { pendingFor, submitChangeRequest, type ApplyResult } from './changeRequests.js';
import { ApiError, badRequest } from './errors.js';
import { auth, intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';
import { MFA_PERMISSIONS } from './sessions.js';

/*
 * Administration endpoints (SDD 7.2):
 *  - PUT /roles/:id/permissions files a change request; a second person with
 *    change.approve applies it (SRS Module 15).
 *  - /system/backups shows the backup history that the backup script writes,
 *    and records a restore test done by hand.
 *  - /system/updates records software updates installed from a signed package.
 */

export const ROLE_PERM_ENTITY = 'role_permissions';

/**
 * Powers the system cannot lose: each must stay on at least one role, or no
 * one could manage roles, approve changes, manage users or run the system.
 */
export const KEEP_PERMISSIONS: readonly string[] = ['role.manage', 'change.approve', 'user.manage', 'system.admin'];

export interface RolePermissionChange {
  roleId: number;
  roleCode: string;
  /** The role's permissions when the request was made, sorted. */
  before: string[];
  /** The full new set, sorted. */
  permissions: string[];
  add: string[];
  remove: string[];
}

type Db = Pool | PoolConnection;

async function roleRow(db: Db, id: number, lock = false): Promise<{ id: number; code: string; permissions: string[] } | undefined> {
  const [[role]] = await db.query<RowDataPacket[]>(`SELECT id, code FROM roles WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (role === undefined) return undefined;
  const [perms] = await db.query<RowDataPacket[]>(
    'SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ? ORDER BY p.code',
    [id],
  );
  return { id: Number(role.id), code: role.code as string, permissions: perms.map((p) => p.code as string) };
}

/**
 * Checks a proposed permission set for a role against the rest of the system.
 * Returns a reason to refuse, or undefined.
 */
async function rolePermissionProblem(db: Db, roleId: number, permissions: readonly string[]): Promise<string | undefined> {
  const [known] = await db.query<RowDataPacket[]>('SELECT code FROM permissions');
  const all = new Set(known.map((k) => k.code as string));
  const unknown = permissions.filter((p) => !all.has(p));
  if (unknown.length > 0) return `unknown permission${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`;

  // Keep each critical power on some role that at least one active user holds,
  // or on this role after the change.
  for (const p of KEEP_PERMISSIONS) {
    if (permissions.includes(p)) continue;
    const [[other]] = await db.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM role_permissions rp
         JOIN permissions pm ON pm.id = rp.permission_id
         JOIN user_roles ur ON ur.role_id = rp.role_id
         JOIN users u ON u.id = ur.user_id AND u.status = 'active'
        WHERE pm.code = ? AND rp.role_id <> ?`,
      [p, roleId],
    );
    if (Number((other as RowDataPacket).n) === 0) return `no other role held by an active user has ${p}; removing it would lock everyone out of it`;
  }

  // A role with an MFA permission needs MFA on every user who holds it (SDD 10.3).
  if (permissions.some((p) => MFA_PERMISSIONS.includes(p))) {
    const [users] = await db.query<RowDataPacket[]>(
      'SELECT u.username FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE ur.role_id = ? AND u.mfa_required = 0 ORDER BY u.username',
      [roleId],
    );
    if (users.length > 0) {
      return `the new permissions need MFA, and these users of the role do not have it required: ${users.map((u) => u.username as string).join(', ')}`;
    }
  }
  return undefined;
}

export async function applyRolePermissionChange(conn: PoolConnection, _crId: number, _action: string, payload: unknown): Promise<ApplyResult> {
  const change = payload as RolePermissionChange;
  if (typeof change !== 'object' || change === null || !Number.isInteger(change.roleId) || !Array.isArray(change.permissions)) {
    return { failed: 'the request payload is not a role permission change' };
  }
  const role = await roleRow(conn, change.roleId, true);
  if (role === undefined) return { failed: 'the role no longer exists' };
  if (role.permissions.join(',') !== [...change.before].sort().join(',')) return { failed: `role ${role.code} changed after this request was made` };
  const problem = await rolePermissionProblem(conn, role.id, change.permissions);
  if (problem !== undefined) return { failed: problem };

  await conn.query('DELETE FROM role_permissions WHERE role_id = ?', [role.id]);
  if (change.permissions.length > 0) {
    await conn.query('INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN (?)', [role.id, change.permissions]);
  }
  return {
    entityId: role.id,
    before: { roleCode: role.code, permissions: role.permissions },
    after: { roleCode: role.code, permissions: change.permissions, add: change.add, remove: change.remove },
    action: 'role.permissions_update',
  };
}

/** The running version, from the API package. */
export function runningVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const SHA_RE = /^[0-9a-f]{64}$/;

const backupView = (r: RowDataPacket) => ({
  id: Number(r.id),
  kind: r.kind as string,
  status: r.status as string,
  startedAt: isoTime(r.started_at) as string,
  finishedAt: isoTime(r.finished_at),
  sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
  location: r.location as string | null,
  sha256: r.sha256 as string | null,
  verifiedAt: isoTime(r.verified_at),
  notes: r.notes as string | null,
});

const updateView = (r: RowDataPacket) => ({
  id: Number(r.id),
  version: r.version as string,
  manifestSha256: r.manifest_sha256 as string,
  installedAt: isoTime(r.installed_at) as string,
  hosts: r.hosts as string,
  result: r.result as string,
  notes: r.notes as string | null,
  recordedBy: { id: r.recorded_by as number, displayName: r.recorded_name as string },
  recordedAt: isoTime(r.recorded_at) as string,
});

/** Backups older than this are overdue (SRS: daily full backups). */
export const BACKUP_DUE_MS = 26 * 3_600_000;
/** Restore tests run monthly; a little slack before they count as overdue. */
export const RESTORE_TEST_DUE_MS = 35 * 86_400_000;

export function systemRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, authenticate, requirePerm } = kit;
  const r = express.Router();

  // -------------------------------------------------------------- roles

  r.put('/roles/:id/permissions', authenticate(), requirePerm('role.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id', { max: 65_535 });
    const body = obj(req.body, 'body');
    const list = body.permissions;
    if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || p.length === 0 || p.length > 48)) {
      throw badRequest('permissions must be a list of permission codes');
    }
    const reason = (str(body, 'reason', { min: 5, max: 1000 }) as string).trim();
    const role = await roleRow(pool, id);
    if (role === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such role');
    const permissions = [...new Set(list as string[])].sort();
    const add = permissions.filter((p) => !role.permissions.includes(p));
    const remove = role.permissions.filter((p) => !permissions.includes(p));
    if (add.length === 0 && remove.length === 0) throw new ApiError(409, 'NO_CHANGE', 'the role already has exactly these permissions');
    const problem = await rolePermissionProblem(pool, id, permissions);
    if (problem !== undefined) throw new ApiError(409, 'UNSAFE_CHANGE', problem);
    const pending = await pendingFor(kit, ROLE_PERM_ENTITY);
    const open = pending.find((p) => p.entityId === String(id));
    if (open !== undefined) throw new ApiError(409, 'PENDING', `change request ${open.id} for this role is still waiting for approval`);
    const payload: RolePermissionChange = { roleId: id, roleCode: role.code, before: role.permissions, permissions, add, remove };
    await submitChangeRequest(kit, req, res, { entity: ROLE_PERM_ENTITY, entityId: id, action: 'update', payload, reason });
  });

  r.get('/permissions', authenticate(), requirePerm('role.manage', 'user.manage', 'system.admin'), async (_req, res) => {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT code, description FROM permissions ORDER BY code');
    res.json({ permissions: rows.map((p) => ({ code: p.code as string, description: p.description as string | null })) });
  });

  // ------------------------------------------------------------ backups

  r.get('/system/backups', authenticate(), requirePerm('system.admin'), async (req, res) => {
    const limit = intParam(req.query.limit, 'limit', { max: 500, def: 100 });
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM backup_records ORDER BY started_at DESC, id DESC LIMIT ?', [limit]);
    const [[full]] = await pool.query<RowDataPacket[]>(
      "SELECT * FROM backup_records WHERE kind = 'full' AND status = 'ok' ORDER BY started_at DESC, id DESC LIMIT 1",
    );
    const [[anyOk]] = await pool.query<RowDataPacket[]>(
      "SELECT * FROM backup_records WHERE kind IN ('full', 'incremental') AND status = 'ok' ORDER BY started_at DESC, id DESC LIMIT 1",
    );
    const [[test]] = await pool.query<RowDataPacket[]>("SELECT * FROM backup_records WHERE kind = 'restore_test' ORDER BY started_at DESC, id DESC LIMIT 1");
    const t = kit.now();
    const ageOf = (row: RowDataPacket | undefined) => (row === undefined ? null : t - Date.parse(isoTime(row.finished_at ?? row.started_at) as string));
    const backupAge = ageOf(anyOk);
    const testAge = test !== undefined && test.status === 'ok' ? ageOf(test) : null;
    res.json({
      records: rows.map(backupView),
      lastFull: full === undefined ? null : backupView(full),
      lastBackup: anyOk === undefined ? null : backupView(anyOk),
      lastRestoreTest: test === undefined ? null : backupView(test),
      backupOverdue: backupAge === null || backupAge > BACKUP_DUE_MS,
      restoreTestOverdue: testAge === null || testAge > RESTORE_TEST_DUE_MS,
    });
  });

  // A restore test done by hand, for sites that do not run the scripted one.
  r.post('/system/backups/restore-tests', authenticate(), requirePerm('system.admin'), async (req, res) => {
    const a = auth(res);
    const body = obj(req.body, 'body');
    const status = str(body, 'status', { max: 8 }) as string;
    if (status !== 'ok' && status !== 'failed') throw badRequest('status must be ok or failed');
    const startedAt = parseTime(body.startedAt, 'startedAt');
    const finishedAt = parseTime(body.finishedAt, 'finishedAt');
    if (finishedAt < startedAt) throw badRequest('finishedAt is before startedAt');
    if (finishedAt > kit.now() + 60_000) throw badRequest('finishedAt is in the future');
    const notes = (str(body, 'notes', { min: 5, max: 2000 }) as string).trim();
    const backupId = body.backupId === undefined || body.backupId === null ? null : intParam(body.backupId, 'backupId');
    if (backupId !== null) {
      const [[b]] = await pool.query<RowDataPacket[]>("SELECT id FROM backup_records WHERE id = ? AND kind IN ('full', 'incremental') AND status = 'ok'", [
        backupId,
      ]);
      if (b === undefined) throw badRequest('backupId is not a successful backup');
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query<ResultSetHeader>(
        "INSERT INTO backup_records (kind, started_at, finished_at, status, notes) VALUES ('restore_test', ?, ?, ?, ?)",
        [toSqlDateTime(startedAt), toSqlDateTime(finishedAt), status, `recorded by ${a.session.username}: ${notes}`],
      );
      if (backupId !== null && status === 'ok') {
        await conn.query('UPDATE backup_records SET verified_at = ? WHERE id = ?', [toSqlDateTime(finishedAt), backupId]);
      }
      await kit.audit(
        req,
        res,
        {
          userId: a.session.userId,
          action: 'backup.restore_test_recorded',
          entity: 'backup_records',
          entityId: String(ins.insertId),
          after: { status, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(), backupId, notes },
        },
        conn,
      );
      await conn.commit();
      const [[row]] = await pool.query<RowDataPacket[]>('SELECT * FROM backup_records WHERE id = ?', [ins.insertId]);
      res.status(201).json(backupView(row as RowDataPacket));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // ------------------------------------------------------------ updates

  const UPDATE_SELECT = 'SELECT su.*, u.display_name AS recorded_name FROM software_updates su JOIN users u ON u.id = su.recorded_by';

  r.get('/system/updates', authenticate(), requirePerm('system.admin'), async (_req, res) => {
    const [rows] = await pool.query<RowDataPacket[]>(`${UPDATE_SELECT} ORDER BY su.installed_at DESC, su.id DESC LIMIT 200`);
    res.json({ runningVersion: runningVersion(), updates: rows.map(updateView) });
  });

  r.post('/system/updates', authenticate(), requirePerm('system.admin'), async (req, res) => {
    const a = auth(res);
    const body = obj(req.body, 'body');
    const version = str(body, 'version', { max: 32 }) as string;
    if (!VERSION_RE.test(version)) throw badRequest('version must look like 1.2.3');
    const sha = (str(body, 'manifestSha256', { max: 64 }) as string).toLowerCase();
    if (!SHA_RE.test(sha)) throw badRequest('manifestSha256 must be 64 hex characters');
    const installedAt = parseTime(body.installedAt, 'installedAt');
    if (installedAt > kit.now() + 60_000) throw badRequest('installedAt is in the future');
    const hosts = (str(body, 'hosts', { min: 1, max: 255 }) as string).trim();
    const result = str(body, 'result', { max: 16 }) as string;
    if (!['installed', 'rolled_back', 'failed'].includes(result)) throw badRequest('result must be installed, rolled_back or failed');
    const notes = str(body, 'notes', { max: 2000, optional: true }) ?? null;
    if (result !== 'installed' && (notes === null || notes.trim().length < 5)) throw badRequest('say what went wrong in notes');
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query<ResultSetHeader>(
        'INSERT INTO software_updates (version, manifest_sha256, installed_at, hosts, result, notes, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [version, sha, toSqlDateTime(installedAt), hosts, result, notes, a.session.userId, toSqlDateTime(kit.now())],
      );
      await kit.audit(
        req,
        res,
        {
          userId: a.session.userId,
          action: 'system.update_recorded',
          entity: 'software_updates',
          entityId: String(ins.insertId),
          after: { version, manifestSha256: sha, installedAt: new Date(installedAt).toISOString(), hosts, result, notes },
        },
        conn,
      );
      await conn.commit();
      const [[row]] = await pool.query<RowDataPacket[]>(`${UPDATE_SELECT} WHERE su.id = ?`, [ins.insertId]);
      res.status(201).json(updateView(row as RowDataPacket));
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  return r;
}
