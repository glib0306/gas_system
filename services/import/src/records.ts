import { CsvError, csvObjects } from './csv.js';

/**
 * File formats accepted by the import service (SRS 7.3, decision D-14).
 *
 * Vendor docking stations each have their own export. A small converter per
 * vendor (or the dock's own configurable export) produces this neutral format,
 * so the importer itself stays vendor-neutral.
 *
 * Dock file, CSV with a header row, or JSON (an array of objects, or
 * { "records": [...] }) with the same keys:
 *   record_type   bump | calibration | alarm_event | datalog
 *   serial_no     detector serial number, as stored on the device record
 *   performed_at  ISO 8601 time with a zone, e.g. 2026-12-20T08:15:00+01:00 or ...Z
 *   gas, conc, unit, result
 *   calibration only: performed_by (required), cal_gas_lot, cal_gas_expiry (YYYY-MM-DD),
 *                     zero_before, zero_after, span_before, span_after, next_due (YYYY-MM-DD)
 * alarm_event and datalog rows are counted and skipped: no table stores them yet.
 *
 * Access control file, CSV:
 *   badge_id, event (in | out | muster), zone_code, ts (ISO 8601 with a zone), reader (optional)
 */

export interface RowError {
  line: number;
  message: string;
}

export interface BumpRecord {
  kind: 'bump';
  line: number;
  serialNo: string;
  performedAt: number;
  gas: string;
  conc: number;
  unit: string;
  result: 'pass' | 'fail';
}

export interface CalibrationRecord {
  kind: 'calibration';
  line: number;
  serialNo: string;
  performedAt: number;
  performedBy: string;
  gas: string;
  conc: number;
  unit: string;
  result: 'pass' | 'fail' | 'adjusted';
  lot: string | null;
  expiry: string | null;
  zeroBefore: number | null;
  zeroAfter: number | null;
  spanBefore: number | null;
  spanAfter: number | null;
  nextDue: string | null;
}

export type DockRecord = BumpRecord | CalibrationRecord;

export interface AccessEvent {
  line: number;
  badgeId: string;
  event: 'in' | 'out' | 'muster';
  zoneCode: string;
  ts: number;
  reader: string | null;
}

export interface Parsed<T> {
  records: T[];
  errors: RowError[];
  /** Rows of a type that is read but not stored, by type. */
  skipped: Record<string, number>;
}

/** Thrown when the file as a whole cannot be read. */
export class FileFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileFormatError';
  }
}

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

class RowReader {
  readonly problems: string[] = [];
  constructor(private readonly row: Record<string, unknown>) {}

  private raw(key: string): string | undefined {
    const v = this.row[key];
    if (v === undefined || v === null) return undefined;
    const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : undefined;
    if (s === undefined) {
      this.problems.push(`${key} must be text or a number`);
      return undefined;
    }
    return s === '' ? undefined : s;
  }

  text(key: string, max: number, required = true): string | null {
    const v = this.raw(key);
    if (v === undefined) {
      if (required) this.problems.push(`${key} is missing`);
      return null;
    }
    if (v.length > max) {
      this.problems.push(`${key} is longer than ${max} characters`);
      return null;
    }
    // Control characters have no place in these fields.
    if (/[\u0000-\u001f\u007f]/.test(v)) {
      this.problems.push(`${key} contains control characters`);
      return null;
    }
    return v;
  }

  number(key: string, required = false): number | null {
    const v = this.raw(key);
    if (v === undefined) {
      if (required) this.problems.push(`${key} is missing`);
      return null;
    }
    const n = Number(v);
    if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(v) || !Number.isFinite(n)) {
      this.problems.push(`${key} is not a number`);
      return null;
    }
    return n;
  }

  time(key: string): number {
    const v = this.raw(key);
    if (v === undefined) {
      this.problems.push(`${key} is missing`);
      return NaN;
    }
    const t = ISO_WITH_ZONE.test(v) ? Date.parse(v) : NaN;
    if (!Number.isFinite(t)) this.problems.push(`${key} must be an ISO 8601 time with a zone, such as 2026-12-20T08:15:00Z`);
    return t;
  }

  date(key: string): string | null {
    const v = this.raw(key);
    if (v === undefined) return null;
    if (!DATE.test(v) || !Number.isFinite(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
      this.problems.push(`${key} must be a date, YYYY-MM-DD`);
      return null;
    }
    return v;
  }

  oneOf<T extends string>(key: string, allowed: readonly T[]): T | null {
    const v = this.raw(key)?.toLowerCase();
    if (v === undefined) {
      this.problems.push(`${key} is missing`);
      return null;
    }
    if (!(allowed as readonly string[]).includes(v)) {
      this.problems.push(`${key} must be one of ${allowed.join(', ')}`);
      return null;
    }
    return v as T;
  }
}

/** Times further ahead than this are refused: a dock clock that is far off. */
const FUTURE_SLACK_MS = 10 * 60_000;

