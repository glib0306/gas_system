import express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { pendingFor, submitChangeRequest, type ApplyResult } from './changeRequests.js';
import { ApiError, badRequest } from './errors.js';
import { auth, bool, intParam, isoTime, num, obj, str, type RouteKit } from './routeKit.js';

/*
 * Emergency contacts and approved emergency procedures (SRS 6.3, FR-010 item 4).
 * Contacts are kept directly by holders of incident.manage, with an audit
 * record. Procedures are instructions people follow in an emergency, so a new
 * procedure or a new version is a change request that a second person with
 * change.approve approves. Each approval adds a version; old versions stay.
 */

export const PROCEDURE_ENTITY = 'emergency_procedures';
/** Who may read the emergency dashboard. */
export const EMERGENCY_READ = ['incident.manage', 'leak.confirm', 'alarm.view', 'monitor.view'];

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;

export interface ProcedureSpec {
  code: string;
  title: string;
  body: string;
  zoneId: number | null;
  active: boolean;
}

export interface ProcedureChange {
  spec: ProcedureSpec;
  /** Version the requester saw; null for a new procedure. */
  baseVersion: number | null;
}

export function validateProcedure(o: Record<string, unknown>): ProcedureSpec {
  const code = str(o, 'code', { max: 32 }) as string;
  if (!CODE_RE.test(code)) throw badRequest('code must be 2 to 32 capital letters, digits, - or _');
  const zone = o.zoneId;
  if (zone !== null && zone !== undefined && (typeof zone !== 'number' || !Number.isInteger(zone) || zone <= 0)) throw badRequest('zoneId must be a zone id or null');
  const active = bool(o, 'active');
  return {
    code,
    title: (str(o, 'title', { min: 3, max: 255 }) as string).trim(),
    body: str(o, 'body', { min: 10, max: 20_000 }) as string,
    zoneId: (zone as number | null | undefined) ?? null,
    active: active ?? true,
  };
}

const procedureView = (r: RowDataPacket) => ({
  id: Number(r.id),
  code: r.code as string,
  version: r.version as number,
  title: r.title as string,
  body: r.body as string,
  zoneId: r.zone_id as number | null,
  zoneCode: (r.zone_code as string | null) ?? null,
  active: r.active === 1,
  approvedAt: isoTime(r.approved_at) as string,
  changeRequestId: Number(r.approved_change_request_id),
});

export type ProcedureView = ReturnType<typeof procedureView>;

const LATEST = `SELECT p.*, z.code AS zone_code FROM emergency_procedures p LEFT JOIN zones z ON z.id = p.zone_id
  WHERE p.version = (SELECT MAX(p2.version) FROM emergency_procedures p2 WHERE p2.code = p.code)`;

type Db = PoolConnection | RouteKit['pool'];

/** The newest version of each active procedure that applies to these zones (or to every zone). */
export async function proceduresFor(db: Db, zoneIds: number[]): Promise<ProcedureView[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `${LATEST} AND p.active = 1 AND (p.zone_id IS NULL${zoneIds.length > 0 ? ' OR p.zone_id IN (?)' : ''}) ORDER BY p.zone_id IS NOT NULL DESC, p.code`,
    zoneIds.length > 0 ? [zoneIds] : [],
  );
  return rows.map(procedureView);
}

async function checkZone(db: Db, zoneId: number | null): Promise<void> {
  if (zoneId === null) return;
  const [[z]] = await db.query<RowDataPacket[]>('SELECT id FROM zones WHERE id = ?', [zoneId]);
  if (z === undefined) throw badRequest(`zone ${zoneId} not found`);
}

