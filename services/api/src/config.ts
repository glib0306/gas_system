import express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import { AI_ENTITY, applyDeploymentChange } from './aiDeploy.js';
import { CR_SELECT, crView, type ChangeApplier } from './changeRequests.js';
import { applyProcedureChange, PROCEDURE_ENTITY } from './procedures.js';
import { applyRolePermissionChange, ROLE_PERM_ENTITY } from './system.js';
import { applyFaultBandChange, FAULT_BAND_ENTITY } from './sites.js';
import { auth, bool, intParam, isoTime, num, obj, str, type RouteKit } from './routeKit.js';

/*
 * Alarm rule configuration through two-person change requests (SDD 7.2, 7.3).
 * POST and PATCH on /alarm-rules never change a rule. They store the full
 * proposed rule in change_requests. Another user with change.approve applies
 * it in one transaction, with a config_history row and an audit entry naming
 * both users, and the alarm service is told to read its rules again.
 */

export const RULE_TYPES = ['HIGH', 'HIGH_HIGH', 'LOW', 'LOW_LOW', 'RATE', 'QUALITY', 'DISCRETE'] as const;
export const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
type RuleType = (typeof RULE_TYPES)[number];
type Priority = (typeof PRIORITIES)[number];

/** A complete alarm rule as the API shows and stores it in a change request. */
export interface RuleSpec {
  channelId: number;
  type: RuleType;
  priority: Priority;
  setpoint: number | null;
  deadband: number | null;
  ratePerMin: number | null;
  rateWindowS: number | null;
  qualityMask: number | null;
  discreteValue: number | null;
  onDelayMs: number;
  offDelayMs: number;
  latching: boolean;
  message: string;
  operatorAction: string;
  cause: string | null;
  consequence: string | null;
  responseTimeS: number | null;
  enabled: boolean;
}

const RULE_KEYS: (keyof RuleSpec)[] = [
  'channelId',
  'type',
  'priority',
  'setpoint',
  'deadband',
  'ratePerMin',
  'rateWindowS',
  'qualityMask',
  'discreteValue',
  'onDelayMs',
  'offDelayMs',
  'latching',
  'message',
  'operatorAction',
  'cause',
  'consequence',
  'responseTimeS',
  'enabled',
];

const THRESHOLD: RuleType[] = ['HIGH', 'HIGH_HIGH', 'LOW', 'LOW_LOW'];

/**
 * Checks a complete rule and clears the fields its type does not use, so a
 * stored rule never carries a stale setpoint from an earlier type.
 */
export function validateRule(input: Record<string, unknown>): RuleSpec {
  for (const k of Object.keys(input)) if (!(RULE_KEYS as string[]).includes(k)) throw badRequest(`unknown field ${k}`);
  const type = input.type;
  if (!RULE_TYPES.includes(type as RuleType)) throw badRequest(`type must be one of ${RULE_TYPES.join(', ')}`);
  const priority = input.priority;
  if (!PRIORITIES.includes(priority as Priority)) throw badRequest(`priority must be one of ${PRIORITIES.join(', ')}`);
  const t = type as RuleType;
  const nullable = (k: string, opts: { min?: number; max?: number; int?: boolean } = {}) => (input[k] === null ? undefined : num(input, k, opts));
  const text = (k: string, max: number) => {
    const v = input[k];
    if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
    return str(input, k, { max }) as string;
  };
  const spec: RuleSpec = {
    channelId: num(input, 'channelId', { min: 1, int: true }) ?? NaN,
    type: t,
    priority: priority as Priority,
    setpoint: nullable('setpoint') ?? null,
    deadband: nullable('deadband', { min: 0 }) ?? null,
    ratePerMin: nullable('ratePerMin') ?? null,
    rateWindowS: nullable('rateWindowS', { min: 1, max: 3600, int: true }) ?? null,
    qualityMask: nullable('qualityMask', { min: 1, max: 63, int: true }) ?? null,
    discreteValue: nullable('discreteValue') ?? null,
    onDelayMs: num(input, 'onDelayMs', { min: 0, max: 3_600_000, int: true }) ?? 0,
    offDelayMs: num(input, 'offDelayMs', { min: 0, max: 3_600_000, int: true }) ?? 0,
    latching: bool(input, 'latching') ?? false,
    message: str(input, 'message', { max: 255 }) as string,
    operatorAction: str(input, 'operatorAction', { max: 2000 }) as string,
    cause: text('cause', 2000),
    consequence: text('consequence', 2000),
    responseTimeS: nullable('responseTimeS', { min: 1, max: 86_400, int: true }) ?? null,
    enabled: bool(input, 'enabled') ?? true,
  };
  if (Number.isNaN(spec.channelId)) throw badRequest('channelId is required');
  if (THRESHOLD.includes(t)) {
    if (spec.setpoint === null || spec.deadband === null) throw badRequest(`${t} rules need setpoint and deadband`);
  } else {
    spec.setpoint = null;
    spec.deadband = null;
  }
  if (t === 'RATE') {
    if (spec.ratePerMin === null || spec.rateWindowS === null) throw badRequest('RATE rules need ratePerMin and rateWindowS');
  } else {
    spec.ratePerMin = null;
    spec.rateWindowS = null;
  }
  if (t === 'QUALITY') {
    if (spec.qualityMask === null) throw badRequest('QUALITY rules need qualityMask');
  } else {
    spec.qualityMask = null;
  }
  if (t === 'DISCRETE') {
    if (spec.discreteValue === null) throw badRequest('DISCRETE rules need discreteValue');
  } else {
    spec.discreteValue = null;
  }
  return spec;
}

