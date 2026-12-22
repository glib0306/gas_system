import express from 'express';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ApiError, badRequest } from './errors.js';
import { auth, bool, intParam, isoTime, num, obj, str, type RouteKit } from './routeKit.js';

/*
 * Notification routes and delivery records (SRS FR-010 item 5, HRS 12.4).
 * Routes say who hears about which alarms; the notification service does the
 * sending. Every route change is audited, because it decides who is told
 * about a gas alarm.
 */

const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const CHANNELS = ['mail', 'push'];

const routeView = (r: RowDataPacket) => ({
  id: r.id as number,
  name: r.name as string,
  minPriority: r.min_priority as string,
  zoneId: r.zone_id as number | null,
  zoneCode: r.zone_code as string | null,
  roleId: r.role_id as number | null,
  roleCode: r.role_code as string | null,
  userId: r.user_id as number | null,
  username: r.username as string | null,
  channel: r.channel as string,
  delayS: r.delay_s as number,
  enabled: r.enabled === 1,
  updatedAt: isoTime(r.updated_at) as string,
});

const ROUTE_SELECT = `SELECT nr.*, z.code AS zone_code, ro.code AS role_code, u.username
    FROM notification_routes nr
    LEFT JOIN zones z ON z.id = nr.zone_id
    LEFT JOIN roles ro ON ro.id = nr.role_id
    LEFT JOIN users u ON u.id = nr.user_id`;

const notificationView = (r: RowDataPacket) => ({
  id: Number(r.id),
  ts: isoTime(r.ts) as string,
  channel: r.channel as string,
  recipient: r.recipient as string,
  userId: r.user_id as number | null,
  routeId: r.route_id as number | null,
  subject: r.subject as string | null,
  alarmId: r.related_alarm_id === null ? null : Number(r.related_alarm_id),
  status: r.status as string,
  attempts: r.attempts as number,
  lastError: r.last_error as string | null,
  sentAt: isoTime(r.sent_at),
});

interface RouteInput {
  name: string;
  minPriority: string;
  zoneId: number | null;
  roleId: number | null;
  userId: number | null;
  channel: string;
  delayS: number;
  enabled: boolean;
}

function routeInput(body: Record<string, unknown>, base?: RouteInput): RouteInput {
  const allowed = ['name', 'minPriority', 'zoneId', 'roleCode', 'userId', 'username', 'channel', 'delayS', 'enabled', 'reason'];
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw badRequest(`unknown field ${k}`);
  const pick = <T>(k: string, read: () => T | undefined, def: T | undefined): T => {
    const v = body[k] === undefined ? def : read();
    if (v === undefined) throw badRequest(`${k} is required`);
    return v;
  };
  const minPriority = pick('minPriority', () => body.minPriority as string, base?.minPriority);
  if (!PRIORITIES.includes(minPriority)) throw badRequest(`minPriority must be one of ${PRIORITIES.join(', ')}`);
  const channel = pick('channel', () => body.channel as string, base?.channel);
  if (!CHANNELS.includes(channel)) throw badRequest('channel must be mail or push');
  return {
    name: pick('name', () => (str(body, 'name', { max: 128 }) as string).trim(), base?.name),
    minPriority,
    zoneId: body.zoneId === null ? null : pick('zoneId', () => num(body, 'zoneId', { min: 1, int: true }) ?? null, base?.zoneId ?? null),
    roleId: base?.roleId ?? null,
    userId: body.userId === null ? null : pick('userId', () => num(body, 'userId', { min: 1, int: true }) ?? null, base?.userId ?? null),
    channel,
    delayS: pick('delayS', () => num(body, 'delayS', { min: 0, max: 86_400, int: true }), base?.delayS ?? 0),
    enabled: pick('enabled', () => bool(body, 'enabled'), base?.enabled ?? true),
  };
}

