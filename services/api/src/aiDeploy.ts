import express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import type { ApplyResult } from './changeRequests.js';
import { ApiError, badRequest } from './errors.js';
import { auth, intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';

/*
 * AI model deployment (SDD 9.4). Shadow mode shows nothing to operators, so a
 * holder of ai.deploy starts and stops it directly, with an audit record.
 * Going active and retiring an active model change what operators see: those
 * are change requests, applied when a second person with change.approve
 * approves them (config.ts calls applyDeploymentChange inside its transaction).
 */

export const AI_ENTITY = 'ai_model_deployments';
/** Shortest shadow run before a model may go active (SDD 9.4). */
export const SHADOW_MIN_DAYS = 30;
const DAY = 86_400_000;

export interface DeploymentScope {
  zones?: number[];
  channels?: number[];
}

export type DeploymentChange =
  | { kind: 'activate'; modelId: number; confidenceThreshold: number; scope: DeploymentScope | null; replaces: number | null }
  | { kind: 'retire'; deploymentId: number };

type Db = PoolConnection | RouteKit['pool'];

function idList(v: unknown, name: string): number[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0 || v.length > 1000) throw badRequest(`scope.${name} must be a list of 1 to 1000 ids`);
  const out = v.map((x) => {
    if (typeof x !== 'number' || !Number.isInteger(x) || x <= 0) throw badRequest(`scope.${name} must hold positive whole numbers`);
    return x;
  });
  return [...new Set(out)].sort((a, b) => a - b);
}

/** null means the whole site. */
export function parseScope(v: unknown): DeploymentScope | null {
  if (v === undefined || v === null) return null;
  const o = obj(v, 'scope');
  for (const k of Object.keys(o)) if (k !== 'zones' && k !== 'channels') throw badRequest(`unknown scope field ${k}`);
  const zones = idList(o.zones, 'zones');
  const channels = idList(o.channels, 'channels');
  if (zones === undefined && channels === undefined) throw badRequest('scope needs zones or channels; leave it out for the whole site');
  return { ...(zones === undefined ? {} : { zones }), ...(channels === undefined ? {} : { channels }) };
}

export function parseThreshold(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw badRequest('confidenceThreshold must be a number from 0 to 1');
  return v;
}

async function checkScopeIds(db: Db, scope: DeploymentScope | null): Promise<void> {
  if (scope === null) return;
  for (const [key, table] of [
    ['zones', 'zones'],
    ['channels', 'channels'],
  ] as const) {
    const ids = scope[key];
    if (ids === undefined) continue;
    const [rows] = await db.query<RowDataPacket[]>(`SELECT id FROM ${table} WHERE id IN (?)`, [ids]);
    const found = new Set(rows.map((r) => Number(r.id)));
    const missing = ids.filter((i) => !found.has(i));
    if (missing.length > 0) throw badRequest(`scope ${key} not found: ${missing.slice(0, 10).join(', ')}`);
  }
}

const live = (db: Db, modelId: number, lock = false) =>
  db.query<RowDataPacket[]>(`SELECT id, stage, started_at FROM ai_model_deployments WHERE model_id = ? AND ended_at IS NULL ORDER BY id${lock ? ' FOR UPDATE' : ''}`, [modelId]);

/**
 * Why a model may not go active now, or null when it may. Checked when the
 * request is made and again when it is approved, since time and state move.
 */