interface RuleRow extends RowDataPacket {
  id: number;
  version: number;
  channel_id: number;
  rule_type: RuleType;
  priority: Priority;
  setpoint: number | null;
  deadband: number | null;
  rate_per_min: number | null;
  rate_window_s: number | null;
  quality_mask: number | null;
  discrete_value: number | null;
  on_delay_ms: number;
  off_delay_ms: number;
  latching: number;
  message: string;
  operator_action: string;
  cause: string | null;
  consequence: string | null;
  response_time_s: number | null;
  enabled: number;
}

export function specFromRow(r: RuleRow): RuleSpec {
  return {
    channelId: r.channel_id,
    type: r.rule_type,
    priority: r.priority,
    setpoint: r.setpoint,
    deadband: r.deadband,
    ratePerMin: r.rate_per_min,
    rateWindowS: r.rate_window_s,
    qualityMask: r.quality_mask,
    discreteValue: r.discrete_value,
    onDelayMs: r.on_delay_ms,
    offDelayMs: r.off_delay_ms,
    latching: r.latching === 1,
    message: r.message,
    operatorAction: r.operator_action,
    cause: r.cause,
    consequence: r.consequence,
    responseTimeS: r.response_time_s,
    enabled: r.enabled === 1,
  };
}

const RULE_SELECT = `SELECT r.id, r.version, r.channel_id, r.rule_type, r.priority, r.setpoint, r.deadband, r.rate_per_min, r.rate_window_s,
         r.quality_mask, r.discrete_value, r.on_delay_ms, r.off_delay_ms, r.latching, r.message, r.operator_action, r.cause,
         r.consequence, r.response_time_s, r.enabled, r.advisory, r.source, r.updated_at, c.tag AS channel_tag, c.unit, d.zone_id
    FROM alarm_rules r
    JOIN channels c ON c.id = r.channel_id
    JOIN devices d ON d.id = c.device_id`;

const ruleView = (r: RowDataPacket) => ({
  id: r.id as number,
  version: r.version as number,
  ...specFromRow(r as RuleRow),
  advisory: r.advisory === 1,
  source: r.source as string,
  channelTag: r.channel_tag as string,
  unit: r.unit as string,
  zoneId: r.zone_id as number | null,
  updatedAt: isoTime(r.updated_at) as string,
});

/**
 * Change request entities other than alarm rules, and how each is applied.
 * Alarm rules keep their own branch in the approve handler below.
 */
export const APPLIERS: Record<string, ChangeApplier> = {
  [AI_ENTITY]: { apply: applyDeploymentChange, auditEntity: 'ai_deployment', idKey: 'deploymentId' },
  [PROCEDURE_ENTITY]: { apply: applyProcedureChange, auditEntity: 'emergency_procedure', idKey: 'procedureId' },
  [FAULT_BAND_ENTITY]: { apply: applyFaultBandChange, auditEntity: 'channel_fault_bands', idKey: 'channelId', notify: 'channels' },
  [ROLE_PERM_ENTITY]: { apply: applyRolePermissionChange, auditEntity: 'role', idKey: 'roleId' },
};
export const CHANGE_ENTITIES = ['alarm_rules', ...Object.keys(APPLIERS)];

