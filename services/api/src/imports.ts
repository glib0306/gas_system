import express from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { ApiError, badRequest } from './errors.js';
import { intParam, isoTime, type RouteKit } from './routeKit.js';

/*
 * Import job records (SRS 7.3): what the import service read from docking
 * stations and access control, and what it could not use. Read only; the
 * import service writes them.
 */

const jobView = (r: RowDataPacket, withSummary: boolean) => ({
  id: Number(r.id),
  kind: r.kind as 'dock' | 'access_control',
  fileName: r.file_name as string,
  fileSha256: r.file_sha256 as string,
  source: r.source as string,
  startedAt: isoTime(r.started_at) as string,
  finishedAt: isoTime(r.finished_at),
  status: r.status as string,
  rowsOk: Number(r.rows_ok),
  rowsFailed: Number(r.rows_failed),
  ...(withSummary && { errorSummary: (r.error_summary as string | null) ?? null }),
});

export function importsRouter(kit: RouteKit): express.Router {
  const { pool, authenticate, requirePerm } = kit;
  const r = express.Router();
  const canView = requirePerm('system.admin', 'maintenance.manage', 'personnel.manage', 'audit.view');

  r.get('/import-jobs', authenticate(), canView, async (req, res) => {
    const where: string[] = [];
    const params: unknown[] = [];
    const kind = req.query.kind as string | undefined;
    if (kind !== undefined) {
      if (!['dock', 'access_control'].includes(kind)) throw badRequest('kind must be dock or access_control');
      where.push('kind = ?');
      params.push(kind);
    }
    const status = req.query.status as string | undefined;
    if (status !== undefined) {
      if (!['running', 'ok', 'partial', 'failed'].includes(status)) throw badRequest('status must be running, ok, partial or failed');
      where.push('status = ?');
      params.push(status);
    }
    const limit = intParam(req.query.limit, 'limit', { max: 1000, def: 100 });
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, kind, file_name, file_sha256, source, started_at, finished_at, status, rows_ok, rows_failed
         FROM import_jobs ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      [...params, limit],
    );
    res.json({ jobs: rows.map((row) => jobView(row, false)) });
  });

  r.get('/import-jobs/:id', authenticate(), canView, async (req, res) => {
    const id = intParam(req.params.id, 'id', { min: 1 });
    const [[row]] = await pool.query<RowDataPacket[]>('SELECT * FROM import_jobs WHERE id = ?', [id]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', `import job ${id} not found`);
    res.json(jobView(row, true));
  });

  return r;
}
