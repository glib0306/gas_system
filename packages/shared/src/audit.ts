import { createHash } from 'crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from './sqlTime.js';

/**
 * Hash-chained audit log (SDD 10.4, SRS FR-017).
 *
 * Each record's hash covers the previous record's hash and the record's own
 * fields, in canonical JSON. IDs are assigned from audit_chain_head under a
 * row lock, so they are consecutive: a missing ID means a deleted record.
 */

export interface AuditEntry {
  userId: number | null;
  /** Client IP, console certificate or service name. */
  deviceIdentity: string | null;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  /** Approver and change request for two-person changes. */
  authorization?: unknown;
  relatedAlarmId?: number | null;
  relatedIncidentId?: number | null;
  requestId?: string | null;
}

/** JSON with object keys sorted at every level, so equal values always hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** The fields covered by the hash, as stored. */
export interface AuditRecord {
  id: number;
  ts: string;
  user_id: number | null;
  device_identity: string | null;
  action: string;
  entity: string | null;
  entity_id: string | null;
  before_json: unknown;
  after_json: unknown;
  reason: string | null;
  authorization_json: unknown;
  related_alarm_id: number | null;
  related_incident_id: number | null;
  request_id: string | null;
}

export function auditHash(prevHash: Buffer, record: AuditRecord): Buffer {
  return createHash('sha256').update(prevHash).update(canonicalJson(record)).digest();
}

const jsonOrNull = (v: unknown) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)) as unknown);

/**
 * Writes one audit record. Pass a connection to write inside the caller's
 * transaction, so the record commits or rolls back with the change it
 * describes. Pass a pool to write in a transaction of its own.
 */
export async function writeAudit(db: Pool | PoolConnection, entry: AuditEntry, now: number): Promise<number> {
  const own = 'getConnection' in db;
  const conn = own ? await (db as Pool).getConnection() : (db as PoolConnection);
  try {
    if (own) await conn.beginTransaction();
    const [[head]] = await conn.query<RowDataPacket[]>('SELECT last_id, last_hash FROM audit_chain_head WHERE id = 1 FOR UPDATE');
    if (head === undefined) throw new Error('audit_chain_head is missing');
    const record: AuditRecord = {
      id: Number(head.last_id) + 1,
      ts: toSqlDateTime(now),
      user_id: entry.userId,
      device_identity: entry.deviceIdentity,
      action: entry.action,
      entity: entry.entity ?? null,
      entity_id: entry.entityId ?? null,
      before_json: jsonOrNull(entry.before),
      after_json: jsonOrNull(entry.after),
      reason: entry.reason ?? null,
      authorization_json: jsonOrNull(entry.authorization),
      related_alarm_id: entry.relatedAlarmId ?? null,
      related_incident_id: entry.relatedIncidentId ?? null,
      request_id: entry.requestId ?? null,
    };
    const prev = head.last_hash as Buffer;
    const hash = auditHash(prev, record);
    const json = (v: unknown) => (v === null ? null : JSON.stringify(v));
    await conn.query(
      `INSERT INTO audit_log (id, ts, user_id, device_identity, action, entity, entity_id, before_json, after_json, reason,
                              authorization_json, related_alarm_id, related_incident_id, request_id, prev_hash, row_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.ts,
        record.user_id,
        record.device_identity,
        record.action,
        record.entity,
        record.entity_id,
        json(record.before_json),
        json(record.after_json),
        record.reason,
        json(record.authorization_json),
        record.related_alarm_id,
        record.related_incident_id,
        record.request_id,
        prev,
        hash,
      ],
    );
    await conn.query('UPDATE audit_chain_head SET last_id = ?, last_hash = ? WHERE id = 1', [record.id, hash]);
    if (own) await conn.commit();
    return record.id;
  } catch (err) {
    if (own) await conn.rollback().catch(() => {});
    throw err;
  } finally {
    if (own) conn.release();
  }
}

export interface ChainCheck {
  ok: boolean;
  checked: number;
  /** First record that fails, with the reason. */
  brokenAt?: { id: number; reason: 'missing' | 'prev_hash' | 'row_hash' | 'head' };
}

/** Recomputes the whole chain (SDD 10.4: daily and on every export). */
export async function verifyAuditChain(pool: Pool, pageSize = 1000): Promise<ChainCheck> {
  let prev: Buffer = Buffer.alloc(32);
  let expectId = 1;
  let checked = 0;
  for (;;) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, ts, user_id, device_identity, action, entity, entity_id, before_json, after_json, reason, authorization_json,
              related_alarm_id, related_incident_id, request_id, prev_hash, row_hash
         FROM audit_log WHERE id >= ? ORDER BY id LIMIT ?`,
      [expectId, pageSize],
    );
    for (const r of rows) {
      const id = Number(r.id);
      if (id !== expectId) return { ok: false, checked, brokenAt: { id: expectId, reason: 'missing' } };
      if (!prev.equals(r.prev_hash as Buffer)) return { ok: false, checked, brokenAt: { id, reason: 'prev_hash' } };
      const record: AuditRecord = {
        id,
        ts: r.ts as string,
        user_id: r.user_id as number | null,
        device_identity: r.device_identity as string | null,
        action: r.action as string,
        entity: r.entity as string | null,
        entity_id: r.entity_id as string | null,
        before_json: r.before_json as unknown,
        after_json: r.after_json as unknown,
        reason: r.reason as string | null,
        authorization_json: r.authorization_json as unknown,
        related_alarm_id: r.related_alarm_id === null ? null : Number(r.related_alarm_id),
        related_incident_id: r.related_incident_id === null ? null : Number(r.related_incident_id),
        request_id: r.request_id as string | null,
      };
      const hash = auditHash(prev, record);
      if (!hash.equals(r.row_hash as Buffer)) return { ok: false, checked, brokenAt: { id, reason: 'row_hash' } };
      prev = hash;
      expectId++;
      checked++;
    }
    if (rows.length < pageSize) break;
  }
  const [[head]] = await pool.query<RowDataPacket[]>('SELECT last_id, last_hash FROM audit_chain_head WHERE id = 1');
  if (head === undefined || Number(head.last_id) !== checked || !(head.last_hash as Buffer).equals(prev)) {
    return { ok: false, checked, brokenAt: { id: checked + 1, reason: 'head' } };
  }
  return { ok: true, checked };
}
