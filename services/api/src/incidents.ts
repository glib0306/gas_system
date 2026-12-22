import { randomBytes } from 'crypto';
import express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import type { IncidentMessage } from './bus.js';
import { ApiError, badRequest } from './errors.js';
import { EMERGENCY_READ, proceduresFor } from './procedures.js';
import { auth, intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';

/*
 * Emergency incidents (SRS FR-010, FR-006 leak confirmation, SDD 7.2).
 * IGPMS is supervisory: an incident here is a shared record of what is
 * happening and what people did. It does not start alarms, ventilation or
 * shutdowns. Every change is an incident event (the timeline) and an audit
 * record, and goes to WebSocket clients as incident.created or
 * incident.updated. The notification service tells routed people about new
 * incidents and about severity going up.
 */

export const SEVERITIES = ['minor', 'serious', 'major', 'emergency'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const STATUSES = ['open', 'contained', 'closed'] as const;
export type IncidentStatus = (typeof STATUSES)[number];

/** Allowed status changes. Closed is final; a contained incident can open again. */
export const NEXT_STATUS: Record<IncidentStatus, IncidentStatus[]> = {
  open: ['contained', 'closed'],
  contained: ['open', 'closed'],
  closed: [],
};

/** Event types people add by hand. The rest are written by the endpoints that make the change. */
export const MANUAL_EVENTS = ['note', 'evacuation', 'investigation', 'alarm_linked'] as const;
/** Allowed on a closed incident: the investigation goes on after the incident ends. */
const AFTER_CLOSE = new Set<string>(['note', 'investigation']);

export const LEAK_METHODS = ['threshold', 'rate', 'correlation', 'ai', 'ultrasonic', 'manual'] as const;
export const VERIFICATION_METHODS = ['portable_reading', 'visual', 'acoustic', 'other'] as const;
export const ACCOUNT_STATUSES = ['missing', 'accounted', 'injured'] as const;

export const incidentCode = (id: number, t: number) => `INC-${new Date(t).getUTCFullYear()}-${String(id).padStart(4, '0')}`;

function oneOf<T extends string>(v: unknown, list: readonly T[], name: string): T {
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw badRequest(`${name} must be one of ${list.join(', ')}`);
  return v as T;
}

function idList(v: unknown, name: string, max = 100): number[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw badRequest(`${name} must be a list of up to ${max} ids`);
  const out = v.map((x) => {
    if (typeof x !== 'number' || !Number.isInteger(x) || x <= 0) throw badRequest(`${name} must hold positive whole numbers`);
    return x;
  });
  return [...new Set(out)].sort((a, b) => a - b);
}

type Db = PoolConnection | RouteKit['pool'];

const INC_SELECT = `SELECT i.*, f.code AS facility_code, f.name AS facility_name,
    uo.display_name AS opened_name, uc.display_name AS closed_name
  FROM incidents i
  JOIN facilities f ON f.id = i.facility_id
  JOIN users uo ON uo.id = i.opened_by
  LEFT JOIN users uc ON uc.id = i.closed_by`;

export interface IncidentView {
  id: number;
  code: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  facility: { id: number; code: string; name: string };
  zones: { id: number; code: string; name: string }[];
  openedAt: string;
  openedBy: { id: number; displayName: string };
  closedAt: string | null;
  closedBy: { id: number; displayName: string } | null;
  summary: string | null;
  severityAt: string;
  acks: number;
}

async function viewsOf(db: Db, rows: RowDataPacket[]): Promise<IncidentView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => Number(r.id));
  const [zones] = await db.query<RowDataPacket[]>(
    'SELECT iz.incident_id, z.id, z.code, z.name FROM incident_zones iz JOIN zones z ON z.id = iz.zone_id WHERE iz.incident_id IN (?) ORDER BY z.code',
    [ids],
  );
  const [acks] = await db.query<RowDataPacket[]>(
    "SELECT incident_id, COUNT(*) AS n FROM incident_events WHERE event_type = 'acknowledged' AND incident_id IN (?) GROUP BY incident_id",
    [ids],
  );
  const ackCount = new Map(acks.map((a) => [Number(a.incident_id), Number(a.n)]));
  return rows.map((r) => {
    const id = Number(r.id);
    return {
      id,
      code: r.code as string,
      title: r.title as string,
      severity: r.severity as Severity,
      status: r.status as IncidentStatus,
      facility: { id: r.facility_id as number, code: r.facility_code as string, name: r.facility_name as string },
      zones: zones.filter((z) => Number(z.incident_id) === id).map((z) => ({ id: z.id as number, code: z.code as string, name: z.name as string })),
      openedAt: isoTime(r.opened_at) as string,
      openedBy: { id: r.opened_by as number, displayName: r.opened_name as string },
      closedAt: isoTime(r.closed_at),
      closedBy: r.closed_by === null ? null : { id: r.closed_by as number, displayName: r.closed_name as string },
      summary: r.summary as string | null,
      severityAt: isoTime(r.severity_at) as string,
      acks: ackCount.get(id) ?? 0,
    };
  });
}