export async function activationProblem(db: Db, c: Extract<DeploymentChange, { kind: 'activate' }>, t: number, lock = false): Promise<string | null> {
  const [[m]] = await db.query<RowDataPacket[]>('SELECT id, signature_ok FROM ai_models WHERE id = ?', [c.modelId]);
  if (m === undefined) return `model ${c.modelId} does not exist`;
  if (m.signature_ok !== 1) return 'the model package is not signed';
  const [deps] = await live(db, c.modelId, lock);
  if (deps.some((d) => d.stage === 'active')) return 'the model is already active';
  const shadow = deps.find((d) => d.stage === 'shadow');
  if (shadow === undefined) return 'the model is not running in shadow mode';
  const started = Date.parse(isoTime(shadow.started_at) as string);
  const days = (t - started) / DAY;
  if (days < SHADOW_MIN_DAYS) return `the model has run in shadow mode for ${Math.floor(days)} days; ${SHADOW_MIN_DAYS} are needed`;
  if (c.replaces !== null) {
    const [[r]] = await db.query<RowDataPacket[]>(`SELECT stage, ended_at FROM ai_model_deployments WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [c.replaces]);
    if (r === undefined || r.stage !== 'active' || r.ended_at !== null) return `deployment ${c.replaces} is not an active deployment`;
  }
  return null;
}

export type { ApplyResult } from './changeRequests.js';

/** Applies an approved deployment change inside the approver's transaction. */
export async function applyDeploymentChange(conn: PoolConnection, crId: number, action: string, payload: unknown, t: number): Promise<ApplyResult> {
  const change = payload as DeploymentChange;
  const ts = toSqlDateTime(t);
  if (action === 'create' && change.kind === 'activate') {
    const problem = await activationProblem(conn, change, t, true);
    if (problem !== null) return { failed: problem };
    // The shadow run ends: its results stop at go-live and stay for the record.
    await conn.query("UPDATE ai_model_deployments SET ended_at = ? WHERE model_id = ? AND stage = 'shadow' AND ended_at IS NULL", [ts, change.modelId]);
    let before: unknown = null;
    if (change.replaces !== null) {
      await conn.query("UPDATE ai_model_deployments SET stage = 'retired', ended_at = ? WHERE id = ?", [ts, change.replaces]);
      before = { retired: change.replaces };
    }
    const [ins] = await conn.query<ResultSetHeader>(
      "INSERT INTO ai_model_deployments (model_id, stage, started_at, confidence_threshold, scope, change_request_id) VALUES (?, 'active', ?, ?, ?, ?)",
      [change.modelId, ts, change.confidenceThreshold, change.scope === null ? null : JSON.stringify(change.scope), crId],
    );
    return { entityId: ins.insertId, before, after: change, action: 'ai_deployment.activate' };
  }
  if (action === 'update' && change.kind === 'retire') {
    const [[d]] = await conn.query<RowDataPacket[]>('SELECT stage, ended_at FROM ai_model_deployments WHERE id = ? FOR UPDATE', [change.deploymentId]);
    if (d === undefined || d.stage !== 'active' || d.ended_at !== null) return { failed: `deployment ${change.deploymentId} is no longer active` };
    await conn.query("UPDATE ai_model_deployments SET stage = 'retired', ended_at = ? WHERE id = ?", [ts, change.deploymentId]);
    return { entityId: change.deploymentId, before: { stage: 'active' }, after: { stage: 'retired' }, action: 'ai_deployment.retire' };
  }
  throw new ApiError(409, 'UNSUPPORTED', 'unknown AI deployment change');
}

export function aiDeployRouter(kit: RouteKit): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();

  const pendingFor = async (key: 'modelId' | 'deploymentId', id: number) => {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT id, payload FROM change_requests WHERE entity = ? AND status = 'pending'", [AI_ENTITY]);
    return rows.find((x) => {
      const p = (typeof x.payload === 'string' ? JSON.parse(x.payload) : x.payload) as Record<string, unknown>;
      return p[key] === id || (key === 'deploymentId' && p.replaces === id);
    });
  };

  const request = async (req: express.Request, res: express.Response, action: 'create' | 'update', entityId: number | null, payload: DeploymentChange, reason: string) => {
    const { session } = auth(res);
    const t = now();
    const [ins] = await pool.query<ResultSetHeader>(
      'INSERT INTO change_requests (entity, entity_id, action, payload, reason, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [AI_ENTITY, entityId === null ? null : String(entityId), action, JSON.stringify(payload), reason, session.userId, toSqlDateTime(t)],
    );
    await audit(req, res, {
      userId: session.userId,
      action: 'change.requested',
      entity: 'change_request',
      entityId: String(ins.insertId),
      after: { entity: AI_ENTITY, entityId, action, payload },
      reason,
    });
    res.status(202).json({ changeRequest: { id: ins.insertId, entity: AI_ENTITY, entityId: entityId === null ? null : String(entityId), action, payload, reason, status: 'pending', requestedAt: new Date(t).toISOString() } });
  };

  // Start shadow mode now, or ask for a model to go active (SDD 9.4).
  r.post('/ai/deployments', authenticate(), requirePerm('ai.deploy'), async (req, res) => {
    const body = obj(req.body, 'body');
    for (const k of Object.keys(body)) if (!['modelId', 'stage', 'confidenceThreshold', 'scope', 'replaces', 'reason'].includes(k)) throw badRequest(`unknown field ${k}`);
    const modelId = intParam(body.modelId, 'modelId');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const confidenceThreshold = parseThreshold(body.confidenceThreshold);
    const scope = parseScope(body.scope);
    await checkScopeIds(pool, scope);
    const t = now();

    if (body.stage === 'shadow') {
      if (body.replaces !== undefined) throw badRequest('replaces applies when going active');
      const [[m]] = await pool.query<RowDataPacket[]>('SELECT name, version, signature_ok FROM ai_models WHERE id = ?', [modelId]);
      if (m === undefined) throw new ApiError(404, 'NOT_FOUND', `model ${modelId} not found`);
      if (m.signature_ok !== 1) throw new ApiError(409, 'NOT_SIGNED', 'the model package is not signed');
      const [deps] = await live(pool, modelId);
      if (deps.length > 0) throw new ApiError(409, 'ALREADY_DEPLOYED', `the model is already running (${deps.map((d) => d.stage as string).join(', ')})`);
      const { session } = auth(res);
      const [ins] = await pool.query<ResultSetHeader>(
        "INSERT INTO ai_model_deployments (model_id, stage, started_at, confidence_threshold, scope) VALUES (?, 'shadow', ?, ?, ?)",
        [modelId, toSqlDateTime(t), confidenceThreshold, scope === null ? null : JSON.stringify(scope)],
      );
      await audit(req, res, {
        userId: session.userId,
        action: 'ai_deployment.shadow_started',
        entity: 'ai_deployment',
        entityId: String(ins.insertId),
        after: { model: `${m.name as string} ${m.version as string}`, modelId, confidenceThreshold, scope },
        reason,
      });
      res.status(201).json({ deploymentId: ins.insertId, stage: 'shadow' });
      return;
    }
    if (body.stage !== 'active') throw badRequest('stage must be shadow or active');
    const replaces = body.replaces === undefined || body.replaces === null ? null : intParam(body.replaces, 'replaces');
    const change: DeploymentChange = { kind: 'activate', modelId, confidenceThreshold, scope, replaces };
    const problem = await activationProblem(pool, change, t);
    if (problem !== null) throw new ApiError(409, 'NOT_READY', problem);
    if ((await pendingFor('modelId', modelId)) !== undefined) throw new ApiError(409, 'ALREADY_REQUESTED', 'a request for this model is already waiting for approval');
    await request(req, res, 'create', null, change, reason);
  });

  // Stop a shadow run now, or ask for an active deployment to be retired.
  r.post('/ai/deployments/:id/retire', authenticate(), requirePerm('ai.deploy'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    for (const k of Object.keys(body)) if (k !== 'reason') throw badRequest(`unknown field ${k}`);
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const [[d]] = await pool.query<RowDataPacket[]>('SELECT stage, ended_at FROM ai_model_deployments WHERE id = ?', [id]);
    if (d === undefined) throw new ApiError(404, 'NOT_FOUND', `deployment ${id} not found`);
    if (d.ended_at !== null) throw new ApiError(409, 'ENDED', 'the deployment has already ended');
    if (d.stage === 'shadow') {
      const { session } = auth(res);
      await pool.query('UPDATE ai_model_deployments SET ended_at = ? WHERE id = ? AND ended_at IS NULL', [toSqlDateTime(now()), id]);
      await audit(req, res, { userId: session.userId, action: 'ai_deployment.shadow_stopped', entity: 'ai_deployment', entityId: String(id), reason });
      res.json({ deploymentId: id, ended: true });
      return;
    }
    if ((await pendingFor('deploymentId', id)) !== undefined) throw new ApiError(409, 'ALREADY_REQUESTED', 'a request for this deployment is already waiting for approval');
    await request(req, res, 'update', id, { kind: 'retire', deploymentId: id }, reason);
  });

  return r;
}