/** Applies an approved procedure change: adds the next version. */
export async function applyProcedureChange(conn: PoolConnection, crId: number, action: string, payload: unknown, t: number): Promise<ApplyResult> {
  const change = payload as ProcedureChange;
  let spec: ProcedureSpec;
  try {
    spec = validateProcedure(change.spec as unknown as Record<string, unknown>);
    await checkZone(conn, spec.zoneId);
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
  const [[cur]] = await conn.query<RowDataPacket[]>(`${LATEST} AND p.code = ? FOR UPDATE`, [spec.code]);
  const curVersion = cur === undefined ? null : (cur.version as number);
  if (action === 'create' && curVersion !== null) return { failed: `procedure ${spec.code} already exists` };
  if (action === 'update' && curVersion !== change.baseVersion) return { failed: `procedure ${spec.code} changed after this request was made` };
  const version = (curVersion ?? 0) + 1;
  const [ins] = await conn.query<ResultSetHeader>(
    'INSERT INTO emergency_procedures (code, version, title, body, zone_id, active, approved_change_request_id, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [spec.code, version, spec.title, spec.body, spec.zoneId, spec.active, crId, toSqlDateTime(t)],
  );
  // Only the newest version is ever shown; older ones stay for the record.
  await conn.query('UPDATE emergency_procedures SET active = 0 WHERE code = ? AND version < ?', [spec.code, version]);
  return {
    entityId: ins.insertId,
    before: cur === undefined ? null : procedureView(cur),
    after: { ...spec, version },
    action: `emergency_procedure.${action}`,
  };
}

const contactView = (r: RowDataPacket) => ({
  id: r.id as number,
  name: r.name as string,
  roleTitle: r.role_title as string,
  phone: r.phone as string,
  altPhone: r.alt_phone as string | null,
  email: r.email as string | null,
  facilityId: r.facility_id as number | null,
  sortOrder: r.sort_order as number,
  active: r.active === 1,
  updatedAt: isoTime(r.updated_at) as string,
});

const PHONE_RE = /^[0-9+()\- ./]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

function contactFields(o: Record<string, unknown>, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const text = (key: string, col: string, max: number) => {
    if (o[key] === undefined && partial) return;
    out[col] = (str(o, key, { max }) as string).trim();
  };
  text('name', 'name', 128);
  text('roleTitle', 'role_title', 128);
  if (!(o.phone === undefined && partial)) {
    const p = str(o, 'phone', { max: 32 }) as string;
    if (!PHONE_RE.test(p)) throw badRequest('phone may hold digits, spaces and + ( ) - . / only');
    out.phone = p;
  }
  for (const [key, col, re, what] of [
    ['altPhone', 'alt_phone', PHONE_RE, 'altPhone may hold digits, spaces and + ( ) - . / only'],
    ['email', 'email', EMAIL_RE, 'email is not a mail address'],
  ] as const) {
    const v = o[key];
    if (v === undefined) continue;
    if (v === null || v === '') out[col] = null;
    else if (typeof v !== 'string' || v.length > 255 || !re.test(v)) throw badRequest(what);
    else out[col] = v;
  }
  if (o.facilityId !== undefined) out.facility_id = o.facilityId === null ? null : intParam(o.facilityId, 'facilityId');
  const order = num(o, 'sortOrder', { min: 0, max: 65535, int: true });
  if (order !== undefined) out.sort_order = order;
  const active = bool(o, 'active');
  if (active !== undefined) out.active = active;
  for (const k of Object.keys(o)) {
    if (!['name', 'roleTitle', 'phone', 'altPhone', 'email', 'facilityId', 'sortOrder', 'active'].includes(k)) throw badRequest(`unknown field ${k}`);
  }
  return out;
}

export function proceduresRouter(kit: RouteKit): express.Router {
  const { pool, authenticate, requirePerm, audit } = kit;
  const r = express.Router();

  r.get('/emergency-contacts', authenticate(), requirePerm(...EMERGENCY_READ), async (req, res) => {
    const all = req.query.all === '1';
    const [rows] = await pool.query<RowDataPacket[]>(`SELECT * FROM emergency_contacts${all ? '' : ' WHERE active = 1'} ORDER BY sort_order, name`);
    res.json({ contacts: rows.map(contactView) });
  });

  r.post('/emergency-contacts', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const fields = contactFields(obj(req.body, 'body'), false);
    const cols = Object.keys(fields);
    const [ins] = await pool.query<ResultSetHeader>(`INSERT INTO emergency_contacts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => fields[c]));
    const [[row]] = await pool.query<RowDataPacket[]>('SELECT * FROM emergency_contacts WHERE id = ?', [ins.insertId]);
    const view = contactView(row as RowDataPacket);
    await audit(req, res, { userId: auth(res).session.userId, action: 'emergency_contact.create', entity: 'emergency_contact', entityId: String(view.id), after: view });
    res.status(201).json(view);
  });

  r.patch('/emergency-contacts/:id', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const fields = contactFields(obj(req.body, 'body'), true);
    const cols = Object.keys(fields);
    if (cols.length === 0) throw badRequest('nothing to change');
    const [[before]] = await pool.query<RowDataPacket[]>('SELECT * FROM emergency_contacts WHERE id = ?', [id]);
    if (before === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such contact');
    await pool.query(`UPDATE emergency_contacts SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => fields[c]), id]);
    const [[row]] = await pool.query<RowDataPacket[]>('SELECT * FROM emergency_contacts WHERE id = ?', [id]);
    const view = contactView(row as RowDataPacket);
    await audit(req, res, { userId: auth(res).session.userId, action: 'emergency_contact.update', entity: 'emergency_contact', entityId: String(id), before: contactView(before), after: view });
    res.json(view);
  });

  r.get('/emergency-procedures', authenticate(), requirePerm(...EMERGENCY_READ), async (req, res) => {
    if (req.query.code !== undefined) {
      // Every version of one procedure, newest first.
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT p.*, z.code AS zone_code FROM emergency_procedures p LEFT JOIN zones z ON z.id = p.zone_id WHERE p.code = ? ORDER BY p.version DESC',
        [String(req.query.code)],
      );
      res.json({ procedures: rows.map(procedureView) });
      return;
    }
    const all = req.query.all === '1';
    const [rows] = await pool.query<RowDataPacket[]>(`${LATEST}${all ? '' : ' AND p.active = 1'} ORDER BY p.code`);
    res.json({ procedures: rows.map(procedureView) });
  });

  const noPending = async (code: string) => {
    const pending = await pendingFor(kit, PROCEDURE_ENTITY);
    const p = pending.find((x) => (x.payload as ProcedureChange | null)?.spec?.code === code);
    if (p !== undefined) throw new ApiError(409, 'PENDING', `change request ${p.id} for ${code} is waiting for approval`);
  };

  r.post('/emergency-procedures', authenticate(), requirePerm('incident.manage', 'change.request'), async (req, res) => {
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const { reason: _r, ...rest } = body;
    const spec = validateProcedure(rest);
    await checkZone(pool, spec.zoneId);
    const [[cur]] = await pool.query<RowDataPacket[]>('SELECT id FROM emergency_procedures WHERE code = ? LIMIT 1', [spec.code]);
    if (cur !== undefined) throw new ApiError(409, 'EXISTS', `procedure ${spec.code} exists; change it instead`);
    await noPending(spec.code);
    const change: ProcedureChange = { spec, baseVersion: null };
    await submitChangeRequest(kit, req, res, { entity: PROCEDURE_ENTITY, entityId: spec.code, action: 'create', payload: change, reason });
  });

  r.patch('/emergency-procedures/:code', authenticate(), requirePerm('incident.manage', 'change.request'), async (req, res) => {
    const code = req.params.code as string;
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const baseVersion = intParam(body.baseVersion, 'baseVersion');
    const changes = obj(body.changes, 'changes');
    const [[cur]] = await pool.query<RowDataPacket[]>(`${LATEST} AND p.code = ?`, [code]);
    if (cur === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such procedure');
    if (cur.version !== baseVersion) throw new ApiError(409, 'STALE_VERSION', `the procedure is at version ${cur.version as number}; reload it and try again`);
    const before = procedureView(cur);
    if (changes.code !== undefined && changes.code !== code) throw badRequest('the code cannot change');
    const spec = validateProcedure({ code, title: before.title, body: before.body, zoneId: before.zoneId, active: before.active, ...changes });
    if (spec.title === before.title && spec.body === before.body && spec.zoneId === before.zoneId && spec.active === before.active) throw badRequest('the change does not change anything');
    await checkZone(pool, spec.zoneId);
    await noPending(code);
    const change: ProcedureChange = { spec, baseVersion };
    await submitChangeRequest(kit, req, res, { entity: PROCEDURE_ENTITY, entityId: code, action: 'update', payload: change, reason });
  });

  return r;
}