export async function loadIncident(db: Db, id: number, lock = false): Promise<IncidentView | undefined> {
  const [rows] = await db.query<RowDataPacket[]>(`${INC_SELECT} WHERE i.id = ?${lock ? ' FOR UPDATE' : ''}`, [id]);
  return (await viewsOf(db, rows))[0];
}

/** Zones must exist and all belong to one facility. Returns that facility, or undefined for no zones. */
async function zonesFacility(db: Db, zoneIds: number[]): Promise<number | undefined> {
  if (zoneIds.length === 0) return undefined;
  const [rows] = await db.query<RowDataPacket[]>('SELECT id, facility_id FROM zones WHERE id IN (?)', [zoneIds]);
  const found = new Set(rows.map((r) => r.id as number));
  const missing = zoneIds.filter((z) => !found.has(z));
  if (missing.length > 0) throw badRequest(`zones not found: ${missing.join(', ')}`);
  const facilities = new Set(rows.map((r) => r.facility_id as number));
  if (facilities.size > 1) throw badRequest('the zones belong to more than one facility; open one incident per facility');
  return [...facilities][0];
}

async function checkAlarms(db: Db, alarmIds: number[]): Promise<void> {
  if (alarmIds.length === 0) return;
  const [rows] = await db.query<RowDataPacket[]>('SELECT id FROM alarms WHERE id IN (?)', [alarmIds]);
  const found = new Set(rows.map((r) => Number(r.id)));
  const missing = alarmIds.filter((a) => !found.has(a));
  if (missing.length > 0) throw badRequest(`alarms not found: ${missing.join(', ')}`);
}

const evidenceOf = (v: unknown): unknown => {
  if (v === undefined || v === null) return null;
  const o = obj(v, 'evidence');
  for (const k of Object.keys(o)) if (!['channelIds', 'alarmIds', 'from', 'to', 'note'].includes(k)) throw badRequest(`unknown evidence field ${k}`);
  const out: Record<string, unknown> = {};
  if (o.channelIds !== undefined) out.channelIds = idList(o.channelIds, 'evidence.channelIds');
  if (o.alarmIds !== undefined) out.alarmIds = idList(o.alarmIds, 'evidence.alarmIds');
  for (const k of ['from', 'to'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'string' || Number.isNaN(Date.parse(o[k] as string))) throw badRequest(`evidence.${k} must be a time`);
    out[k] = new Date(Date.parse(o[k] as string)).toISOString();
  }
  if (o.note !== undefined) out.note = str(o, 'note', { max: 1000 });
  return out;
};