function dockRows(text: string, fileName: string, maxRows: number): { line: number; row: Record<string, unknown> }[] {
  if (/\.json$/i.test(fileName)) {
    let doc: unknown;
    try {
      doc = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (err) {
      throw new FileFormatError(`not valid JSON: ${(err as Error).message}`);
    }
    const list = Array.isArray(doc) ? doc : doc !== null && typeof doc === 'object' ? (doc as { records?: unknown }).records : undefined;
    if (!Array.isArray(list)) throw new FileFormatError('JSON must be an array of records or { "records": [...] }');
    if (list.length > maxRows) throw new FileFormatError(`more than ${maxRows} records`);
    // For JSON the "line" is the record's position, counted from 1.
    return list.map((r, k) => ({ line: k + 1, row: r !== null && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : { __bad: true } }));
  }
  if (/\.csv$/i.test(fileName)) {
    try {
      return csvObjects(text, maxRows);
    } catch (err) {
      if (err instanceof CsvError) throw new FileFormatError(err.message);
      throw err;
    }
  }
  throw new FileFormatError('only .csv and .json files are read');
}

export function parseDockFile(text: string, fileName: string, now: number, maxRows = 100_000): Parsed<DockRecord> {
  const out: Parsed<DockRecord> = { records: [], errors: [], skipped: {} };
  for (const { line, row } of dockRows(text, fileName, maxRows)) {
    if (row.__bad === true) {
      out.errors.push({ line, message: 'record is not an object' });
      continue;
    }
    const r = new RowReader(row);
    const type = r.oneOf('record_type', ['bump', 'calibration', 'alarm_event', 'datalog'] as const);
    if (type === 'alarm_event' || type === 'datalog') {
      out.skipped[type] = (out.skipped[type] ?? 0) + 1;
      continue;
    }
    if (type === null) {
      out.errors.push({ line, message: r.problems.join('; ') });
      continue;
    }
    const serialNo = r.text('serial_no', 64);
    const performedAt = r.time('performed_at');
    const gas = r.text('gas', 32);
    const conc = r.number('conc', true);
    const unit = r.text('unit', 16);
    if (Number.isFinite(performedAt) && performedAt > now + FUTURE_SLACK_MS) r.problems.push('performed_at is in the future');
    if (conc !== null && conc < 0) r.problems.push('conc cannot be negative');
    if (type === 'bump') {
      const result = r.oneOf('result', ['pass', 'fail'] as const);
      if (r.problems.length > 0 || result === null) {
        out.errors.push({ line, message: r.problems.join('; ') });
        continue;
      }
      out.records.push({ kind: 'bump', line, serialNo: serialNo as string, performedAt, gas: gas as string, conc: conc as number, unit: unit as string, result });
      continue;
    }
    const result = r.oneOf('result', ['pass', 'fail', 'adjusted'] as const);
    const performedBy = r.text('performed_by', 128);
    const lot = r.text('cal_gas_lot', 64, false);
    const expiry = r.date('cal_gas_expiry');
    const zeroBefore = r.number('zero_before');
    const zeroAfter = r.number('zero_after');
    const spanBefore = r.number('span_before');
    const spanAfter = r.number('span_after');
    const nextDue = r.date('next_due');
    if (r.problems.length > 0 || result === null) {
      out.errors.push({ line, message: r.problems.join('; ') });
      continue;
    }
    out.records.push({
      kind: 'calibration',
      line,
      serialNo: serialNo as string,
      performedAt,
      performedBy: performedBy as string,
      gas: gas as string,
      conc: conc as number,
      unit: unit as string,
      result,
      lot,
      expiry,
      zeroBefore,
      zeroAfter,
      spanBefore,
      spanAfter,
      nextDue,
    });
  }
  return out;
}

export function parseAccessFile(text: string, fileName: string, now: number, maxRows = 200_000): Parsed<AccessEvent> {
  if (!/\.csv$/i.test(fileName)) throw new FileFormatError('access control files must be .csv');
  let rows;
  try {
    rows = csvObjects(text, maxRows);
  } catch (err) {
    if (err instanceof CsvError) throw new FileFormatError(err.message);
    throw err;
  }
  const out: Parsed<AccessEvent> = { records: [], errors: [], skipped: {} };
  for (const { line, row } of rows) {
    const r = new RowReader(row);
    const badgeId = r.text('badge_id', 64);
    const event = r.oneOf('event', ['in', 'out', 'muster'] as const);
    const zoneCode = r.text('zone_code', 16);
    const ts = r.time('ts');
    const reader = r.text('reader', 64, false);
    if (Number.isFinite(ts) && ts > now + FUTURE_SLACK_MS) r.problems.push('ts is in the future');
    if (r.problems.length > 0 || event === null) {
      out.errors.push({ line, message: r.problems.join('; ') });
      continue;
    }
    out.records.push({ line, badgeId: badgeId as string, event, zoneCode: zoneCode as string, ts, reader });
  }
  // Apply in time order; equal times keep file order.
  out.records.sort((a, b) => a.ts - b.ts || a.line - b.line);
  return out;
}
