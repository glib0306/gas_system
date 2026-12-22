import express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, toSqlDateTime } from '@igpms/shared';
import { crudRouter, type ResourceSpec } from './crud.js';
import { ApiError, badRequest } from './errors.js';
import { EXPOSURE_METHOD, estimateExposure, type ExposureLimitSet, type PresenceSpan, type ZoneMinutes } from './exposure.js';
import { auth, intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';

/*
 * Workers, training and exposure (SRS FR-013, SDD 7.2). Personal data is
 * sensitive (FR-013 item 6): badge numbers and account links are shown only to
 * holders of personnel.manage; incident staff see names for roll calls.
 * Exposure results are calculated by the zone estimate method in exposure.ts
 * and stored with the limit source and version.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WORKER_READ = ['personnel.manage', 'exposure.view', 'incident.manage'];
const DAY = 86_400_000;
type Db = PoolConnection | RouteKit['pool'];

function date(body: Record<string, unknown>, key: string, optional = false): string | null | undefined {
  const v = body[key];
  if (v === undefined) {
    if (optional) return undefined;
    throw badRequest(`${key} is required`);
  }
  if (v === null && optional) return null;
  if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw badRequest(`${key} must be a date like 2026-12-31`);
  return v;
}

function onlyKeys(body: Record<string, unknown>, keys: string[]): void {
  for (const k of Object.keys(body)) if (!keys.includes(k)) throw badRequest(`unknown field ${k}`);
}

const workerView = (r: RowDataPacket, full: boolean, today: string) => ({
  id: r.id as number,
  employeeNo: r.employee_no as string,
  fullName: r.full_name as string,
  facilityId: r.facility_id as number,
  facilityCode: r.facility_code as string,
  status: r.status as string,
  trainingExpired: Number(r.training_expired ?? 0),
  nextTrainingExpiry: r.next_expiry === null || r.next_expiry === undefined ? null : String(r.next_expiry).slice(0, 10),
  ...(full ? { badgeId: r.badge_id as string | null, userId: r.user_id as number | null } : {}),
  today,
});

const WORKER_SELECT = (today: string) => `SELECT w.*, f.code AS facility_code,
    (SELECT COUNT(*) FROM worker_training t WHERE t.worker_id = w.id AND t.expires_on < '${today}') AS training_expired,
    (SELECT MIN(t.expires_on) FROM worker_training t WHERE t.worker_id = w.id AND t.expires_on >= '${today}') AS next_expiry
  FROM workers w JOIN facilities f ON f.id = w.facility_id`;

const trainingView = (r: RowDataPacket, today: string) => ({
  id: Number(r.id),
  workerId: r.worker_id as number,
  course: r.course as string,
  completedOn: String(r.completed_on).slice(0, 10),
  expiresOn: r.expires_on === null ? null : String(r.expires_on).slice(0, 10),
  expired: r.expires_on !== null && String(r.expires_on).slice(0, 10) < today,
  certificatePath: r.certificate_path as string | null,
});

function docPath(body: Record<string, unknown>, key: string): string | null | undefined {
  const v = str(body, key, { max: 255, optional: true });
  if (v === undefined) return body[key] === null ? null : undefined;
  if (v.includes('..') || v.startsWith('/') || v.includes('\\') || /^[a-z]+:/i.test(v)) throw badRequest(`${key} must be a relative name in the document store`);
  return v;
}

export const EXPOSURE_LIMIT_SPEC: ResourceSpec = {
  path: 'exposure-limits',
  table: 'exposure_limits',
  entity: 'exposure_limits',
  readPerms: ['exposure.view', 'exposure.view_own', 'personnel.manage'],
  writePerms: ['personnel.manage'],
  order: 't.gas_code, t.limit_type, t.source, t.source_version',
  fields: [
    { key: 'gasCode', col: 'gas_code', kind: 'text', required: true, immutable: true, max: 16, pattern: /^[A-Za-z0-9]+$/ },
    { key: 'limitType', col: 'limit_type', kind: 'enum', required: true, immutable: true, values: ['TWA8', 'STEL15', 'CEILING'] },
    { key: 'value', col: 'value', kind: 'num', required: true, min: 0 },
    { key: 'unit', col: 'unit', kind: 'text', required: true, max: 16 },
    { key: 'source', col: 'source', kind: 'text', required: true, immutable: true, max: 32 },
    { key: 'sourceVersion', col: 'source_version', kind: 'text', required: true, immutable: true, max: 32 },
    { key: 'jurisdiction', col: 'jurisdiction', kind: 'text', required: true, max: 32 },
  ],
};

interface LimitRow {
  id: number;
  gas: string;
  type: 'TWA8' | 'STEL15' | 'CEILING';
  value: number;
  unit: string;
  version: string;
}

/** The newest version of each limit for each gas in one source, such as ACGIH TLV. */
async function limitsFor(db: Db, source: string): Promise<Map<string, LimitRow[]>> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT * FROM exposure_limits WHERE source = ? ORDER BY gas_code, limit_type, source_version DESC', [source]);
  const out = new Map<string, LimitRow[]>();
  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${r.gas_code as string}/${r.limit_type as string}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = out.get(r.gas_code as string) ?? [];
    list.push({ id: r.id as number, gas: r.gas_code as string, type: r.limit_type as LimitRow['type'], value: Number(r.value), unit: r.unit as string, version: r.source_version as string });
    out.set(r.gas_code as string, list);
  }
  return out;
}