export function incidentsRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();

  const publish = (type: IncidentMessage['type'], incident: IncidentView) =>
    kit.publishIncident({ type, incident: incident as unknown as IncidentMessage['incident'] });

  const event = (db: Db, incidentId: number, t: number, userId: number | null, type: string, detail: string | null, alarmId: number | null = null) =>
    db.query('INSERT INTO incident_events (incident_id, ts, user_id, event_type, detail, alarm_id) VALUES (?, ?, ?, ?, ?, ?)', [
      incidentId,
      toSqlDateTime(t),
      userId,
      type,
      detail,
      alarmId,
    ]);

  /** Runs fn in a transaction with the incident row locked, then sends incident.updated. */
  const change = async <T>(id: number, fn: (conn: PoolConnection, before: IncidentView, t: number) => Promise<T>): Promise<{ result: T; incident: IncidentView }> => {
    const conn = await pool.getConnection();
    let result: T;
    let incident: IncidentView;
    try {
      await conn.beginTransaction();
      const before = await loadIncident(conn, id, true);
      if (before === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such incident');
      result = await fn(conn, before, now());
      incident = (await loadIncident(conn, id)) as IncidentView;
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    publish('incident.updated', incident);
    return { result, incident };
  };

  const notClosed = (i: IncidentView) => {
    if (i.status === 'closed') throw new ApiError(409, 'CLOSED', `incident ${i.code} is closed`);
  };

  r.get('/incidents', authenticate(), requirePerm(...EMERGENCY_READ), async (req, res) => {
    const status = (req.query.status as string | undefined) ?? 'active';
    if (!['active', 'all', ...STATUSES].includes(status)) throw badRequest('status must be active, all, open, contained or closed');
    const limit = intParam(req.query.limit, 'limit', { max: 500, def: 100 });
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (status === 'active') where.push("i.status <> 'closed'");
    else if (status !== 'all') {
      where.push('i.status = ?');
      params.push(status);
    }
    if (req.query.from !== undefined) {
      where.push('i.opened_at >= ?');
      params.push(toSqlDateTime(parseTime(req.query.from, 'from')));
    }
    if (req.query.to !== undefined) {
      where.push('i.opened_at < ?');
      params.push(toSqlDateTime(parseTime(req.query.to, 'to')));
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `${INC_SELECT} WHERE ${where.join(' AND ')}
       ORDER BY i.status = 'closed', FIELD(i.severity, 'emergency', 'major', 'serious', 'minor'), i.opened_at DESC LIMIT ?`,
      [...params, limit],
    );
    res.json({ incidents: await viewsOf(pool, rows) });
  });

  r.get('/incidents/:id', authenticate(), requirePerm(...EMERGENCY_READ), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const incident = await loadIncident(pool, id);
    if (incident === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such incident');
    const zoneIds = incident.zones.map((z) => z.id);
    const [events] = await pool.query<RowDataPacket[]>(
      `SELECT e.*, u.display_name FROM incident_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.incident_id = ? ORDER BY e.ts, e.id`,
      [id],
    );
    const [leaks] = await pool.query<RowDataPacket[]>(
      `SELECT l.*, z.code AS zone_code, u.display_name AS confirmed_name FROM leak_events l
         JOIN zones z ON z.id = l.zone_id LEFT JOIN users u ON u.id = l.confirmed_by
        WHERE l.incident_id = ? ORDER BY l.detected_at, l.id`,
      [id],
    );
    // Alarm status: open alarms in the affected zones, and alarms linked to the incident.
    const [alarms] = await pool.query<RowDataPacket[]>(
      `SELECT a.id, a.priority, a.state, a.raised_at, a.acked_at, a.closed_at, a.zone_id, ru.message, c.tag,
              EXISTS (SELECT 1 FROM incident_events e WHERE e.incident_id = ? AND e.alarm_id = a.id) AS linked
         FROM alarms a JOIN alarm_rules ru ON ru.id = a.rule_id LEFT JOIN channels c ON c.id = a.channel_id
        WHERE a.id IN (SELECT alarm_id FROM incident_events WHERE incident_id = ? AND alarm_id IS NOT NULL)
           ${zoneIds.length > 0 ? 'OR (a.closed_at IS NULL AND a.zone_id IN (?))' : ''}
        ORDER BY a.closed_at IS NULL DESC, FIELD(a.priority, 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW'), a.raised_at DESC
        LIMIT 200`,
      zoneIds.length > 0 ? [id, id, zoneIds] : [id, id],
    );
    const [notes] = await pool.query<RowDataPacket[]>(
      `SELECT n.id, n.ts, n.channel, n.recipient, n.status, n.attempts, n.last_error, n.sent_at, u.display_name
         FROM notifications n LEFT JOIN users u ON u.id = n.user_id WHERE n.related_incident_id = ? ORDER BY n.id`,
      [id],
    );
    const [people] = await pool.query<RowDataPacket[]>(
      `SELECT a.*, w.employee_no, w.full_name, u.display_name FROM incident_accountability a
         JOIN workers w ON w.id = a.worker_id JOIN users u ON u.id = a.user_id
        WHERE a.incident_id = ? ORDER BY FIELD(a.status, 'missing', 'injured', 'accounted'), w.full_name`,
      [id],
    );
    const { session } = auth(res);
    res.json({
      incident,
      ackedByMe: events.some((e) => e.event_type === 'acknowledged' && e.user_id === session.userId),
      events: events.map((e) => ({
        id: Number(e.id),
        ts: isoTime(e.ts) as string,
        type: e.event_type as string,
        detail: e.detail as string | null,
        alarmId: e.alarm_id === null ? null : Number(e.alarm_id),
        user: e.user_id === null ? null : { id: e.user_id as number, displayName: e.display_name as string },
      })),
      leaks: leaks.map((l) => ({
        id: Number(l.id),
        zoneId: l.zone_id as number,
        zoneCode: l.zone_code as string,
        status: l.status as string,
        detectedAt: isoTime(l.detected_at) as string,
        detectionMethod: l.detection_method as string,
        evidence: (typeof l.evidence === 'string' ? JSON.parse(l.evidence) : l.evidence) as unknown,
        confirmedAt: isoTime(l.confirmed_at),
        confirmedBy: l.confirmed_by === null ? null : { id: l.confirmed_by as number, displayName: l.confirmed_name as string },
        verificationMethod: l.verification_method as string | null,
        verificationNote: l.verification_note as string | null,
      })),
      alarms: alarms.map((a) => ({
        id: Number(a.id),
        priority: a.priority as string,
        state: a.state as string,
        raisedAt: isoTime(a.raised_at) as string,
        ackedAt: isoTime(a.acked_at),
        closedAt: isoTime(a.closed_at),
        zoneId: a.zone_id as number | null,
        message: a.message as string,
        tag: a.tag as string | null,
        linked: Number(a.linked) === 1,
      })),
      notifications: notes.map((n) => ({
        id: Number(n.id),
        ts: isoTime(n.ts) as string,
        channel: n.channel as string,
        recipient: n.recipient as string,
        user: n.display_name as string | null,
        status: n.status as string,
        attempts: n.attempts as number,
        lastError: n.last_error as string | null,
        sentAt: isoTime(n.sent_at),
      })),
      accountability: people.map((p) => ({
        workerId: p.worker_id as number,
        employeeNo: p.employee_no as string,
        name: p.full_name as string,
        status: p.status as string,
        ts: isoTime(p.ts) as string,
        by: p.display_name as string,
        note: p.note as string | null,
      })),
      procedures: await proceduresFor(pool, zoneIds),
    });
  });

  r.post('/incidents', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const body = obj(req.body, 'body');
    for (const k of Object.keys(body)) if (!['title', 'severity', 'facilityId', 'zoneIds', 'summary', 'alarmIds'].includes(k)) throw badRequest(`unknown field ${k}`);
    const title = (str(body, 'title', { min: 3, max: 255 }) as string).trim();
    const severity = oneOf(body.severity, SEVERITIES, 'severity');
    const zoneIds = idList(body.zoneIds, 'zoneIds');
    const alarmIds = idList(body.alarmIds, 'alarmIds');
    const summary = str(body, 'summary', { max: 10_000, optional: true }) ?? null;
    const zoneFacility = await zonesFacility(pool, zoneIds);
    let facilityId: number;
    if (body.facilityId !== undefined) {
      facilityId = intParam(body.facilityId, 'facilityId');
      const [[f]] = await pool.query<RowDataPacket[]>('SELECT id FROM facilities WHERE id = ?', [facilityId]);
      if (f === undefined) throw badRequest(`facility ${facilityId} not found`);
      if (zoneFacility !== undefined && zoneFacility !== facilityId) throw badRequest('the zones are not in that facility');
    } else if (zoneFacility !== undefined) facilityId = zoneFacility;
    else throw badRequest('give zoneIds, facilityId or both');
    await checkAlarms(pool, alarmIds);
    const { session } = auth(res);
    const t = now();
    const conn = await pool.getConnection();
    let incident: IncidentView;
    try {
      await conn.beginTransaction();
      // The code needs the row id, so the row starts with a placeholder.
      const [ins] = await conn.query<ResultSetHeader>(
        'INSERT INTO incidents (code, title, severity, severity_at, status, facility_id, opened_at, opened_by, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`new-${randomBytes(8).toString('hex')}`, title, severity, toSqlDateTime(t), 'open', facilityId, toSqlDateTime(t), session.userId, summary],
      );
      const id = ins.insertId;
      await conn.query('UPDATE incidents SET code = ? WHERE id = ?', [incidentCode(id, t), id]);
      if (zoneIds.length > 0) await conn.query('INSERT INTO incident_zones (incident_id, zone_id) VALUES ?', [zoneIds.map((z) => [id, z])]);
      await event(conn, id, t, session.userId, 'created', `${severity}: ${title}`);
      for (const a of alarmIds) await event(conn, id, t, session.userId, 'alarm_linked', null, a);
      incident = (await loadIncident(conn, id)) as IncidentView;
      await audit(req, res, { userId: session.userId, action: 'incident.create', entity: 'incident', entityId: String(id), after: incident, relatedIncidentId: id }, conn);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    publish('incident.created', incident);
    res.status(201).json(incident);
  });

  r.patch('/incidents/:id', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    for (const k of Object.keys(body)) if (!['title', 'severity', 'status', 'zoneIds', 'summary', 'reason'].includes(k)) throw badRequest(`unknown field ${k}`);
    const title = str(body, 'title', { min: 3, max: 255, optional: true })?.trim();
    const severity = body.severity === undefined ? undefined : oneOf(body.severity, SEVERITIES, 'severity');
    const status = body.status === undefined ? undefined : oneOf(body.status, STATUSES, 'status');
    const zoneIds = body.zoneIds === undefined ? undefined : idList(body.zoneIds, 'zoneIds');
    const summary = str(body, 'summary', { max: 10_000, optional: true });
    const reason = str(body, 'reason', { max: 2000, optional: true }) ?? null;
    if ([title, severity, status, zoneIds, summary].every((v) => v === undefined)) throw badRequest('nothing to change');
    const zoneFacility = zoneIds === undefined ? undefined : await zonesFacility(pool, zoneIds);
    const { session } = auth(res);
    const { incident } = await change(id, async (conn, before, t) => {
      notClosed(before);
      const sets: string[] = [];
      const params: unknown[] = [];
      const ts = toSqlDateTime(t);
      const note = (s: string) => (reason === null ? s : `${s}. ${reason}`);
      if (title !== undefined && title !== before.title) {
        sets.push('title = ?');
        params.push(title);
        await event(conn, id, t, session.userId, 'title_change', note(`Title: ${title}`));
      }
      if (summary !== undefined && summary !== before.summary) {
        sets.push('summary = ?');
        params.push(summary);
      }
      if (severity !== undefined && severity !== before.severity) {
        sets.push('severity = ?', 'severity_at = ?');
        params.push(severity, ts);
        await event(conn, id, t, session.userId, 'severity_change', note(`Severity ${before.severity} to ${severity}`));
      }
      if (zoneIds !== undefined) {
        if (zoneIds.length === 0) throw badRequest('an incident keeps at least one zone once it has zones');
        if (zoneFacility !== before.facility.id) throw badRequest('the zones are not in the incident facility');
        const old = before.zones.map((z) => z.id);
        const added = zoneIds.filter((z) => !old.includes(z));
        const removed = old.filter((z) => !zoneIds.includes(z));
        if (added.length > 0 || removed.length > 0) {
          if (removed.length > 0) await conn.query('DELETE FROM incident_zones WHERE incident_id = ? AND zone_id IN (?)', [id, removed]);
          if (added.length > 0) await conn.query('INSERT INTO incident_zones (incident_id, zone_id) VALUES ?', [added.map((z) => [id, z])]);
          await event(conn, id, t, session.userId, 'zones_change', note(`Zones now ${zoneIds.join(', ')}`));
        }
      }
      if (status !== undefined && status !== before.status) {
        if (!NEXT_STATUS[before.status].includes(status)) throw new ApiError(409, 'BAD_STATUS', `an incident cannot go from ${before.status} to ${status}`);
        if (status === 'closed') {
          const finalSummary = summary ?? before.summary;
          if (finalSummary === null || finalSummary.trim().length < 10) throw badRequest('closing an incident needs a summary of at least 10 characters');
          sets.push('closed_at = ?', 'closed_by = ?');
          params.push(ts, session.userId);
        }
        sets.push('status = ?');
        params.push(status);
        await event(conn, id, t, session.userId, 'status_change', note(`Status ${before.status} to ${status}`));
      }
      if (sets.length > 0) await conn.query(`UPDATE incidents SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
      const after = (await loadIncident(conn, id)) as IncidentView;
      await audit(req, res, { userId: session.userId, action: 'incident.update', entity: 'incident', entityId: String(id), before, after, reason, relatedIncidentId: id }, conn);
    });
    res.json(incident);
  });

  r.post('/incidents/:id/events', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const type = oneOf(body.type, MANUAL_EVENTS, 'type');
    const alarmId = type === 'alarm_linked' ? intParam(body.alarmId, 'alarmId') : null;
    const detail = type === 'alarm_linked' ? (str(body, 'detail', { max: 4000, optional: true }) ?? null) : (str(body, 'detail', { max: 4000 }) as string);
    if (alarmId !== null) await checkAlarms(pool, [alarmId]);
    const { session } = auth(res);
    const { incident } = await change(id, async (conn, before, t) => {
      if (!AFTER_CLOSE.has(type)) notClosed(before);
      if (alarmId !== null) {
        const [[dup]] = await conn.query<RowDataPacket[]>('SELECT id FROM incident_events WHERE incident_id = ? AND alarm_id = ?', [id, alarmId]);
        if (dup !== undefined) throw new ApiError(409, 'ALREADY_LINKED', `alarm ${alarmId} is already linked`);
      }
      await event(conn, id, t, session.userId, type, detail, alarmId);
      await audit(req, res, { userId: session.userId, action: `incident.${type}`, entity: 'incident', entityId: String(id), after: { type, detail, alarmId }, relatedIncidentId: id, relatedAlarmId: alarmId }, conn);
    });
    res.status(201).json(incident);
  });

  // Acknowledgment (FR-010 item 6): each person once, by anyone who may read incidents.
  r.post('/incidents/:id/ack', authenticate(), requirePerm(...EMERGENCY_READ), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const { session } = auth(res);
    const comment = str(req.body, 'comment', { max: 1000, optional: true }) ?? null;
    const { incident } = await change(id, async (conn, before, t) => {
      notClosed(before);
      const [[dup]] = await conn.query<RowDataPacket[]>("SELECT id FROM incident_events WHERE incident_id = ? AND user_id = ? AND event_type = 'acknowledged'", [id, session.userId]);
      if (dup !== undefined) throw new ApiError(409, 'ALREADY_ACKED', 'you have already acknowledged this incident');
      await event(conn, id, t, session.userId, 'acknowledged', comment);
      await audit(req, res, { userId: session.userId, action: 'incident.ack', entity: 'incident', entityId: String(id), reason: comment, relatedIncidentId: id }, conn);
    });
    res.json(incident);
  });

  // A suspected leak (FR-006). It stays suspected until someone with leak.confirm checks it in the field.
  r.post('/incidents/:id/leaks', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const zoneId = intParam(body.zoneId, 'zoneId');
    const method = oneOf(body.detectionMethod, LEAK_METHODS, 'detectionMethod');
    const detectedAt = body.detectedAt === undefined ? undefined : parseTime(body.detectedAt, 'detectedAt');
    const evidence = evidenceOf(body.evidence);
    const { session } = auth(res);
    const { result: leakId, incident } = await change(id, async (conn, before, t) => {
      notClosed(before);
      if (!before.zones.some((z) => z.id === zoneId)) throw badRequest('the leak zone is not one of the incident zones; add the zone first');
      if (detectedAt !== undefined && detectedAt > t + 60_000) throw badRequest('detectedAt is in the future');
      const [ins] = await conn.query<ResultSetHeader>(
        "INSERT INTO leak_events (incident_id, zone_id, status, detected_at, detection_method, evidence) VALUES (?, ?, 'suspected', ?, ?, ?)",
        [id, zoneId, toSqlDateTime(detectedAt ?? t), method, evidence === null ? null : JSON.stringify(evidence)],
      );
      const zone = before.zones.find((z) => z.id === zoneId);
      await event(conn, id, t, session.userId, 'leak_suspected', `Suspected leak ${ins.insertId} in ${zone?.code ?? zoneId} (${method})`);
      await audit(req, res, { userId: session.userId, action: 'leak.suspected', entity: 'leak_event', entityId: String(ins.insertId), after: { zoneId, method, evidence }, relatedIncidentId: id }, conn);
      return ins.insertId;
    });
    res.status(201).json({ leakId, incident });
  });

  r.post('/incidents/:id/leak-confirmation', authenticate(), requirePerm('leak.confirm'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const leakId = intParam(body.leakId, 'leakId');
    const result = oneOf(body.result, ['confirmed', 'rejected'] as const, 'result');
    const method = oneOf(body.verificationMethod, VERIFICATION_METHODS, 'verificationMethod');
    const note = str(body, 'note', { min: 5, max: 4000 }) as string;
    const { session } = auth(res);
    const { incident } = await change(id, async (conn, _before, t) => {
      const [[leak]] = await conn.query<RowDataPacket[]>('SELECT * FROM leak_events WHERE id = ? AND incident_id = ? FOR UPDATE', [leakId, id]);
      if (leak === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such leak in this incident');
      if (leak.status !== 'suspected') throw new ApiError(409, 'DECIDED', `the leak is already ${leak.status as string}`);
      await conn.query('UPDATE leak_events SET status = ?, confirmed_at = ?, confirmed_by = ?, verification_method = ?, verification_note = ? WHERE id = ?', [
        result,
        toSqlDateTime(t),
        session.userId,
        method,
        note,
        leakId,
      ]);
      await event(conn, id, t, session.userId, result === 'confirmed' ? 'leak_confirmed' : 'leak_rejected', `Leak ${leakId} ${result} (${method}): ${note}`);
      await audit(
        req,
        res,
        { userId: session.userId, action: `leak.${result}`, entity: 'leak_event', entityId: String(leakId), before: { status: 'suspected' }, after: { status: result, method, note }, relatedIncidentId: id },
        conn,
      );
    });
    res.json(incident);
  });

  // Personnel accountability (FR-010 item 7). Roll call lists the facility's active workers as missing.
  r.post('/incidents/:id/roll-call', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const { session } = auth(res);
    const { result: added, incident } = await change(id, async (conn, before, t) => {
      notClosed(before);
      const [ins] = await conn.query<ResultSetHeader>(
        `INSERT IGNORE INTO incident_accountability (incident_id, worker_id, status, ts, user_id)
         SELECT ?, w.id, 'missing', ?, ? FROM workers w WHERE w.facility_id = ? AND w.status = 'active'`,
        [id, toSqlDateTime(t), session.userId, before.facility.id],
      );
      await event(conn, id, t, session.userId, 'roll_call', `Roll call started: ${ins.affectedRows} people to account for`);
      await audit(req, res, { userId: session.userId, action: 'incident.roll_call', entity: 'incident', entityId: String(id), after: { added: ins.affectedRows }, relatedIncidentId: id }, conn);
      return ins.affectedRows;
    });
    res.json({ added, incident });
  });

  r.put('/incidents/:id/accountability/:workerId', authenticate(), requirePerm('incident.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const workerId = intParam(req.params.workerId, 'workerId');
    const body = obj(req.body, 'body');
    const status = oneOf(body.status, ACCOUNT_STATUSES, 'status');
    const note = str(body, 'note', { max: 255, optional: true }) ?? null;
    const { session } = auth(res);
    const { incident } = await change(id, async (conn, before, t) => {
      notClosed(before);
      const [[w]] = await conn.query<RowDataPacket[]>('SELECT id, full_name, facility_id FROM workers WHERE id = ?', [workerId]);
      if (w === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such worker');
      const [[prev]] = await conn.query<RowDataPacket[]>('SELECT status FROM incident_accountability WHERE incident_id = ? AND worker_id = ?', [id, workerId]);
      await conn.query(
        `INSERT INTO incident_accountability (incident_id, worker_id, status, ts, user_id, note) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), ts = VALUES(ts), user_id = VALUES(user_id), note = VALUES(note)`,
        [id, workerId, status, toSqlDateTime(t), session.userId, note],
      );
      await event(conn, id, t, session.userId, 'accountability', `${w.full_name as string}: ${status}${note === null ? '' : ` (${note})`}`);
      await audit(
        req,
        res,
        { userId: session.userId, action: 'incident.accountability', entity: 'incident', entityId: String(id), before: prev === undefined ? null : { workerId, status: prev.status }, after: { workerId, status, note }, relatedIncidentId: id },
        conn,
      );
    });
    res.json(incident);
  });

  return r;
}