export function notificationsRouter(kit: RouteKit): express.Router {
  const { pool, authenticate, requirePerm, audit } = kit;
  const r = express.Router();
  const canRoute = requirePerm('system.admin', 'alarm.configure');

  const getRoute = async (id: number) => {
    const [[row]] = await pool.query<RowDataPacket[]>(`${ROUTE_SELECT} WHERE nr.id = ?`, [id]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such notification route');
    return routeView(row);
  };

  /** Resolves roleCode to role_id and checks that the zone and user exist. */
  const resolve = async (given: Record<string, unknown>, input: RouteInput): Promise<RouteInput> => {
    let body = given;
    const out = { ...input };
    // A user may be named by username, for people who cannot list users.
    if (body.username !== undefined) {
      if (body.userId !== undefined) throw badRequest('give userId or username, not both');
      const [[u]] = await pool.query<RowDataPacket[]>('SELECT id FROM users WHERE username = ?', [String(body.username)]);
      if (u === undefined) throw badRequest(`unknown user ${String(body.username)}`);
      out.userId = u.id as number;
      body = { ...body, userId: out.userId };
    }
    if (body.roleCode !== undefined) {
      if (body.roleCode === null) out.roleId = null;
      else {
        const [[role]] = await pool.query<RowDataPacket[]>('SELECT id FROM roles WHERE code = ?', [String(body.roleCode)]);
        if (role === undefined) throw badRequest(`unknown role ${String(body.roleCode)}`);
        out.roleId = role.id as number;
      }
    }
    if (body.userId !== undefined && body.roleCode === undefined && out.userId !== null) out.roleId = null;
    if (body.roleCode !== undefined && body.userId === undefined && out.roleId !== null) out.userId = null;
    if ((out.roleId === null) === (out.userId === null)) throw badRequest('a route goes to either one role (roleCode) or one user (userId)');
    if (out.zoneId !== null) {
      const [[z]] = await pool.query<RowDataPacket[]>('SELECT id FROM zones WHERE id = ?', [out.zoneId]);
      if (z === undefined) throw badRequest(`zone ${out.zoneId} does not exist`);
    }
    if (out.userId !== null) {
      const [[u]] = await pool.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ?', [out.userId]);
      if (u === undefined) throw badRequest(`user ${out.userId} does not exist`);
    }
    return out;
  };

  r.get('/notification-routes', authenticate(), canRoute, async (_req, res) => {
    const [rows] = await pool.query<RowDataPacket[]>(`${ROUTE_SELECT} ORDER BY nr.delay_s, nr.id`);
    res.json({ routes: rows.map(routeView) });
  });

  r.post('/notification-routes', authenticate(), canRoute, async (req, res) => {
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const input = await resolve(body, routeInput(body));
    const { session } = auth(res);
    const [ins] = await pool.query<ResultSetHeader>(
      `INSERT INTO notification_routes (name, min_priority, zone_id, role_id, user_id, channel, delay_s, enabled, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.name, input.minPriority, input.zoneId, input.roleId, input.userId, input.channel, input.delayS, input.enabled, session.userId],
    );
    const route = await getRoute(ins.insertId);
    await audit(req, res, { userId: session.userId, action: 'notification_route.created', entity: 'notification_route', entityId: String(route.id), after: route, reason });
    res.status(201).json(route);
  });

  r.patch('/notification-routes/:id', authenticate(), canRoute, async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const before = await getRoute(id);
    const input = await resolve(body, routeInput(body, before));
    await pool.query(
      'UPDATE notification_routes SET name = ?, min_priority = ?, zone_id = ?, role_id = ?, user_id = ?, channel = ?, delay_s = ?, enabled = ? WHERE id = ?',
      [input.name, input.minPriority, input.zoneId, input.roleId, input.userId, input.channel, input.delayS, input.enabled, id],
    );
    const after = await getRoute(id);
    await audit(req, res, { userId: auth(res).session.userId, action: 'notification_route.updated', entity: 'notification_route', entityId: String(id), before, after, reason });
    res.json(after);
  });

  r.get('/notifications', authenticate(), requirePerm('system.admin', 'alarm.configure', 'audit.view'), async (req, res) => {
    const where: string[] = [];
    const params: unknown[] = [];
    const status = req.query.status as string | undefined;
    if (status !== undefined) {
      if (!['queued', 'sent', 'failed'].includes(status)) throw badRequest('status must be queued, sent or failed');
      where.push('status = ?');
      params.push(status);
    }
    if (req.query.alarmId !== undefined) {
      where.push('related_alarm_id = ?');
      params.push(intParam(req.query.alarmId, 'alarmId'));
    }
    const limit = intParam(req.query.limit, 'limit', { max: 1000, def: 200 });
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, ts, channel, recipient, user_id, route_id, subject, related_alarm_id, status, attempts, last_error, sent_at
         FROM notifications ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      [...params, limit],
    );
    const [[counts]] = await pool.query<RowDataPacket[]>(
      "SELECT SUM(status = 'queued') AS queued, SUM(status = 'failed' AND ts >= NOW(3) - INTERVAL 1 DAY) AS failed24h FROM notifications",
    );
    res.json({ notifications: rows.map(notificationView), queued: Number(counts?.queued ?? 0), failedLastDay: Number(counts?.failed24h ?? 0) });
  });

  return r;
}