export function personnelRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();
  const today = () => new Date(now()).toISOString().slice(0, 10);
  r.use(crudRouter(kit, [EXPOSURE_LIMIT_SPEC]));

  const inTx = async <T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (err) {
      await conn.rollback().catch(() => {});
      const e = err as { errno?: number };
      if (e.errno === 1062) throw new ApiError(409, 'DUPLICATE', 'another worker already has that employee number or badge');
      throw err;
    } finally {
      conn.release();
    }
  };

  // ------------------------------------------------------------ workers

  r.get('/workers', authenticate(), requirePerm(...WORKER_READ), async (req, res) => {
    const full = auth(res).permissions.has('personnel.manage');
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (req.query.facilityId !== undefined) {
      where.push('w.facility_id = ?');
      params.push(intParam(req.query.facilityId, 'facilityId'));
    }
    const status = (req.query.status as string | undefined) ?? 'active';
    if (!['active', 'inactive', 'all'].includes(status)) throw badRequest('status must be active, inactive or all');
    if (status !== 'all') {
      where.push('w.status = ?');
      params.push(status);
    }
    const d = today();
    const [rows] = await pool.query<RowDataPacket[]>(`${WORKER_SELECT(d)} WHERE ${where.join(' AND ')} ORDER BY w.full_name LIMIT 10000`, params);
    res.json({ workers: rows.map((w) => workerView(w, full, d)) });
  });

  const loadWorker = async (db: Db, id: number) => {
    const [[w]] = await db.query<RowDataPacket[]>(`${WORKER_SELECT(today())} WHERE w.id = ?`, [id]);
    if (w === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such worker');
    return w;
  };

  r.get('/workers/:id(\\d+)', authenticate(), requirePerm(...WORKER_READ), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const full = auth(res).permissions.has('personnel.manage');
    const w = await loadWorker(pool, id);
    const d = today();
    const [training] = await pool.query<RowDataPacket[]>('SELECT * FROM worker_training WHERE worker_id = ? ORDER BY completed_on DESC, id DESC', [id]);
    res.json({ ...workerView(w, full, d), training: training.map((t) => trainingView(t, d)) });
  });

  const workerFields = async (db: Db, body: Record<string, unknown>, create: boolean) => {
    onlyKeys(body, ['employeeNo', 'fullName', 'badgeId', 'userId', 'facilityId', 'status']);
    const out: Record<string, unknown> = {};
    const emp = str(body, 'employeeNo', { max: 32, optional: !create });
    if (emp !== undefined) out.employee_no = emp.trim();
    const name = str(body, 'fullName', { min: 2, max: 128, optional: !create });
    if (name !== undefined) out.full_name = name.trim();
    if (body.badgeId !== undefined) out.badge_id = body.badgeId === null || body.badgeId === '' ? null : (str(body, 'badgeId', { max: 64 }) as string).trim();
    if (body.userId !== undefined) {
      out.user_id = body.userId === null ? null : intParam(body.userId, 'userId');
      if (out.user_id !== null) {
        const [[u]] = await db.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ?', [out.user_id]);
        if (u === undefined) throw badRequest(`user ${String(out.user_id)} not found`);
      }
    }
    if (body.facilityId !== undefined || create) {
      out.facility_id = intParam(body.facilityId, 'facilityId');
      const [[f]] = await db.query<RowDataPacket[]>('SELECT id FROM facilities WHERE id = ?', [out.facility_id]);
      if (f === undefined) throw badRequest(`facility ${String(out.facility_id)} not found`);
    }
    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'inactive') throw badRequest('status must be active or inactive');
      out.status = body.status;
    }
    return out;
  };

  r.post('/workers', authenticate(), requirePerm('personnel.manage'), async (req, res) => {
    const body = obj(req.body, 'body');
    const fields = await workerFields(pool, body, true);
    const { session } = auth(res);
    const view = await inTx(async (conn) => {
      const cols = Object.keys(fields);
      const [ins] = await conn.query<ResultSetHeader>(`INSERT INTO workers (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => fields[c]));
      const v = workerView(await loadWorker(conn, ins.insertId), true, today());
      await audit(req, res, { userId: session.userId, action: 'worker.create', entity: 'worker', entityId: String(ins.insertId), after: v }, conn);
      return v;
    });
    res.status(201).json(view);
  });

  r.patch('/workers/:id(\\d+)', authenticate(), requirePerm('personnel.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const fields = await workerFields(pool, obj(req.body, 'body'), false);
    if (Object.keys(fields).length === 0) throw badRequest('nothing to change');
    const { session } = auth(res);
    const view = await inTx(async (conn) => {
      const before = workerView(await loadWorker(conn, id), true, today());
      const cols = Object.keys(fields);
      await conn.query(`UPDATE workers SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => fields[c]), id]);
      const after = workerView(await loadWorker(conn, id), true, today());
      await audit(req, res, { userId: session.userId, action: 'worker.update', entity: 'worker', entityId: String(id), before, after }, conn);
      return after;
    });
    res.json(view);
  });

  r.get('/workers/:id(\\d+)/training', authenticate(), requirePerm(...WORKER_READ), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    await loadWorker(pool, id);
    const d = today();
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM worker_training WHERE worker_id = ? ORDER BY completed_on DESC, id DESC', [id]);
    res.json({ training: rows.map((t) => trainingView(t, d)) });
  });

  const trainingFields = (body: Record<string, unknown>, create: boolean) => {
    onlyKeys(body, ['course', 'completedOn', 'expiresOn', 'certificatePath']);
    const out: Record<string, unknown> = {};
    const course = str(body, 'course', { min: 2, max: 128, optional: !create });
    if (course !== undefined) out.course = course.trim();
    const done = date(body, 'completedOn', !create);
    if (done !== undefined && done !== null) out.completed_on = done;
    const exp = date(body, 'expiresOn', true);
    if (exp !== undefined) out.expires_on = exp;
    const cert = docPath(body, 'certificatePath');
    if (cert !== undefined) out.certificate_path = cert;
    return out;
  };

  r.post('/workers/:id(\\d+)/training', authenticate(), requirePerm('personnel.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const fields = trainingFields(obj(req.body, 'body'), true);
    if (fields.expires_on !== undefined && fields.expires_on !== null && (fields.expires_on as string) <= (fields.completed_on as string)) throw badRequest('expiresOn must be after completedOn');
    const { session } = auth(res);
    const view = await inTx(async (conn) => {
      await loadWorker(conn, id);
      const cols = Object.keys(fields);
      const [ins] = await conn.query<ResultSetHeader>(`INSERT INTO worker_training (worker_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`, [id, ...cols.map((c) => fields[c])]);
      const [[row]] = await conn.query<RowDataPacket[]>('SELECT * FROM worker_training WHERE id = ?', [ins.insertId]);
      const v = trainingView(row as RowDataPacket, today());
      await audit(req, res, { userId: session.userId, action: 'worker.training.create', entity: 'worker_training', entityId: String(ins.insertId), after: v }, conn);
      return v;
    });
    res.status(201).json(view);
  });

  r.patch('/workers/:id(\\d+)/training/:tid(\\d+)', authenticate(), requirePerm('personnel.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const tid = intParam(req.params.tid, 'tid');
    const fields = trainingFields(obj(req.body, 'body'), false);
    if (Object.keys(fields).length === 0) throw badRequest('nothing to change');
    const { session } = auth(res);
    const view = await inTx(async (conn) => {
      const [[cur]] = await conn.query<RowDataPacket[]>('SELECT * FROM worker_training WHERE id = ? AND worker_id = ? FOR UPDATE', [tid, id]);
      if (cur === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such training record for this worker');
      const before = trainingView(cur, today());
      const merged = { completed_on: before.completedOn, expires_on: before.expiresOn, ...fields };
      if (merged.expires_on !== null && (merged.expires_on as string) <= (merged.completed_on as string)) throw badRequest('expiresOn must be after completedOn');
      const cols = Object.keys(fields);
      await conn.query(`UPDATE worker_training SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => fields[c]), tid]);
      const [[row]] = await conn.query<RowDataPacket[]>('SELECT * FROM worker_training WHERE id = ?', [tid]);
      const after = trainingView(row as RowDataPacket, today());
      await audit(req, res, { userId: session.userId, action: 'worker.training.update', entity: 'worker_training', entityId: String(tid), before, after }, conn);
      return after;
    });
    res.json(view);
  });

  // ------------------------------------------------------------ exposure

  const exposureView = (x: RowDataPacket) => ({
    id: Number(x.id),
    workerId: x.worker_id as number,
    workerName: x.full_name as string,
    employeeNo: x.employee_no as string,
    gasCode: x.gas_code as string,
    periodStart: isoTime(x.period_start) as string,
    periodEnd: isoTime(x.period_end) as string,
    twa8: x.twa8 === null ? null : Number(x.twa8),
    stel15Max: x.stel15_max === null ? null : Number(x.stel15_max),
    unit: x.unit as string,
    limit: { id: x.limit_id as number, type: x.limit_type as string, value: Number(x.limit_value), source: x.limit_source as string, version: x.limit_version as string },
    method: x.method as string,
    dataSource: x.data_source as string,
    exceeded: x.exceeded === 1,
    detail: (typeof x.detail === 'string' ? JSON.parse(x.detail) : x.detail) as unknown,
    computedAt: isoTime(x.computed_at),
  });

  r.get('/exposure', authenticate(), async (req, res) => {
    const a = auth(res);
    const all = a.permissions.has('exposure.view');
    if (!all && !a.permissions.has('exposure.view_own')) {
      requirePerm('exposure.view', 'exposure.view_own')(req, res, () => undefined);
    }
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (!all) {
      where.push('w.user_id = ?');
      params.push(a.session.userId);
    }
    if (req.query.workerId !== undefined) {
      where.push('e.worker_id = ?');
      params.push(intParam(req.query.workerId, 'workerId'));
    }
    if (req.query.from !== undefined) {
      where.push('e.period_end > ?');
      params.push(toSqlDateTime(parseTime(req.query.from, 'from')));
    }
    if (req.query.to !== undefined) {
      where.push('e.period_start < ?');
      params.push(toSqlDateTime(parseTime(req.query.to, 'to')));
    }
    if (req.query.exceeded === '1') where.push('e.exceeded = 1');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT e.*, w.full_name, w.employee_no, l.limit_type, l.value AS limit_value, l.source AS limit_source, l.source_version AS limit_version
         FROM exposure_results e JOIN workers w ON w.id = e.worker_id JOIN exposure_limits l ON l.id = e.limit_id
        WHERE ${where.join(' AND ')} ORDER BY e.period_start DESC, w.full_name, e.gas_code LIMIT 5000`,
      params,
    );
    res.json({ results: rows.map(exposureView) });
  });

  r.post('/exposure/calculate', authenticate(), requirePerm('exposure.view'), async (req, res) => {
    const body = obj(req.body, 'body');
    onlyKeys(body, ['date', 'from', 'to', 'workerIds', 'gases', 'limitSource']);
    let from: number;
    let to: number;
    if (body.date !== undefined) {
      const d = date(body, 'date') as string;
      from = Date.parse(`${d}T00:00:00Z`);
      to = from + DAY;
    } else {
      from = parseTime(body.from, 'from');
      to = parseTime(body.to, 'to');
    }
    if (to <= from || to - from > DAY) throw badRequest('the period must be longer than zero and at most 24 hours');
    if (to > now()) throw badRequest('the period has not ended yet');
    const source = (str(body, 'limitSource', { max: 32 }) as string).trim();
    const limits = await limitsFor(pool, source);
    if (limits.size === 0) throw badRequest(`no exposure limits from source ${source}`);
    const gases = body.gases === undefined ? [...limits.keys()] : (Array.isArray(body.gases) ? body.gases : []).map(String);
    for (const g of gases) if (!limits.has(g)) throw badRequest(`no ${source} limit for ${g}`);
    const workerIds = body.workerIds === undefined ? null : (Array.isArray(body.workerIds) ? body.workerIds : [null]).map((w: unknown) => intParam(w, 'workerIds'));

    // Presence overlapping the period.
    const [pres] = await pool.query<RowDataPacket[]>(
      `SELECT worker_id, zone_id, entered_at, exited_at FROM zone_presence
        WHERE entered_at < ? AND (exited_at IS NULL OR exited_at > ?)${workerIds === null ? '' : ' AND worker_id IN (?)'}`,
      workerIds === null ? [toSqlDateTime(to), toSqlDateTime(from)] : [toSqlDateTime(to), toSqlDateTime(from), workerIds.length === 0 ? [0] : workerIds],
    );
    const byWorker = new Map<number, PresenceSpan[]>();
    for (const p of pres) {
      const list = byWorker.get(p.worker_id as number) ?? [];
      list.push({ zoneId: p.zone_id as number, from: fromSqlDateTime(p.entered_at as string), to: p.exited_at === null ? null : fromSqlDateTime(p.exited_at as string) });
      byWorker.set(p.worker_id as number, list);
    }
    const { session } = auth(res);
    const t = now();
    const results: { workerId: number; gas: string; twa8: number; stel15Max: number; exceeded: boolean }[] = [];
    for (const gas of gases) {
      const lims = limits.get(gas) as LimitRow[];
      const main = lims.find((l) => l.type === 'TWA8') ?? lims.find((l) => l.type === 'STEL15') ?? (lims[0] as LimitRow);
      const set: ExposureLimitSet = {};
      for (const l of lims) if (l.unit === main.unit) set[l.type] = l.value;
      // Detector minutes for this gas, in the limit's unit, with at least one usable sample.
      const [mins] = await pool.query<RowDataPacket[]>(
        `SELECT d.zone_id, r.ts, MAX(r.v_avg) AS v_avg, MAX(r.v_max) AS v_max
           FROM readings_1m r JOIN channels c ON c.id = r.channel_id JOIN devices d ON d.id = c.device_id
          WHERE c.gas_code = ? AND c.unit = ? AND c.measurement_type = 'concentration'
            AND r.ts >= ? AND r.ts < ? AND r.n_good > 0 AND r.v_avg IS NOT NULL
          GROUP BY d.zone_id, r.ts`,
        [gas, main.unit, toSqlDateTime(from), toSqlDateTime(to)],
      );
      const zm: ZoneMinutes = new Map();
      for (const m of mins) {
        const z = zm.get(m.zone_id as number) ?? new Map<number, { avg: number; max: number }>();
        z.set(fromSqlDateTime(m.ts as string), { avg: Number(m.v_avg), max: Number(m.v_max ?? m.v_avg) });
        zm.set(m.zone_id as number, z);
      }
      for (const [workerId, spans] of byWorker) {
        const e = estimateExposure(spans, zm, from, to, set);
        if (e.minutesInZones === 0) continue;
        const detail = {
          minutesInPeriod: e.minutesInPeriod,
          minutesInZones: e.minutesInZones,
          minutesWithoutData: e.minutesWithoutData,
          peak: e.peak,
          exceededLimits: e.exceededLimits,
          limits: lims.filter((l) => l.unit === main.unit).map((l) => ({ id: l.id, type: l.type, value: l.value, unit: l.unit, version: l.version })),
          limitSource: source,
        };
        await pool.query(
          `INSERT INTO exposure_results (worker_id, gas_code, period_start, period_end, twa8, stel15_max, unit, limit_id, method, data_source, exceeded, detail, computed_at, computed_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'zone_estimate', ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE twa8 = VALUES(twa8), stel15_max = VALUES(stel15_max), unit = VALUES(unit), limit_id = VALUES(limit_id), method = VALUES(method),
             exceeded = VALUES(exceeded), detail = VALUES(detail), computed_at = VALUES(computed_at), computed_by = VALUES(computed_by)`,
          [workerId, gas, toSqlDateTime(from), toSqlDateTime(to), e.twa8, e.stel15Max, main.unit, main.id, EXPOSURE_METHOD, e.exceeded, JSON.stringify(detail), toSqlDateTime(t), session.userId],
        );
        results.push({ workerId, gas, twa8: e.twa8, stel15Max: e.stel15Max, exceeded: e.exceeded });
      }
    }
    await audit(req, res, {
      userId: session.userId,
      action: 'exposure.calculate',
      entity: 'exposure_results',
      after: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), limitSource: source, gases, results: results.length, exceeded: results.filter((x) => x.exceeded).length },
    });
    res.json({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), method: EXPOSURE_METHOD, limitSource: source, results });
  });

  return r;
}
