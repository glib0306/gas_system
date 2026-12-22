import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { fromSqlDateTime, type AuditEntry, type Logger } from '@igpms/shared';
import { badRequest } from './errors.js';
import type { IncidentMessage } from './bus.js';
import type { Session } from './sessions.js';

/** Per-request auth context, kept in res.locals. */
export interface AuthContext {
  session: Session;
  permissions: Set<string>;
  /** Permissions the user holds but this session may not use until it passes MFA (SDD 10.3). */
  withheld: Set<string>;
}

export const auth = (res: Response) => res.locals.auth as AuthContext;

/** What the routers outside app.ts get from it. */
export interface RouteKit {
  pool: Pool;
  now: () => number;
  log: Logger;
  authenticate: (fullOnly?: boolean) => RequestHandler;
  requirePerm: (...perms: string[]) => (req: Request, res: Response, next: NextFunction) => void;
  audit: (req: Request, res: Response, entry: Omit<AuditEntry, 'deviceIdentity' | 'requestId'>, db?: Pool | PoolConnection) => Promise<number>;
  /** Tells the services that configuration changed (MQTT config topic). */
  publishConfig: (entity: string) => void;
  /** Sends an incident change to WebSocket clients through the bus (SDD 7.4). */
  publishIncident: (msg: IncidentMessage) => void;
}

export function intParam(v: unknown, name: string, opts: { min?: number; max?: number; def?: number } = {}): number {
  if (v === undefined && opts.def !== undefined) return opts.def;
  const n = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isSafeInteger(n) || n < (opts.min ?? 1) || n > (opts.max ?? Number.MAX_SAFE_INTEGER)) throw badRequest(`${name} is not a valid integer`);
  return n;
}

export function str(body: unknown, key: string, opts: { min?: number; max: number; optional?: boolean }): string | undefined {
  const v = (body as Record<string, unknown> | undefined)?.[key];
  if (v === undefined && opts.optional) return undefined;
  if (typeof v !== 'string' || v.trim().length < (opts.min ?? 1) || v.length > opts.max) {
    throw badRequest(`${key} must be a string of ${opts.min ?? 1} to ${opts.max} characters`);
  }
  return v;
}

/** A finite number, or undefined when absent. null is passed through when allowNull. */
export function num(body: Record<string, unknown>, key: string, opts: { min?: number; max?: number; int?: boolean } = {}): number | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || (opts.int === true && !Number.isInteger(v))) throw badRequest(`${key} must be a ${opts.int ? 'whole ' : ''}number`);
  if ((opts.min !== undefined && v < opts.min) || (opts.max !== undefined && v > opts.max)) throw badRequest(`${key} must be between ${opts.min ?? '-inf'} and ${opts.max ?? 'inf'}`);
  return v;
}

export function bool(body: Record<string, unknown>, key: string): boolean | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw badRequest(`${key} must be true or false`);
  return v;
}

export function obj(v: unknown, name: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw badRequest(`${name} must be an object`);
  return v as Record<string, unknown>;
}

/** A DATETIME(3) column as ISO 8601 UTC, the time format of every API response. */
export const isoTime = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(fromSqlDateTime(v as string)).toISOString());
