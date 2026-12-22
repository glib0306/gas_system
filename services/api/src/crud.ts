import express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import { auth, intParam, isoTime, obj, type RouteKit } from './routeKit.js';

/*
 * Configuration tables edited directly by a permission holder (SDD 7.2, 9):
 * facilities, buildings, floors, zones, gateways, devices and channels. Each
 * write runs in one transaction with a config_history row (old and new row as
 * JSON, SDD 9) and an audit record. Rows are never deleted; devices and
 * channels are retired or disabled instead, so history keeps its references.
 */

export type FieldKind = 'text' | 'int' | 'num' | 'bool' | 'enum' | 'date' | 'ref' | 'json';

export interface FieldSpec {
  key: string;
  col: string;
  kind: FieldKind;
  required?: boolean;
  nullable?: boolean;
  /** Set on create only. */
  immutable?: boolean;
  max?: number;
  min?: number;
  values?: readonly string[];
  pattern?: RegExp;
  /** Table the id must exist in (kind ref). */
  ref?: string;
  /** Text only: checks and rewrites the value itself, in place of max and pattern. */
  normalize?: (v: unknown) => string;
  /** Checks a JSON value; returns the value to store. */
  json?: (v: unknown) => unknown;
}

type Db = PoolConnection | RouteKit['pool'];
export type Row = Record<string, unknown>;