/** Columns of alarm_rules in the order of ruleValues. */
const RULE_COLUMNS = [
  'channel_id',
  'rule_type',
  'priority',
  'setpoint',
  'deadband',
  'rate_per_min',
  'rate_window_s',
  'quality_mask',
  'discrete_value',
  'on_delay_ms',
  'off_delay_ms',
  'latching',
  'message',
  'operator_action',
  'cause',
  'consequence',
  'response_time_s',
  'enabled',
  'advisory',
];
const ruleValues = (s: RuleSpec, advisory: boolean) => [
  s.channelId,
  s.type,
  s.priority,
  s.setpoint,
  s.deadband,
  s.ratePerMin,
  s.rateWindowS,
  s.qualityMask,
  s.discreteValue,
  s.onDelayMs,
  s.offDelayMs,
  s.latching,
  s.message,
  s.operatorAction,
  s.cause,
  s.consequence,
  s.responseTimeS,
  s.enabled,
  advisory,
];

/** IGPMS rules on safety-wired channels are advisory only (SDD 5.1). */
async function channelSource(db: PoolConnection | RouteKit['pool'], channelId: number): Promise<string> {
  const [[c]] = await db.query<RowDataPacket[]>('SELECT source FROM channels WHERE id = ?', [channelId]);
  if (c === undefined) throw badRequest(`channel ${channelId} does not exist`);
  return c.source as string;
}

