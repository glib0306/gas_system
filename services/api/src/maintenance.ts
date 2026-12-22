import express from 'express';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import { auth, intParam, isoTime, num, obj, str, type RouteKit } from './routeKit.js';

/*
 * Maintenance tasks, calibration records and bump tests (SDD 7.2, SRS
 * Module 12). Calibration and bump test records are evidence: they are added,
 * never edited; a mistake is corrected by a new record. A passed or adjusted
 * calibration with a next due date moves the channel's calibration_due, which
 * ingest uses to mark readings UNCERTAIN when calibration is overdue (SDD 4).
 */

export const TASK_TYPES = ['inspection', 'calibration', 'bump_test', 'repair', 'replacement', 'cleaning', 'other'] as const;
export const TASK_STATUSES = ['planned', 'in_progress', 'done', 'cancelled'] as const;
const OPEN = new Set(['planned', 'in_progress']);
const READ = ['maintenance.manage', 'device.manage', 'report.view'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

function oneOf<T extends string>(v: unknown, list: readonly T[], name: string): T {
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw badRequest(`${name} must be one of ${list.join(', ')}`);
  return v as T;
}

/** A reference to a certificate in the site document store, never a path outside it. */
function docPath(body: Record<string, unknown>, key: string): string | null | undefined {
  const v = str(body, key, { max: 255, optional: true });
  if (v === undefined) return body[key] === null ? null : undefined;
  if (v.includes('..') || v.startsWith('/') || v.includes('\\') || /^[a-z]+:/i.test(v)) throw badRequest(`${key} must be a relative name in the document store`);
  return v;
}

function onlyKeys(body: Record<string, unknown>, keys: string[]): void {
  for (const k of Object.keys(body)) if (!keys.includes(k)) throw badRequest(`unknown field ${k}`);
}

const TASK_SELECT = `SELECT t.*, d.tag AS device_tag, ua.display_name AS assigned_name, uc.display_name AS completed_name
  FROM maintenance_tasks t LEFT JOIN devices d ON d.id = t.device_id
  LEFT JOIN users ua ON ua.id = t.assigned_to LEFT JOIN users uc ON uc.id = t.completed_by`;

const taskView = (r: RowDataPacket, today: string) => ({
  id: Number(r.id),
  deviceId: r.device_id as number | null,
  deviceTag: r.device_tag as string | null,
  taskType: r.task_type as string,
  title: r.title as string,
  dueDate: String(r.due_date).slice(0, 10),
  status: r.status as string,
  overdue: OPEN.has(r.status as string) && String(r.due_date).slice(0, 10) < today,
  assignedTo: r.assigned_to === null ? null : { id: r.assigned_to as number, displayName: r.assigned_name as string },
  completedAt: isoTime(r.completed_at),
  completedBy: r.completed_by === null ? null : { id: r.completed_by as number, displayName: r.completed_name as string },
  notes: r.notes as string | null,
  certificatePath: r.certificate_path as string | null,
});

async function checkDevice(db: Db, deviceId: number): Promise<void> {
  const [[d]] = await db.query<RowDataPacket[]>('SELECT id FROM devices WHERE id = ?', [deviceId]);
  if (d === undefined) throw badRequest(`device ${deviceId} not found`);
}

async function checkUser(db: Db, userId: number): Promise<void> {
  const [[u]] = await db.query<RowDataPacket[]>("SELECT id FROM users WHERE id = ? AND status = 'active'", [userId]);
  if (u === undefined) throw badRequest(`user ${userId} not found or not active`);
}

const calView = (r: RowDataPacket) => ({
  id: Number(r.id),
  deviceId: r.device_id as number,
  deviceTag: r.device_tag as string,
  channelId: r.channel_id as number | null,
  performedAt: isoTime(r.performed_at) as string,
  performedBy: r.performed_by as string,
  calGas: r.cal_gas as string,
  calGasConc: Number(r.cal_gas_conc),
  calGasUnit: r.cal_gas_unit as string,
  calGasLot: r.cal_gas_lot as string | null,
  calGasExpiry: r.cal_gas_expiry === null ? null : String(r.cal_gas_expiry).slice(0, 10),
  zeroBefore: r.zero_before === null ? null : Number(r.zero_before),
  zeroAfter: r.zero_after === null ? null : Number(r.zero_after),
  spanBefore: r.span_before === null ? null : Number(r.span_before),
  spanAfter: r.span_after === null ? null : Number(r.span_after),
  result: r.result as string,
  nextDue: r.next_due === null ? null : String(r.next_due).slice(0, 10),
  certificatePath: r.certificate_path as string | null,
  source: r.source as string,
  importJobId: r.import_job_id === null ? null : Number(r.import_job_id),
});

const bumpView = (r: RowDataPacket) => ({
  id: Number(r.id),
  deviceId: r.device_id as number,
  deviceTag: r.device_tag as string,
  performedAt: isoTime(r.performed_at) as string,
  gas: r.gas as string,
  conc: Number(r.conc),
  unit: r.unit as string,
  result: r.result as string,
  source: r.source as string,
  importJobId: r.import_job_id === null ? null : Number(r.import_job_id),
});

/** The device's last bump test and calibration, and whether either is overdue. */
export interface DeviceDue {
  deviceId: number;
  deviceTag: string;
  calibrationDue: string | null;
  lastCalibration: string | null;
  lastBumpTest: string | null;
  lastBumpResult: string | null;
}

export function maintenanceRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();
  const today = () => new Date(now()).toISOString().slice(0, 10);

  const inTx = async <T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  };

  // ------------------------------------------------------------ tasks

  r.get('/maintenance', authenticate(), requirePerm(...READ), async (req, res) => {
    const status = (req.query.status as string | undefined) ?? 'open';
    if (!['open', 'overdue', 'all', ...TASK_STATUSES].includes(status)) throw badRequest('status must be open, overdue, all or a task status');
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (status === 'open' || status === 'overdue') where.push("t.status IN ('planned', 'in_progress')");
    if (status === 'overdue') {
      where.push('t.due_date < ?');
      params.push(today());
    }
    if ((TASK_STATUSES as readonly string[]).includes(status)) {
      where.push('t.status = ?');
      params.push(status);
    }
    if (req.query.deviceId !== undefined) {
      where.push('t.device_id = ?');
      params.push(intParam(req.query.deviceId, 'deviceId'));
    }
    const limit = intParam(req.query.limit, 'limit', { max: 2000, def: 500 });
    const [rows] = await pool.query<RowDataPacket[]>(`${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.due_date, t.id LIMIT ?`, [...params, limit]);
    const d = today();
    res.json({ tasks: rows.map((x) => taskView(x, d)) });
  });

  r.post('/maintenance', authenticate(), requirePerm('maintenance.manage'), async (req, res) => {
    const body = obj(req.body, 'body');
    onlyKeys(body, ['deviceId', 'taskType', 'title', 'dueDate', 'assignedTo', 'notes']);
    const deviceId = body.deviceId === undefined || body.deviceId === null ? null : intParam(body.deviceId, 'deviceId');
    const taskType = oneOf(body.taskType, TASK_TYPES, 'taskType');
    const title = (str(body, 'title', { min: 3, max: 255 }) as string).trim();
    const dueDate = date(body, 'dueDate') as string;
    const assignedTo = body.assignedTo === undefined || body.assignedTo === null ? null : intParam(body.assignedTo, 'assignedTo');
    const notes = str(body, 'notes', { max: 10_000, optional: true }) ?? null;
    if (deviceId !== null) await checkDevice(pool, deviceId);
    if (assignedTo !== null) await checkUser(pool, assignedTo);
    const { session } = auth(res);
    const view = await inTx(async (conn) => {
      const [ins] = await conn.query<ResultSetHeader>('INSERT INTO maintenance_tasks (device_id, task_type, title, due_date, assigned_to, notes) VALUES (?, ?, ?, ?, ?, ?)', [
        deviceId,
        taskType,
        title,
        dueDate,
        assignedTo,
        notes,
      ]);
      const [[row]] = await conn.query<RowDataPacket[]>(`${TASK_SELECT} WHERE t.id = ?`, [ins.insertId]);
      const v = taskView(row as RowDataPacket, today());
      await audit(req, res, { userId: session.userId, action: 'maintenance.create', entity: 'maintenance_task', entityId: String(ins.insertId), after: v }, conn);
      return v;
    });
    res.status(201).json(view);
  });

  r.patch('/maintenance/:id', authenticate(), requirePerm('maintenance.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    onlyKeys(body, ['title', 'dueDate', 'status', 'assignedTo', 'notes', 'certificatePath']);
    const sets: string[] = [];
    const params: unknown[] = [];
    const title = str(body, 'title', { min: 3, max: 255, optional: true });
    if (title !== undefined) sets.push('title = ?') && params.push(title.trim());
    const due = date(body, 'dueDate', true);
    if (due !== undefined && due !== null) sets.push('due_date = ?') && params.push(due);
    const status = body.status === undefined ? undefined : oneOf(body.status, TASK_STATUSES, 'status');
    if (body.assignedTo !== undefined) {
      const a = body.assignedTo === null ? null : intParam(body.assignedTo, 'assignedTo');
      if (a !== null) await checkUser(pool, a);
      sets.push('assigned_to = ?');
      params.push(a);
    }
    const notes = str(body, 'notes', { max: 10_000, optional: true });
    if (notes !== undefined) sets.push('notes = ?') && params.push(notes);
    const cert = docPath(body, 'certificatePath');
    if (cert !== undefined) sets.push('certificate_path = ?') && params.push(cert);
    if (sets.length === 0 && status === undefined) throw badRequest('nothing to change');
    const { session } = auth(res);
    const view = await inTx(async (conn) => {
      const [[cur]] = await conn.query<RowDataPacket[]>(`${TASK_SELECT} WHERE t.id = ? FOR UPDATE`, [id]);
      if (cur === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such task');
      const before = taskView(cur, today());
      if (!OPEN.has(before.status)) throw new ApiError(409, 'FINISHED', `the task is ${before.status}; add a new task instead`);
      if (status !== undefined && status !== before.status) {
        sets.push('status = ?');
        params.push(status);
        if (status === 'done') {
          sets.push('completed_at = ?', 'completed_by = ?');
          params.push(toSqlDateTime(now()), session.userId);
        }
      }
      if (sets.length === 0) throw badRequest('nothing to change');
      await conn.query(`UPDATE maintenance_tasks SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
      const [[row]] = await conn.query<RowDataPacket[]>(`${TASK_SELECT} WHERE t.id = ?`, [id]);
      const after = taskView(row as RowDataPacket, today());
      await audit(req, res, { userId: session.userId, action: 'maintenance.update', entity: 'maintenance_task', entityId: String(id), before, after }, conn);
      return after;
    });
    res.json(view);
  });

  // Last calibration and bump test per device, and the earliest calibration due date of its channels.
  r.get('/maintenance/devices', authenticate(), requirePerm(...READ), async (_req, res) => {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT d.id, d.tag,
              (SELECT MIN(c.calibration_due) FROM channels c WHERE c.device_id = d.id AND c.enabled = 1) AS calibration_due,
              (SELECT MAX(cr.performed_at) FROM calibration_records cr WHERE cr.device_id = d.id) AS last_cal,
              (SELECT b.performed_at FROM bump_tests b WHERE b.device_id = d.id ORDER BY b.performed_at DESC, b.id DESC LIMIT 1) AS last_bump,
              (SELECT b.result FROM bump_tests b WHERE b.device_id = d.id ORDER BY b.performed_at DESC, b.id DESC LIMIT 1) AS last_bump_result
         FROM devices d WHERE d.status <> 'retired' ORDER BY d.tag`,
    );
    const d = today();
    res.json({
      today: d,
      devices: rows.map((x) => {
        const due = x.calibration_due === null ? null : String(x.calibration_due).slice(0, 10);
        return {
          deviceId: x.id as number,
          deviceTag: x.tag as string,
          calibrationDue: due,
          calibrationOverdue: due !== null && due < d,
          lastCalibration: isoTime(x.last_cal),
          lastBumpTest: isoTime(x.last_bump),
          lastBumpResult: x.last_bump_result as string | null,
        };
      }),
    });
  });

  // ------------------------------------------------------------ calibration and bump tests

  const listParams = (req: express.Request, alias: string) => {
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (req.query.deviceId !== undefined) {
      where.push(`${alias}.device_id = ?`);
      params.push(intParam(req.query.deviceId, 'deviceId'));
    }
    if (req.query.from !== undefined) {
      where.push(`${alias}.performed_at >= ?`);
      params.push(toSqlDateTime(parseTime(req.query.from, 'from')));
    }
    if (req.query.to !== undefined) {
      where.push(`${alias}.performed_at < ?`);
      params.push(toSqlDateTime(parseTime(req.query.to, 'to')));
    }
    return { where: where.join(' AND '), params, limit: intParam(req.query.limit, 'limit', { max: 5000, def: 500 }) };
  };

  r.get('/calibration', authenticate(), requirePerm(...READ), async (req, res) => {
    const q = listParams(req, 'cr');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT cr.*, d.tag AS device_tag FROM calibration_records cr JOIN devices d ON d.id = cr.device_id WHERE ${q.where} ORDER BY cr.performed_at DESC, cr.id DESC LIMIT ?`,
      [...q.params, q.limit],
    );
    res.json({ calibrations: rows.map(calView) });
  });

  /** A task finished by this record, if the client named one. */
  const finishTask = async (conn: PoolConnection, taskId: number | null, deviceId: number, types: string[], performedAt: number, userId: number) => {
    if (taskId === null) return null;
    const [[t]] = await conn.query<RowDataPacket[]>('SELECT id, device_id, task_type, status FROM maintenance_tasks WHERE id = ? FOR UPDATE', [taskId]);
    if (t === undefined) throw badRequest(`task ${taskId} not found`);
    if (t.device_id !== deviceId || !types.includes(t.task_type as string)) throw badRequest(`task ${taskId} is not a ${types.join(' or ')} task for this device`);
    if (!OPEN.has(t.status as string)) throw new ApiError(409, 'FINISHED', `task ${taskId} is already ${t.status as string}`);
    await conn.query("UPDATE maintenance_tasks SET status = 'done', completed_at = ?, completed_by = ? WHERE id = ?", [toSqlDateTime(performedAt), userId, taskId]);
    return taskId;
  };

  r.post('/calibration', authenticate(), requirePerm('maintenance.manage'), async (req, res) => {
    const body = obj(req.body, 'body');
    onlyKeys(body, [
      'deviceId',
      'channelId',
      'performedAt',
      'performedBy',
      'calGas',
      'calGasConc',
      'calGasUnit',
      'calGasLot',
      'calGasExpiry',
      'zeroBefore',
      'zeroAfter',
      'spanBefore',
      'spanAfter',
      'result',
      'nextDue',
      'certificatePath',
      'taskId',
    ]);
    const { session } = auth(res);
    const t = now();
    const deviceId = intParam(body.deviceId, 'deviceId');
    const channelId = body.channelId === undefined || body.channelId === null ? null : intParam(body.channelId, 'channelId');
    const performedAt = parseTime(body.performedAt, 'performedAt');
    if (performedAt > t + 5 * 60_000) throw badRequest('performedAt is in the future');
    const performedBy = (str(body, 'performedBy', { max: 128, optional: true }) ?? session.username).trim();
    const calGas = (str(body, 'calGas', { max: 32 }) as string).trim();
    const calGasConc = num(body, 'calGasConc', { min: 0 });
    if (calGasConc === undefined || calGasConc <= 0) throw badRequest('calGasConc must be above 0');
    const calGasUnit = (str(body, 'calGasUnit', { max: 16 }) as string).trim();
    const calGasLot = str(body, 'calGasLot', { max: 64, optional: true }) ?? null;
    const calGasExpiry = date(body, 'calGasExpiry', true) ?? null;
    const performedDay = new Date(performedAt).toISOString().slice(0, 10);
    // Expired calibration gas gives a calibration nobody can rely on.
    if (calGasExpiry !== null && calGasExpiry < performedDay) throw badRequest(`the calibration gas expired on ${calGasExpiry}, before the calibration`);
    const readings = ['zeroBefore', 'zeroAfter', 'spanBefore', 'spanAfter'].map((k) => num(body, k) ?? null);
    const result = oneOf(body.result, ['pass', 'fail', 'adjusted'] as const, 'result');
    const nextDue = date(body, 'nextDue', true) ?? null;
    if (nextDue !== null && nextDue <= performedDay) throw badRequest('nextDue must be after the calibration');
    const cert = docPath(body, 'certificatePath') ?? null;
    const taskId = body.taskId === undefined ? null : intParam(body.taskId, 'taskId');
    const out = await inTx(async (conn) => {
      await checkDevice(conn, deviceId);
      let channels: number[];
      if (channelId !== null) {
        const [[c]] = await conn.query<RowDataPacket[]>('SELECT id, device_id FROM channels WHERE id = ?', [channelId]);
        if (c === undefined || c.device_id !== deviceId) throw badRequest(`channel ${channelId} is not on device ${deviceId}`);
        channels = [channelId];
      } else {
        const [cs] = await conn.query<RowDataPacket[]>("SELECT id FROM channels WHERE device_id = ? AND measurement_type IN ('concentration', 'path_concentration')", [deviceId]);
        channels = cs.map((c) => c.id as number);
      }
      const [ins] = await conn.query<ResultSetHeader>(
        `INSERT INTO calibration_records (device_id, channel_id, performed_at, performed_by, cal_gas, cal_gas_conc, cal_gas_unit, cal_gas_lot, cal_gas_expiry,
           zero_before, zero_after, span_before, span_after, result, next_due, certificate_path, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`,
        [deviceId, channelId, toSqlDateTime(performedAt), performedBy, calGas, calGasConc, calGasUnit, calGasLot, calGasExpiry, ...readings, result, nextDue, cert],
      );
      const recordId = ins.insertId;
      // A failed calibration never moves the due date; the instrument stays overdue until it passes.
      const moved: number[] = [];
      if (result !== 'fail' && nextDue !== null) {
        for (const c of channels) {
          const [[before]] = await conn.query<RowDataPacket[]>('SELECT * FROM channels WHERE id = ? FOR UPDATE', [c]);
          if (before === undefined) continue;
          await conn.query('UPDATE channels SET calibration_due = ? WHERE id = ?', [nextDue, c]);
          const [[after]] = await conn.query<RowDataPacket[]>('SELECT * FROM channels WHERE id = ?', [c]);
          await conn.query(
            'INSERT INTO config_history (ts, user_id, entity, entity_id, action, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [toSqlDateTime(t), session.userId, 'channels', String(c), 'update', JSON.stringify(before), JSON.stringify(after), `calibration record ${recordId}`],
          );
          moved.push(c);
        }
      }
      const finished = await finishTask(conn, taskId, deviceId, ['calibration'], performedAt, session.userId);
      const [[row]] = await conn.query<RowDataPacket[]>('SELECT cr.*, d.tag AS device_tag FROM calibration_records cr JOIN devices d ON d.id = cr.device_id WHERE cr.id = ?', [recordId]);
      const view = calView(row as RowDataPacket);
      await audit(req, res, { userId: session.userId, action: 'calibration.record', entity: 'calibration_record', entityId: String(recordId), after: { ...view, channelsUpdated: moved, taskId: finished } }, conn);
      return { view, moved, finished };
    });
    if (out.moved.length > 0) kit.publishConfig('channels');
    res.status(201).json({ ...out.view, channelsUpdated: out.moved, taskCompleted: out.finished });
  });

  r.get('/bump-tests', authenticate(), requirePerm(...READ), async (req, res) => {
    const q = listParams(req, 'b');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT b.*, d.tag AS device_tag FROM bump_tests b JOIN devices d ON d.id = b.device_id WHERE ${q.where} ORDER BY b.performed_at DESC, b.id DESC LIMIT ?`,
      [...q.params, q.limit],
    );
    res.json({ bumpTests: rows.map(bumpView) });
  });

  r.post('/bump-tests', authenticate(), requirePerm('maintenance.manage'), async (req, res) => {
    const body = obj(req.body, 'body');
    onlyKeys(body, ['deviceId', 'performedAt', 'gas', 'conc', 'unit', 'result', 'taskId']);
    const { session } = auth(res);
    const deviceId = intParam(body.deviceId, 'deviceId');
    const performedAt = parseTime(body.performedAt, 'performedAt');
    if (performedAt > now() + 5 * 60_000) throw badRequest('performedAt is in the future');
    const gas = (str(body, 'gas', { max: 32 }) as string).trim();
    const conc = num(body, 'conc', { min: 0 });
    if (conc === undefined || conc <= 0) throw badRequest('conc must be above 0');
    const unit = (str(body, 'unit', { max: 16 }) as string).trim();
    const result = oneOf(body.result, ['pass', 'fail'] as const, 'result');
    const taskId = body.taskId === undefined ? null : intParam(body.taskId, 'taskId');
    const view = await inTx(async (conn) => {
      await checkDevice(conn, deviceId);
      const [ins] = await conn.query<ResultSetHeader>("INSERT INTO bump_tests (device_id, performed_at, gas, conc, unit, result, source) VALUES (?, ?, ?, ?, ?, ?, 'manual')", [
        deviceId,
        toSqlDateTime(performedAt),
        gas,
        conc,
        unit,
        result,
      ]);
      const finished = await finishTask(conn, taskId, deviceId, ['bump_test'], performedAt, session.userId);
      const [[row]] = await conn.query<RowDataPacket[]>('SELECT b.*, d.tag AS device_tag FROM bump_tests b JOIN devices d ON d.id = b.device_id WHERE b.id = ?', [ins.insertId]);
      const v = bumpView(row as RowDataPacket);
      await audit(req, res, { userId: session.userId, action: 'bump_test.record', entity: 'bump_test', entityId: String(ins.insertId), after: { ...v, taskId: finished } }, conn);
      return { ...v, taskCompleted: finished };
    });
    res.status(201).json(view);
  });

  return r;
}

/** Open tasks due on or before today, with the device's zone, for the maintenance.due event (SDD 7.4). */
export async function loadDueTasks(pool: Pool, today: string): Promise<(ReturnType<typeof taskView> & { zoneId: number | null })[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT t.*, d.tag AS device_tag, d.zone_id, ua.display_name AS assigned_name, uc.display_name AS completed_name
       FROM maintenance_tasks t LEFT JOIN devices d ON d.id = t.device_id
       LEFT JOIN users ua ON ua.id = t.assigned_to LEFT JOIN users uc ON uc.id = t.completed_by
      WHERE t.status IN ('planned', 'in_progress') AND t.due_date <= ?
      ORDER BY t.due_date, t.id LIMIT 1000`,
    [today],
  );
  return rows.map((r) => ({ ...taskView(r, today), zoneId: (r.zone_id as number | null) ?? null }));
}
