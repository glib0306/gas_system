import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import type { AccessEvent, DockRecord, Parsed, RowError } from './records.js';

export type ImportKind = 'dock' | 'access_control';

export interface FileInfo {
  kind: ImportKind;
  fileName: string;
  sha256: string;
  source: string;
}

export interface JobResult {
  jobId: number;
  status: 'ok' | 'partial' | 'failed';
  rowsOk: number;
  rowsFailed: number;
  /** Records already stored by an earlier file. */
  already: number;
  summary: string | null;
}

export interface ImportStore {
  /** The job that already imported a file with this content, if any. */
  findJob(kind: ImportKind, sha256: string): Promise<number | null>;
  importDock(file: FileInfo, parsed: Parsed<DockRecord>): Promise<JobResult | 'duplicate'>;
  importAccess(file: FileInfo, parsed: Parsed<AccessEvent>): Promise<JobResult | 'duplicate'>;
  /** Records a file that could not be read at all. */
  recordFailed(file: FileInfo, error: string): Promise<number | 'duplicate'>;
}

/** What applying one record did. A string is the reason it failed. */
type Applied = 'stored' | 'already' | string;

const SUMMARY_MAX = 60_000;
const ERRORS_LISTED = 200;

export function summarize(errors: RowError[], skipped: Record<string, number>, already: number): string | null {
  const parts: string[] = [];
  for (const [type, n] of Object.entries(skipped)) parts.push(`${n} ${type} record(s) skipped: not stored by this version`);
  if (already > 0) parts.push(`${already} record(s) were already recorded`);
  const sorted = [...errors].sort((a, b) => a.line - b.line);
  for (const e of sorted.slice(0, ERRORS_LISTED)) parts.push(`line ${e.line}: ${e.message}`);
  if (sorted.length > ERRORS_LISTED) parts.push(`... and ${sorted.length - ERRORS_LISTED} more errors`);
  if (parts.length === 0) return null;
  const text = parts.join('\n');
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}\n... (cut)` : text;
}

export function jobStatus(rowsOk: number, rowsFailed: number, already: number): JobResult['status'] {
  if (rowsFailed === 0) return 'ok';
  return rowsOk + already > 0 ? 'partial' : 'failed';
}

const isDuplicateKey = (err: unknown) => (err as { code?: string }).code === 'ER_DUP_ENTRY';

export class MysqlImportStore implements ImportStore {
  constructor(private readonly pool: Pool) {}

  async findJob(kind: ImportKind, sha256: string): Promise<number | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT id FROM import_jobs WHERE kind = ? AND file_sha256 = ?', [kind, sha256]);
    return rows[0] === undefined ? null : Number(rows[0].id);
  }

  async recordFailed(file: FileInfo, error: string): Promise<number | 'duplicate'> {
    try {
      const [r] = await this.pool.query<ResultSetHeader>(
        `INSERT INTO import_jobs (kind, file_name, file_sha256, source, finished_at, status, error_summary)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(3), 'failed', ?)`,
        [file.kind, file.fileName.slice(0, 255), file.sha256, file.source, error.slice(0, SUMMARY_MAX)],
      );
      return r.insertId;
    } catch (err) {
      if (isDuplicateKey(err)) return 'duplicate';
      throw err;
    }
  }

  importDock(file: FileInfo, parsed: Parsed<DockRecord>): Promise<JobResult | 'duplicate'> {
    const devices = new Map<string, number | string>();
    const device = async (conn: PoolConnection, serial: string): Promise<number | string> => {
      let d = devices.get(serial);
      if (d === undefined) {
        const [rows] = await conn.query<RowDataPacket[]>("SELECT id FROM devices WHERE serial_no = ? AND status <> 'retired'", [serial]);
        d = rows.length === 1 && rows[0] !== undefined ? Number(rows[0].id) : rows.length === 0 ? `no device has serial number ${serial}` : `serial number ${serial} matches ${rows.length} devices`;
        devices.set(serial, d);
      }
      return d;
    };
    return this.run(file, parsed, async (conn, jobId, rec): Promise<Applied> => {
      const deviceId = await device(conn, rec.serialNo);
      if (typeof deviceId === 'string') return deviceId;
      const at = toSqlDateTime(rec.performedAt);
      if (rec.kind === 'bump') {
        const [dup] = await conn.query<RowDataPacket[]>('SELECT 1 FROM bump_tests WHERE device_id = ? AND performed_at = ? AND gas = ? LIMIT 1', [deviceId, at, rec.gas]);
        if (dup.length > 0) return 'already';
        await conn.query(
          `INSERT INTO bump_tests (device_id, performed_at, gas, conc, unit, result, source, import_job_id)
           VALUES (?, ?, ?, ?, ?, ?, 'dock_import', ?)`,
          [deviceId, at, rec.gas, rec.conc, rec.unit, rec.result, jobId],
        );
        return 'stored';
      }
      const [dup] = await conn.query<RowDataPacket[]>('SELECT 1 FROM calibration_records WHERE device_id = ? AND performed_at = ? AND cal_gas = ? LIMIT 1', [deviceId, at, rec.gas]);
      if (dup.length > 0) return 'already';
      await conn.query(
        `INSERT INTO calibration_records (device_id, performed_at, performed_by, cal_gas, cal_gas_conc, cal_gas_unit, cal_gas_lot, cal_gas_expiry,
           zero_before, zero_after, span_before, span_after, result, next_due, source, import_job_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dock_import', ?)`,
        [deviceId, at, rec.performedBy, rec.gas, rec.conc, rec.unit, rec.lot, rec.expiry, rec.zeroBefore, rec.zeroAfter, rec.spanBefore, rec.spanAfter, rec.result, rec.nextDue, jobId],
      );
      return 'stored';
    });
  }

  importAccess(file: FileInfo, parsed: Parsed<AccessEvent>): Promise<JobResult | 'duplicate'> {
    const workers = new Map<string, { id: number; facilityId: number } | null>();
    const zones = new Map<string, number | null>();
    return this.run(file, parsed, async (conn, _jobId, ev): Promise<Applied> => {
      let w = workers.get(ev.badgeId);
      if (w === undefined) {
        const [rows] = await conn.query<RowDataPacket[]>('SELECT id, facility_id FROM workers WHERE badge_id = ?', [ev.badgeId]);
        w = rows[0] === undefined ? null : { id: Number(rows[0].id), facilityId: Number(rows[0].facility_id) };
        workers.set(ev.badgeId, w);
      }
      if (w === null) return `badge ${ev.badgeId} is not registered to a worker`;
      const zoneKey = `${w.facilityId}:${ev.zoneCode}`;
      let zoneId = zones.get(zoneKey);
      if (zoneId === undefined) {
        const [rows] = await conn.query<RowDataPacket[]>('SELECT id FROM zones WHERE facility_id = ? AND code = ?', [w.facilityId, ev.zoneCode]);
        zoneId = rows[0] === undefined ? null : Number(rows[0].id);
        zones.set(zoneKey, zoneId);
      }
      if (zoneId === null) return `zone ${ev.zoneCode} does not exist at the worker's facility`;
      const at = toSqlDateTime(ev.ts);
      if (ev.event === 'out') {
        const [dup] = await conn.query<RowDataPacket[]>('SELECT 1 FROM zone_presence WHERE worker_id = ? AND zone_id = ? AND exited_at = ? LIMIT 1', [w.id, zoneId, at]);
        if (dup.length > 0) return 'already';
        const [r] = await conn.query<ResultSetHeader>(
          `UPDATE zone_presence SET exited_at = ?
           WHERE worker_id = ? AND zone_id = ? AND exited_at IS NULL AND entered_at <= ?
           ORDER BY entered_at DESC LIMIT 1`,
          [at, w.id, zoneId, at],
        );
        return r.affectedRows === 1 ? 'stored' : `exit from zone ${ev.zoneCode} with no open entry for badge ${ev.badgeId}`;
      }
      const [dup] = await conn.query<RowDataPacket[]>('SELECT 1 FROM zone_presence WHERE worker_id = ? AND zone_id = ? AND entered_at = ? LIMIT 1', [w.id, zoneId, at]);
      if (dup.length > 0) return 'already';
      // A person is in one place at a time: an entry closes any earlier open entry.
      await conn.query('UPDATE zone_presence SET exited_at = ? WHERE worker_id = ? AND exited_at IS NULL AND entered_at <= ?', [at, w.id, at]);
      await conn.query('INSERT INTO zone_presence (worker_id, zone_id, entered_at, source) VALUES (?, ?, ?, ?)', [w.id, zoneId, at, ev.event === 'muster' ? 'muster' : 'badge']);
      return 'stored';
    });
  }

  /**
   * Imports one file in one transaction, so a crash part-way leaves nothing
   * behind and the file is read again on the next scan. Each record has its
   * own savepoint, so a bad record does not undo the good ones.
   */
  private async run<T extends { line: number }>(
    file: FileInfo,
    parsed: Parsed<T>,
    apply: (conn: PoolConnection, jobId: number, rec: T) => Promise<Applied>,
  ): Promise<JobResult | 'duplicate'> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      let jobId: number;
      try {
        const [r] = await conn.query<ResultSetHeader>('INSERT INTO import_jobs (kind, file_name, file_sha256, source) VALUES (?, ?, ?, ?)', [
          file.kind,
          file.fileName.slice(0, 255),
          file.sha256,
          file.source,
        ]);
        jobId = r.insertId;
      } catch (err) {
        await conn.rollback();
        if (isDuplicateKey(err)) return 'duplicate';
        throw err;
      }
      const errors: RowError[] = [...parsed.errors];
      let ok = 0;
      let already = 0;
      for (const rec of parsed.records) {
        await conn.query('SAVEPOINT rec');
        let outcome: Applied;
        try {
          outcome = await apply(conn, jobId, rec);
        } catch (err) {
          const e = err as { code?: string; sqlMessage?: string; message?: string };
          // Database errors on one record (a bad value, a constraint) fail that record only.
          if (e.code === undefined || !e.code.startsWith('ER_')) throw err;
          outcome = `database refused the record (${e.code}: ${e.sqlMessage ?? e.message ?? ''})`;
        }
        if (outcome === 'stored') {
          ok++;
          await conn.query('RELEASE SAVEPOINT rec');
        } else if (outcome === 'already') {
          already++;
          await conn.query('RELEASE SAVEPOINT rec');
        } else {
          errors.push({ line: rec.line, message: outcome });
          await conn.query('ROLLBACK TO SAVEPOINT rec');
        }
      }
      const status = jobStatus(ok, errors.length, already);
      const summary = summarize(errors, parsed.skipped, already);
      await conn.query('UPDATE import_jobs SET finished_at = CURRENT_TIMESTAMP(3), status = ?, rows_ok = ?, rows_failed = ?, error_summary = ? WHERE id = ?', [
        status,
        ok,
        errors.length,
        summary,
        jobId,
      ]);
      await conn.commit();
      return { jobId, status, rowsOk: ok, rowsFailed: errors.length, already, summary };
    } catch (err) {
      await conn.rollback().catch(() => undefined);
      throw err;
    } finally {
      conn.release();
    }
  }
}