export function configRouter(kit: RouteKit): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();

  r.get('/alarm-rules', authenticate(), requirePerm('alarm.view', 'alarm.configure'), async (req, res) => {
    const where: string[] = ["r.rule_type <> 'SYSTEM'"];
    const params: unknown[] = [];
    if (req.query.channelId !== undefined) {
      where.push('r.channel_id = ?');
      params.push(intParam(req.query.channelId, 'channelId'));
    }
    const [rows] = await pool.query<RowDataPacket[]>(`${RULE_SELECT} WHERE ${where.join(' AND ')} ORDER BY c.tag, r.id`, params);
    res.json({ rules: rows.map(ruleView) });
  });

  r.get('/alarm-rules/:id', authenticate(), requirePerm('alarm.view', 'alarm.configure'), async (req, res) => {
    const [[row]] = await pool.query<RowDataPacket[]>(`${RULE_SELECT} WHERE r.id = ?`, [intParam(req.params.id, 'id')]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such alarm rule');
    res.json(ruleView(row));
  });

  const request = async (req: express.Request, res: express.Response, action: 'create' | 'update', entityId: number | null, payload: unknown, reason: string) => {
    const { session } = auth(res);
    const [ins] = await pool.query<ResultSetHeader>(
      'INSERT INTO change_requests (entity, entity_id, action, payload, reason, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['alarm_rules', entityId === null ? null : String(entityId), action, JSON.stringify(payload), reason, session.userId, toSqlDateTime(now())],
    );
    await audit(req, res, {
      userId: session.userId,
      action: 'change.requested',
      entity: 'change_request',
      entityId: String(ins.insertId),
      after: { entity: 'alarm_rules', entityId, action, payload },
      reason,
    });
    const [[row]] = await pool.query<RowDataPacket[]>(`${CR_SELECT} WHERE cr.id = ?`, [ins.insertId]);
    res.status(202).json(crView(row as RowDataPacket));
  };

  // New rule: the body is the full rule plus a reason.
  r.post('/alarm-rules', authenticate(), requirePerm('alarm.configure'), async (req, res) => {
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const { reason: _r, ...rest } = body;
    const spec = validateRule(rest);
    await channelSource(pool, spec.channelId);
    await request(req, res, 'create', null, { rule: spec }, reason);
  });

  // Change: the body holds only the fields to change, the version the user saw, and a reason.
  r.patch('/alarm-rules/:id', authenticate(), requirePerm('alarm.configure'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const baseVersion = intParam(body.baseVersion, 'baseVersion');
    const changes = obj(body.changes, 'changes');
    const [[row]] = await pool.query<RowDataPacket[]>(`${RULE_SELECT} WHERE r.id = ? AND r.rule_type <> 'SYSTEM'`, [id]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such alarm rule');
    if (row.version !== baseVersion) throw new ApiError(409, 'STALE_VERSION', `the rule is at version ${row.version as number}; reload it and try again`);
    const before = specFromRow(row as RuleRow);
    const spec = validateRule({ ...before, ...changes });
    if (RULE_KEYS.every((k) => spec[k] === before[k])) throw badRequest('the change does not change anything');
    await channelSource(pool, spec.channelId);
    await request(req, res, 'update', id, { baseVersion, before, rule: spec }, reason);
  });

  r.get('/change-requests', authenticate(), requirePerm('change.request', 'change.approve', 'alarm.configure'), async (req, res) => {
    const status = (req.query.status as string | undefined) ?? 'pending';
    if (!['pending', 'approved', 'rejected', 'applied', 'failed', 'all'].includes(status)) throw badRequest('bad status');
    const limit = intParam(req.query.limit, 'limit', { max: 500, def: 100 });
    const entity = req.query.entity as string | undefined;
    if (entity !== undefined && !CHANGE_ENTITIES.includes(entity)) throw badRequest(`entity must be one of ${CHANGE_ENTITIES.join(', ')}`);
    const where: string[] = [];
    const params: unknown[] = [];
    if (status !== 'all') {
      where.push('cr.status = ?');
      params.push(status);
    }
    if (entity !== undefined) {
      where.push('cr.entity = ?');
      params.push(entity);
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `${CR_SELECT} ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY cr.id DESC LIMIT ?`,
      [...params, limit],
    );
    res.json({ changeRequests: rows.map(crView) });
  });

  r.post('/change-requests/:id/approve', authenticate(), requirePerm('change.approve'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const { session } = auth(res);
    const note = str(req.body, 'note', { max: 2000, optional: true }) ?? null;
    const t = now();
    const conn = await pool.getConnection();
    let applied: { entity: string; entityId: number; idKey: string; notify?: string } | undefined;
    try {
      await conn.beginTransaction();
      const [[cr]] = await conn.query<RowDataPacket[]>('SELECT * FROM change_requests WHERE id = ? FOR UPDATE', [id]);
      if (cr === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such change request');
      if (cr.status !== 'pending') throw new ApiError(409, 'NOT_PENDING', `the request is ${cr.status as string}`);
      if (cr.requested_by === session.userId) throw new ApiError(403, 'SAME_USER', 'a change cannot be approved by the person who asked for it');
      const applier = APPLIERS[cr.entity as string];
      if (cr.entity !== 'alarm_rules' && applier === undefined) throw new ApiError(409, 'UNSUPPORTED', `changes to ${cr.entity as string} are not handled here`);
      const rawPayload = (typeof cr.payload === 'string' ? JSON.parse(cr.payload) : cr.payload) as unknown;
      const markApplied = () =>
        conn.query("UPDATE change_requests SET status = 'applied', decided_by = ?, decided_at = ?, decision_note = ?, applied_at = ? WHERE id = ?", [
          session.userId,
          toSqlDateTime(t),
          note,
          toSqlDateTime(t),
          id,
        ]);
      if (applier !== undefined) {
        const result = await applier.apply(conn, id, cr.action as string, rawPayload, t);
        if ('failed' in result) {
          // Record the outcome: the model or deployment is no longer in the state the request assumed.
          await conn.query("UPDATE change_requests SET status = 'failed', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?", [session.userId, toSqlDateTime(t), result.failed, id]);
          await conn.commit();
          throw new ApiError(409, 'NOT_READY', `${result.failed}; the request is marked failed`);
        }
        await markApplied();
        await conn.query(
          'INSERT INTO config_history (ts, user_id, entity, entity_id, action, before_json, after_json, reason, change_request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [toSqlDateTime(t), cr.requested_by, cr.entity, String(result.entityId), cr.action, result.before === null ? null : JSON.stringify(result.before), JSON.stringify(result.after), cr.reason, id],
        );
        await audit(
          req,
          res,
          {
            userId: session.userId,
            action: result.action,
            entity: applier.auditEntity,
            entityId: String(result.entityId),
            before: result.before,
            after: result.after,
            reason: cr.reason as string,
            authorization: { changeRequestId: id, requestedBy: cr.requested_by as number, approvedBy: session.userId, note },
          },
          conn,
        );
        await conn.commit();
        applied = { entity: cr.entity as string, entityId: result.entityId, idKey: applier.idKey, ...(applier.notify === undefined ? {} : { notify: applier.notify }) };
      } else {
        const payload = rawPayload as { rule: RuleSpec; baseVersion?: number; before?: RuleSpec };
        // Check again at approval: the channel may have changed since the request.
        const spec = validateRule(payload.rule as unknown as Record<string, unknown>);
        const advisory = (await channelSource(conn, spec.channelId)) === 'safety_system';
        let entityId: number;
        let before: unknown = null;
        if (cr.action === 'create') {
          const [ins] = await conn.query<ResultSetHeader>(
            `INSERT INTO alarm_rules (${RULE_COLUMNS.join(', ')}, source, approved_change_request_id) VALUES (${RULE_COLUMNS.map(() => '?').join(', ')}, 'igpms', ?)`,
            [...ruleValues(spec, advisory), id],
          );
          entityId = ins.insertId;
        } else {
          entityId = Number(cr.entity_id);
          const [[cur]] = await conn.query<RowDataPacket[]>(`${RULE_SELECT} WHERE r.id = ? FOR UPDATE`, [entityId]);
          if (cur === undefined || cur.version !== payload.baseVersion) {
            // Someone else's change got there first. Record the outcome instead of applying over it.
            await conn.query("UPDATE change_requests SET status = 'failed', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?", [
              session.userId,
              toSqlDateTime(t),
              'the rule changed after this request was made',
              id,
            ]);
            await conn.commit();
            throw new ApiError(409, 'STALE_VERSION', 'the rule changed after this request was made; ask for the change again');
          }
          before = specFromRow(cur as RuleRow);
          await conn.query(
            `UPDATE alarm_rules SET ${RULE_COLUMNS.map((c) => `${c} = ?`).join(', ')}, version = version + 1, approved_change_request_id = ? WHERE id = ?`,
            [...ruleValues(spec, advisory), id, entityId],
          );
        }
        await markApplied();
        await conn.query(
          'INSERT INTO config_history (ts, user_id, entity, entity_id, action, before_json, after_json, reason, change_request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [toSqlDateTime(t), cr.requested_by, 'alarm_rules', String(entityId), cr.action, before === null ? null : JSON.stringify(before), JSON.stringify(spec), cr.reason, id],
        );
        await audit(
          req,
          res,
          {
            userId: session.userId,
            action: `alarm_rule.${cr.action as string}`,
            entity: 'alarm_rule',
            entityId: String(entityId),
            before,
            after: spec,
            reason: cr.reason as string,
            authorization: { changeRequestId: id, requestedBy: cr.requested_by as number, approvedBy: session.userId, note },
          },
          conn,
        );
        await conn.commit();
        applied = { entity: 'alarm_rules', entityId, idKey: 'ruleId', notify: 'alarm_rules' };
      }
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    // The AI service reads its deployments every cycle; alarm rules are pushed to the alarm service.
    if (applied.notify !== undefined) kit.publishConfig(applied.notify);
    const [[row]] = await pool.query<RowDataPacket[]>(`${CR_SELECT} WHERE cr.id = ?`, [id]);
    res.json({ changeRequest: crView(row as RowDataPacket), entity: applied.entity, entityId: applied.entityId, [applied.idKey]: applied.entityId });
  });

  r.post('/change-requests/:id/reject', authenticate(), requirePerm('change.approve'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const { session } = auth(res);
    const note = str(req.body, 'note', { min: 5, max: 2000 }) as string;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[cr]] = await conn.query<RowDataPacket[]>('SELECT * FROM change_requests WHERE id = ? FOR UPDATE', [id]);
      if (cr === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such change request');
      if (cr.status !== 'pending') throw new ApiError(409, 'NOT_PENDING', `the request is ${cr.status as string}`);
      if (cr.requested_by === session.userId) throw new ApiError(403, 'SAME_USER', 'a change cannot be decided by the person who asked for it');
      await conn.query("UPDATE change_requests SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?", [
        session.userId,
        toSqlDateTime(now()),
        note,
        id,
      ]);
      await audit(req, res, { userId: session.userId, action: 'change.rejected', entity: 'change_request', entityId: String(id), reason: note }, conn);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    const [[row]] = await pool.query<RowDataPacket[]>(`${CR_SELECT} WHERE cr.id = ?`, [id]);
    res.json({ changeRequest: crView(row as RowDataPacket) });
  });

  return r;
}