export interface ResourceSpec {
  path: string;
  table: string;
  /** Name in config_history, audit records and change notices. */
  entity: string;
  fields: FieldSpec[];
  readPerms: string[];
  writePerms: string[];
  /** SELECT with joins; the main table is aliased t. Extra columns are added to the view by extra(). */
  select?: string;
  order: string;
  /** Query parameters that filter the list: ?facilityId=1 becomes t.facility_id = 1. */
  filters?: { query: string; col: string }[];
  extra?: (r: RowDataPacket) => Record<string, unknown>;
  /** Cross-field and cross-table checks on the whole new row (columns), before it is written. */
  check?: (db: Db, row: Row, before: Row | null) => Promise<void>;
  /** Config topic notice after a change. */
  notify?: string;
  /** Answer GET list requests only with this query, to leave an older GET handler in front. */
  listOnlyWith?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseField(f: FieldSpec, v: unknown): unknown {
  const name = f.key;
  if (v === null || (v === '' && f.kind !== 'text')) {
    if (f.nullable) return null;
    throw badRequest(`${name} is required`);
  }
  switch (f.kind) {
    case 'text': {
      if (f.normalize !== undefined) return f.normalize(v);
      if (typeof v !== 'string') throw badRequest(`${name} must be text`);
      const s = v.trim();
      if (s === '') {
        if (f.nullable) return null;
        throw badRequest(`${name} is required`);
      }
      if (s.length > (f.max ?? 255)) throw badRequest(`${name} must be at most ${f.max ?? 255} characters`);
      if (f.pattern !== undefined && !f.pattern.test(s)) throw badRequest(`${name} has the wrong format`);
      return s;
    }
    case 'int':
    case 'ref': {
      if (typeof v !== 'number' || !Number.isInteger(v)) throw badRequest(`${name} must be a whole number`);
      const min = f.kind === 'ref' ? 1 : (f.min ?? -2_147_483_648);
      if (v < min || v > (f.max ?? 4_294_967_295)) throw badRequest(`${name} must be between ${min} and ${f.max ?? 4_294_967_295}`);
      return v;
    }
    case 'num':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw badRequest(`${name} must be a number`);
      if ((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) throw badRequest(`${name} must be between ${f.min ?? '-inf'} and ${f.max ?? 'inf'}`);
      return v;
    case 'bool':
      if (typeof v !== 'boolean') throw badRequest(`${name} must be true or false`);
      return v;
    case 'enum':
      if (typeof v !== 'string' || !(f.values ?? []).includes(v)) throw badRequest(`${name} must be one of ${(f.values ?? []).join(', ')}`);
      return v;
    case 'date':
      if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw badRequest(`${name} must be a date like 2026-12-31`);
      return v;
    case 'json':
      return f.json === undefined ? v : f.json(v);
  }
}

/** Column values from a request body. On create every required field must be there; on update only the fields sent. */
export function parseBody(spec: ResourceSpec, body: Record<string, unknown>, create: boolean): Row {
  const known = new Set(spec.fields.map((f) => f.key));
  for (const k of Object.keys(body)) if (!known.has(k) && k !== 'reason') throw badRequest(`unknown field ${k}`);
  const out: Row = {};
  for (const f of spec.fields) {
    const v = body[f.key];
    if (v === undefined) {
      if (create && f.required) throw badRequest(`${f.key} is required`);
      continue;
    }
    if (!create && f.immutable) throw badRequest(`${f.key} cannot be changed`);
    out[f.col] = parseField(f, v);
  }
  return out;
}

function viewOf(spec: ResourceSpec, r: RowDataPacket): Record<string, unknown> {
  const v: Record<string, unknown> = { id: r.id as number };
  for (const f of spec.fields) {
    const x = r[f.col];
    if (f.kind === 'bool') v[f.key] = x === null ? null : x === 1 || x === true;
    else if (f.kind === 'num') v[f.key] = x === null ? null : Number(x);
    else if (f.kind === 'json') v[f.key] = typeof x === 'string' ? (JSON.parse(x) as unknown) : (x ?? null);
    else v[f.key] = x ?? null;
  }
  if (r.updated_at !== undefined) v.updatedAt = isoTime(r.updated_at);
  return { ...v, ...(spec.extra?.(r) ?? {}) };
}

/** MySQL rejections that are the client's fault, worded for people. */
function dbProblem(err: unknown): ApiError | undefined {
  const e = err as { errno?: number; sqlMessage?: string };
  if (e.errno === 1062) return new ApiError(409, 'DUPLICATE', 'another record already uses that code or tag');
  if (e.errno === 3819) return badRequest(`the values break a rule: ${(e.sqlMessage ?? '').replace(/^Check constraint '([^']+)'.*$/, '$1')}`);
  if (e.errno === 1452) return badRequest('a referenced record does not exist');
  return undefined;
}

export function crudRouter(kit: RouteKit, specs: ResourceSpec[]): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();

  for (const spec of specs) {
    const select = spec.select ?? `SELECT t.* FROM ${spec.table} t`;
    const load = async (db: Db, id: number, lock = false) => {
      const [[row]] = await db.query<RowDataPacket[]>(`${select} WHERE t.id = ?${lock ? ' FOR UPDATE' : ''}`, [id]);
      return row;
    };
    const plain = async (db: Db, id: number) => {
      const [[row]] = await db.query<RowDataPacket[]>(`SELECT * FROM ${spec.table} WHERE id = ?`, [id]);
      return row as Row | undefined;
    };
    const checkRefs = async (db: Db, row: Row) => {
      for (const f of spec.fields) {
        if (f.kind !== 'ref' || row[f.col] === undefined || row[f.col] === null) continue;
        const [[hit]] = await db.query<RowDataPacket[]>(`SELECT id FROM ${f.ref as string} WHERE id = ?`, [row[f.col]]);
        if (hit === undefined) throw badRequest(`${f.key} ${String(row[f.col])} not found`);
      }
    };

    r.get(`/${spec.path}`, authenticate(), async (req, res, next) => {
      if (spec.listOnlyWith !== undefined && req.query.view !== spec.listOnlyWith) return next();
      requirePerm(...spec.readPerms)(req, res, () => undefined);
      if (res.headersSent) return;
      const where: string[] = ['1 = 1'];
      const params: unknown[] = [];
      for (const f of spec.filters ?? []) {
        if (req.query[f.query] === undefined) continue;
        where.push(`${f.col} = ?`);
        params.push(intParam(req.query[f.query], f.query));
      }
      const [rows] = await pool.query<RowDataPacket[]>(`${select} WHERE ${where.join(' AND ')} ORDER BY ${spec.order} LIMIT 5000`, params);
      res.json({ [spec.path.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())]: rows.map((x) => viewOf(spec, x)) });
    });

    r.get(`/${spec.path}/:id(\\d+)`, authenticate(), async (req, res, next) => {
      if (spec.listOnlyWith !== undefined && req.query.view !== spec.listOnlyWith) return next();
      requirePerm(...spec.readPerms)(req, res, () => undefined);
      if (res.headersSent) return;
      const row = await load(pool, intParam(req.params.id, 'id'));
      if (row === undefined) throw new ApiError(404, 'NOT_FOUND', `no such ${spec.entity.replace(/s$/, '')}`);
      res.json(viewOf(spec, row));
    });

    const write = async (req: express.Request, res: express.Response, id: number | null) => {
      const body = obj(req.body, 'body');
      const reason = typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim().slice(0, 2000) : null;
      const changes = parseBody(spec, body, id === null);
      if (id !== null && Object.keys(changes).length === 0) throw badRequest('nothing to change');
      const { session } = auth(res);
      const t = now();
      const conn = await pool.getConnection();
      let view: Record<string, unknown>;
      let newId: number;
      try {
        await conn.beginTransaction();
        const before = id === null ? null : ((await plain(conn, id)) ?? null);
        if (id !== null && before === null) throw new ApiError(404, 'NOT_FOUND', `no such ${spec.entity.replace(/s$/, '')}`);
        if (id !== null) await conn.query(`SELECT id FROM ${spec.table} WHERE id = ? FOR UPDATE`, [id]);
        const merged: Row = { ...(before ?? {}), ...changes };
        await checkRefs(conn, changes);
        await spec.check?.(conn, merged, before);
        const cols = Object.keys(changes);
        const vals = cols.map((c) => (typeof changes[c] === 'object' && changes[c] !== null ? JSON.stringify(changes[c]) : changes[c]));
        try {
          if (id === null) {
            const [ins] = await conn.query<ResultSetHeader>(`INSERT INTO ${spec.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
            newId = ins.insertId;
          } else {
            await conn.query(`UPDATE ${spec.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...vals, id]);
            newId = id;
          }
        } catch (err) {
          throw dbProblem(err) ?? err;
        }
        const after = (await plain(conn, newId)) as Row;
        await conn.query(
          'INSERT INTO config_history (ts, user_id, entity, entity_id, action, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [toSqlDateTime(t), session.userId, spec.entity, String(newId), id === null ? 'create' : 'update', before === null ? null : JSON.stringify(before), JSON.stringify(after), reason],
        );
        await audit(req, res, { userId: session.userId, action: `${spec.entity}.${id === null ? 'create' : 'update'}`, entity: spec.entity, entityId: String(newId), before, after, reason }, conn);
        view = viewOf(spec, (await load(conn, newId)) as RowDataPacket);
        await conn.commit();
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
      if (spec.notify !== undefined) kit.publishConfig(spec.notify);
      res.status(id === null ? 201 : 200).json(view);
    };

    r.post(`/${spec.path}`, authenticate(), requirePerm(...spec.writePerms), async (req, res) => write(req, res, null));
    r.patch(`/${spec.path}/:id(\\d+)`, authenticate(), requirePerm(...spec.writePerms), async (req, res) => write(req, res, intParam(req.params.id, 'id')));
  }
  return r;
}
