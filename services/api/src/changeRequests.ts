import type express from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { auth, isoTime, type RouteKit } from './routeKit.js';

/*
 * Two-person changes (SDD 7.3). A request stores the full proposed change;
 * another user with change.approve applies it. config.ts owns the approve and
 * reject endpoints and calls the entity's applier inside its transaction.
 */

export const crView = (r: RowDataPacket) => ({
  id: Number(r.id),
  entity: r.entity as string,
  entityId: r.entity_id as string | null,
  action: r.action as string,
  payload: typeof r.payload === 'string' ? (JSON.parse(r.payload) as unknown) : (r.payload as unknown),
  reason: r.reason as string,
  requestedBy: { id: r.requested_by as number, displayName: r.requested_name as string },
  requestedAt: isoTime(r.requested_at) as string,
  status: r.status as string,
  decidedBy: r.decided_by === null ? null : { id: r.decided_by as number, displayName: r.decided_name as string },
  decidedAt: isoTime(r.decided_at),
  decisionNote: r.decision_note as string | null,
  appliedAt: isoTime(r.applied_at),
});

export const CR_SELECT = `SELECT cr.*, ru.display_name AS requested_name, du.display_name AS decided_name
    FROM change_requests cr
    JOIN users ru ON ru.id = cr.requested_by
    LEFT JOIN users du ON du.id = cr.decided_by`;

/** What an applier did, or why it could not: the target is no longer in the state the request assumed. */
export type ApplyResult = { failed: string } | { entityId: number; before: unknown; after: unknown; action: string };

export interface ChangeApplier {
  /** Applies an approved change inside the approver's transaction. */
  apply(conn: PoolConnection, crId: number, action: string, payload: unknown, t: number): Promise<ApplyResult>;
  /** Entity name in the audit record. */
  auditEntity: string;
  /** Response field that carries the changed row's id. */
  idKey: string;
  /** Config topic notice after the change, if the services cache this entity. */
  notify?: string;
}

/** Stores a change request, audits it, and answers 202 with the request. */
export async function submitChangeRequest(
  kit: RouteKit,
  req: express.Request,
  res: express.Response,
  c: { entity: string; entityId: number | string | null; action: 'create' | 'update' | 'delete'; payload: unknown; reason: string },
): Promise<void> {
  const { session } = auth(res);
  const [ins] = await kit.pool.query<ResultSetHeader>(
    'INSERT INTO change_requests (entity, entity_id, action, payload, reason, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [c.entity, c.entityId === null ? null : String(c.entityId), c.action, JSON.stringify(c.payload), c.reason, session.userId, toSqlDateTime(kit.now())],
  );
  await kit.audit(req, res, {
    userId: session.userId,
    action: 'change.requested',
    entity: 'change_request',
    entityId: String(ins.insertId),
    after: { entity: c.entity, entityId: c.entityId, action: c.action, payload: c.payload },
    reason: c.reason,
  });
  const [[row]] = await kit.pool.query<RowDataPacket[]>(`${CR_SELECT} WHERE cr.id = ?`, [ins.insertId]);
  res.status(202).json(crView(row as RowDataPacket));
}

/** Pending requests for one entity, so a second request for the same thing can be refused. */
export async function pendingFor(kit: RouteKit, entity: string): Promise<{ id: number; entityId: string | null; payload: unknown }[]> {
  const [rows] = await kit.pool.query<RowDataPacket[]>("SELECT id, entity_id, payload FROM change_requests WHERE entity = ? AND status = 'pending'", [entity]);
  return rows.map((r) => ({ id: Number(r.id), entityId: r.entity_id as string | null, payload: typeof r.payload === 'string' ? (JSON.parse(r.payload) as unknown) : (r.payload as unknown) }));
}
