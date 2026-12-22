import express from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import { csvCell } from './reports.js';
import { auth, intParam, isoTime, type RouteKit } from './routeKit.js';

/*
 * The report types after the alarm report (SRS FR-015, SDD 7.2): monitoring,
 * incidents, calibration, maintenance and exposure. Each one answers with the
 * same shape, a summary and one or more tables, so the web client and the CSV
 * writer handle them all the same way.
 */

export type Cell = string | number | boolean | null;

export interface ReportSection {
  title: string;
  columns: string[];
  rows: Cell[][];
}

export interface TabularReport {
  type: string;
  title: string;
  from: string;
  to: string;
  generatedAt: string;
  /** Label and value pairs shown above the tables. */
  summary: [string, Cell][];
  sections: ReportSection[];
  /** Notes on how the figures were worked out. */
  notes: string[];
}

export const REPORT_TYPES = ['monitoring', 'incidents', 'calibration', 'maintenance', 'exposure'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

const MAX_SPAN_MS = 92 * 86_400_000;
const MAX_ROWS = 50_000;
/** Periods longer than this read the 15-minute table instead of the 1-minute one. */
export const ONE_MINUTE_LIMIT_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
const CSV_BOM = String.fromCharCode(0xfeff);

const round = (v: number | null, d = 2): number | null => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const pct = (part: number, whole: number): number | null => (whole <= 0 ? null : round((part / whole) * 100, 1));
const n = (v: unknown): number => Number(v ?? 0);
const opt = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const date10 = (v: unknown): string | null => (v === null || v === undefined ? null : String(v).slice(0, 10));

export function reportToCsv(r: TabularReport): string {
  const rows: Cell[][] = [[r.title], ['From', r.from], ['To', r.to], ['Generated', r.generatedAt], ...r.summary.map(([k, v]) => [k, v])];
  for (const s of r.sections) rows.push([], [s.title], s.columns, ...s.rows);
  if (r.notes.length > 0) rows.push([], ['Notes'], ...r.notes.map((x) => [x]));
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Per-channel figures from the aggregate tables. */
export interface ChannelAggregate {
  channelId: number;
  tag: string;
  zone: string;
  gas: string | null;
  unit: string;
  intervals: number;
  goodIntervals: number;
  samples: number;
  goodSamples: number;
  min: number | null;
  max: number | null;
  /** Sum of v_avg weighted by good samples. */
  weightedSum: number;
  alarms: number;
}

/**
 * Availability is the share of the period with at least one good sample in
 * the interval. A channel with no rows at all shows 0 %.
 */
export function monitoringRow(c: ChannelAggregate, periodMs: number, intervalMs: number): Cell[] {
  const expected = Math.max(1, Math.floor(periodMs / intervalMs));
  return [
    c.tag,
    c.zone,
    c.gas,
    c.unit,
    round(c.min, 3),
    c.goodSamples === 0 ? null : round(c.weightedSum / c.goodSamples, 3),
    round(c.max, 3),
    pct(Math.min(c.goodIntervals, expected), expected) ?? 0,
    pct(c.goodSamples, c.samples),
    c.alarms,
  ];
}

export function reportTypesRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, now, authenticate, requirePerm } = kit;
  const r = express.Router();

  r.get('/reports/:type', authenticate(), requirePerm('report.view'), async (req, res, next) => {
    const type = req.params.type as ReportType;
    // /reports/alarms is in reports.ts.
    if (!(REPORT_TYPES as readonly string[]).includes(type)) {
      next();
      return;
    }
    const a = auth(res);
    if (type === 'exposure' && !a.permissions.has('exposure.view')) {
      throw new ApiError(403, 'FORBIDDEN', 'the exposure report needs exposure.view as well as report.view');
    }
    const to = req.query.to === undefined ? now() : parseTime(req.query.to, 'to');
    const from = req.query.from === undefined ? to - 7 * DAY_MS : parseTime(req.query.from, 'from');
    if (from >= to) throw badRequest('from must be before to');
    if (to - from > MAX_SPAN_MS) throw badRequest('the report covers at most 92 days');
    const format = (req.query.format as string | undefined) ?? 'json';
    if (format !== 'json' && format !== 'csv') throw badRequest('format must be json or csv');
    const facilityId = req.query.facilityId === undefined ? null : intParam(req.query.facilityId, 'facilityId');

    const base = { from: new Date(from).toISOString(), to: new Date(to).toISOString(), generatedAt: new Date(now()).toISOString() };
    const f = toSqlDateTime(from);
    const t = toSqlDateTime(to);
    const facilitySql = (col: string) => (facilityId === null ? '' : ` AND ${col} = ${Number(facilityId)}`);
    const capped = (rows: RowDataPacket[]) => {
      if (rows.length > MAX_ROWS) throw new ApiError(422, 'TOO_MANY_ROWS', 'too many rows for one report; choose a shorter period or one facility');
      return rows;
    };

    let report: TabularReport;
    if (type === 'monitoring') {
      const fine = to - from <= ONE_MINUTE_LIMIT_MS;
      const table = fine ? 'readings_1m' : 'readings_15m';
      const intervalMs = fine ? 60_000 : 900_000;
      const rows = capped(
        (
          await pool.query<RowDataPacket[]>(
            `SELECT c.id, c.tag, c.gas_code, c.unit, z.code AS zone_code,
                    COUNT(r.ts) AS intervals, COALESCE(SUM(r.n_good > 0), 0) AS good_intervals,
                    COALESCE(SUM(r.n_samples), 0) AS samples, COALESCE(SUM(r.n_good), 0) AS good_samples,
                    MIN(r.v_min) AS vmin, MAX(r.v_max) AS vmax, COALESCE(SUM(r.v_avg * r.n_good), 0) AS wsum,
                    (SELECT COUNT(*) FROM alarms al WHERE al.channel_id = c.id AND al.raised_at >= ? AND al.raised_at < ?) AS alarms
               FROM channels c
               JOIN devices d ON d.id = c.device_id
               JOIN zones z ON z.id = d.zone_id
               LEFT JOIN ${table} r ON r.channel_id = c.id AND r.ts >= ? AND r.ts < ?
              WHERE c.enabled = 1 AND c.measurement_type <> 'status'${facilitySql('z.facility_id')}
              GROUP BY c.id, c.tag, c.gas_code, c.unit, z.code
              ORDER BY c.tag
              LIMIT ?`,
            [f, t, f, t, MAX_ROWS + 1],
          )
        )[0],
      );
      const aggs: ChannelAggregate[] = rows.map((x) => ({
        channelId: Number(x.id),
        tag: x.tag as string,
        zone: x.zone_code as string,
        gas: x.gas_code as string | null,
        unit: x.unit as string,
        intervals: n(x.intervals),
        goodIntervals: n(x.good_intervals),
        samples: n(x.samples),
        goodSamples: n(x.good_samples),
        min: opt(x.vmin),
        max: opt(x.vmax),
        weightedSum: n(x.wsum),
        alarms: n(x.alarms),
      }));
      const table1 = aggs.map((c) => monitoringRow(c, to - from, intervalMs));
      const low = table1.filter((row) => (row[7] as number) < 95).length;
      report = {
        type,
        title: 'IGPMS monitoring and sensor performance report',
        ...base,
        summary: [
          ['Channels', aggs.length],
          ['Channels below 95 % availability', low],
          ['Alarms raised on these channels', aggs.reduce((s, c) => s + c.alarms, 0)],
          ['Data source', fine ? '1-minute aggregates' : '15-minute aggregates'],
        ],
        sections: [
          {
            title: 'Channels',
            columns: ['Channel', 'Zone', 'Gas', 'Unit', 'Minimum', 'Average', 'Maximum', 'Availability %', 'Good samples %', 'Alarms'],
            rows: table1,
          },
        ],
        notes: [
          `Availability is the share of ${fine ? '1-minute' : '15-minute'} intervals in the period with at least one good sample.`,
          'Minimum, average and maximum use good samples only. Status channels are left out.',
        ],
      };
    } else if (type === 'incidents') {
      const rows = capped(
        (
          await pool.query<RowDataPacket[]>(
            `SELECT i.*, fa.code AS facility_code,
                    (SELECT GROUP_CONCAT(z.code ORDER BY z.code SEPARATOR ' ') FROM incident_zones iz JOIN zones z ON z.id = iz.zone_id WHERE iz.incident_id = i.id) AS zones,
                    (SELECT COUNT(*) FROM incident_events e WHERE e.incident_id = i.id AND e.event_type = 'alarm_linked') AS alarms,
                    (SELECT COUNT(*) FROM leak_events l WHERE l.incident_id = i.id AND l.status = 'confirmed') AS leaks,
                    (SELECT COUNT(*) FROM incident_events e WHERE e.incident_id = i.id AND e.event_type = 'evacuation') AS evacuations
               FROM incidents i JOIN facilities fa ON fa.id = i.facility_id
              WHERE i.opened_at >= ? AND i.opened_at < ?${facilitySql('i.facility_id')}
              ORDER BY i.opened_at
              LIMIT ?`,
            [f, t, MAX_ROWS + 1],
          )
        )[0],
      );
      const bySeverity = new Map<string, number>();
      const closeHours: number[] = [];
      const table1 = rows.map((x) => {
        bySeverity.set(x.severity as string, (bySeverity.get(x.severity as string) ?? 0) + 1);
        const opened = fromSqlDateTime(x.opened_at as string);
        const hours = x.closed_at === null ? null : round((fromSqlDateTime(x.closed_at as string) - opened) / 3_600_000, 1);
        if (hours !== null) closeHours.push(hours);
        return [
          x.code as string,
          x.title as string,
          x.severity as string,
          x.status as string,
          x.facility_code as string,
          (x.zones as string | null) ?? '',
          isoTime(x.opened_at),
          isoTime(x.closed_at),
          hours,
          n(x.alarms),
          n(x.leaks),
          n(x.evacuations),
        ] as Cell[];
      });
      report = {
        type,
        title: 'IGPMS incident report',
        ...base,
        summary: [
          ['Incidents opened', rows.length],
          ...(['emergency', 'major', 'serious', 'minor'] as const).map((s) => [`Severity ${s}`, bySeverity.get(s) ?? 0] as [string, Cell]),
          ['Still open or contained', rows.filter((x) => x.status !== 'closed').length],
          ['Average hours to close', closeHours.length === 0 ? null : round(closeHours.reduce((s, h) => s + h, 0) / closeHours.length, 1)],
          ['Confirmed leaks', rows.reduce((s, x) => s + n(x.leaks), 0)],
        ],
        sections: [
          {
            title: 'Incidents',
            columns: ['Code', 'Title', 'Severity', 'Status', 'Facility', 'Zones', 'Opened', 'Closed', 'Hours open', 'Linked alarms', 'Confirmed leaks', 'Evacuations'],
            rows: table1,
          },
        ],
        notes: ['Incidents are counted by the time they were opened. Severity is the current one.'],
      };
    } else if (type === 'calibration') {
      const cal = capped(
        (
          await pool.query<RowDataPacket[]>(
            `SELECT cr.*, d.tag AS device_tag, c.tag AS channel_tag
               FROM calibration_records cr
               JOIN devices d ON d.id = cr.device_id
               JOIN zones z ON z.id = d.zone_id
               LEFT JOIN channels c ON c.id = cr.channel_id
              WHERE cr.performed_at >= ? AND cr.performed_at < ?${facilitySql('z.facility_id')}
              ORDER BY cr.performed_at
              LIMIT ?`,
            [f, t, MAX_ROWS + 1],
          )
        )[0],
      );
      const bumps = capped(
        (
          await pool.query<RowDataPacket[]>(
            `SELECT b.*, d.tag AS device_tag
               FROM bump_tests b JOIN devices d ON d.id = b.device_id JOIN zones z ON z.id = d.zone_id
              WHERE b.performed_at >= ? AND b.performed_at < ?${facilitySql('z.facility_id')}
              ORDER BY b.performed_at
              LIMIT ?`,
            [f, t, MAX_ROWS + 1],
          )
        )[0],
      );
      const today = new Date(to).toISOString().slice(0, 10);
      const [overdue] = await pool.query<RowDataPacket[]>(
        `SELECT c.tag, d.tag AS device_tag, z.code AS zone_code, c.calibration_due
           FROM channels c JOIN devices d ON d.id = c.device_id JOIN zones z ON z.id = d.zone_id
          WHERE c.enabled = 1 AND d.status = 'active' AND c.calibration_due IS NOT NULL AND c.calibration_due < ?${facilitySql('z.facility_id')}
          ORDER BY c.calibration_due, c.tag`,
        [today],
      );
      const count = (rows: RowDataPacket[], result: string) => rows.filter((x) => x.result === result).length;
      report = {
        type,
        title: 'IGPMS calibration and bump test report',
        ...base,
        summary: [
          ['Calibrations', cal.length],
          ['Calibrations passed', count(cal, 'pass')],
          ['Calibrations adjusted', count(cal, 'adjusted')],
          ['Calibrations failed', count(cal, 'fail')],
          ['Bump tests', bumps.length],
          ['Bump tests failed', count(bumps, 'fail')],
          ['Channels overdue for calibration at the end of the period', overdue.length],
        ],
        sections: [
          {
            title: 'Calibrations',
            columns: ['Performed', 'Device', 'Channel', 'By', 'Gas', 'Concentration', 'Unit', 'Zero before', 'Zero after', 'Span before', 'Span after', 'Result', 'Next due', 'Source'],
            rows: cal.map((x) => [
              isoTime(x.performed_at),
              x.device_tag as string,
              x.channel_tag as string | null,
              x.performed_by as string,
              x.cal_gas as string,
              n(x.cal_gas_conc),
              x.cal_gas_unit as string,
              opt(x.zero_before),
              opt(x.zero_after),
              opt(x.span_before),
              opt(x.span_after),
              x.result as string,
              date10(x.next_due),
              x.source as string,
            ]),
          },
          {
            title: 'Bump tests',
            columns: ['Performed', 'Device', 'Gas', 'Concentration', 'Unit', 'Result', 'Source'],
            rows: bumps.map((x) => [isoTime(x.performed_at), x.device_tag as string, x.gas as string, n(x.conc), x.unit as string, x.result as string, x.source as string]),
          },
          {
            title: 'Overdue calibrations',
            columns: ['Channel', 'Device', 'Zone', 'Due'],
            rows: overdue.map((x) => [x.tag as string, x.device_tag as string, x.zone_code as string, date10(x.calibration_due)]),
          },
        ],
        notes: ['Overdue means an enabled channel on an active device whose calibration due date is before the end of the period.'],
      };
    } else if (type === 'maintenance') {
      const fd = new Date(from).toISOString().slice(0, 10);
      const td = new Date(to).toISOString().slice(0, 10);
      const rows = capped(
        (
          await pool.query<RowDataPacket[]>(
            `SELECT m.*, d.tag AS device_tag, au.display_name AS assigned_name, cu.display_name AS completed_name
               FROM maintenance_tasks m
               LEFT JOIN devices d ON d.id = m.device_id
               LEFT JOIN zones z ON z.id = d.zone_id
               LEFT JOIN users au ON au.id = m.assigned_to
               LEFT JOIN users cu ON cu.id = m.completed_by
              WHERE ((m.due_date >= ? AND m.due_date < ?) OR (m.completed_at >= ? AND m.completed_at < ?))${facilityId === null ? '' : ` AND z.facility_id = ${Number(facilityId)}`}
              ORDER BY m.due_date, m.id
              LIMIT ?`,
            [fd, td, f, t, MAX_ROWS + 1],
          )
        )[0],
      );
      const done = rows.filter((x) => x.status === 'done');
      const onTime = done.filter((x) => String(isoTime(x.completed_at)).slice(0, 10) <= (date10(x.due_date) as string)).length;
      const overdue = rows.filter((x) => (x.status === 'planned' || x.status === 'in_progress') && (date10(x.due_date) as string) < td).length;
      report = {
        type,
        title: 'IGPMS maintenance report',
        ...base,
        summary: [
          ['Tasks', rows.length],
          ['Done', done.length],
          ['Done on time %', pct(onTime, done.length)],
          ['Open and overdue at the end of the period', overdue],
          ['Cancelled', rows.filter((x) => x.status === 'cancelled').length],
        ],
        sections: [
          {
            title: 'Tasks',
            columns: ['Task', 'Device', 'Type', 'Title', 'Due', 'Status', 'Assigned to', 'Completed', 'Completed by', 'On time'],
            rows: rows.map((x) => [
              Number(x.id),
              x.device_tag as string | null,
              x.task_type as string,
              x.title as string,
              date10(x.due_date),
              x.status as string,
              x.assigned_name as string | null,
              isoTime(x.completed_at),
              x.completed_name as string | null,
              x.status === 'done' ? String(isoTime(x.completed_at)).slice(0, 10) <= (date10(x.due_date) as string) : null,
            ]),
          },
        ],
        notes: ['A task is in the report when it was due or completed in the period. On time compares the completion date with the due date (UTC).'],
      };
    } else {
      const rows = capped(
        (
          await pool.query<RowDataPacket[]>(
            `SELECT er.*, w.employee_no, w.full_name, el.limit_type, el.value AS limit_value, el.source AS limit_source
               FROM exposure_results er
               JOIN workers w ON w.id = er.worker_id
               JOIN exposure_limits el ON el.id = er.limit_id
              WHERE er.period_start >= ? AND er.period_start < ?${facilitySql('w.facility_id')}
              ORDER BY er.period_start, w.employee_no, er.gas_code
              LIMIT ?`,
            [f, t, MAX_ROWS + 1],
          )
        )[0],
      );
      const exceeded = rows.filter((x) => x.exceeded === 1);
      report = {
        type,
        title: 'IGPMS personnel exposure report',
        ...base,
        summary: [
          ['Results', rows.length],
          ['Workers', new Set(rows.map((x) => x.worker_id as number)).size],
          ['Results over a limit', exceeded.length],
          ['Workers over a limit', new Set(exceeded.map((x) => x.worker_id as number)).size],
        ],
        sections: [
          {
            title: 'Exposure results',
            columns: ['Employee', 'Name', 'Gas', 'Period start', 'Period end', 'TWA8', 'STEL15 max', 'Unit', 'Limit', 'Limit value', 'Limit source', 'Data source', 'Exceeded'],
            rows: rows.map((x) => [
              x.employee_no as string,
              x.full_name as string,
              x.gas_code as string,
              isoTime(x.period_start),
              isoTime(x.period_end),
              round(opt(x.twa8), 3),
              round(opt(x.stel15_max), 3),
              x.unit as string,
              x.limit_type as string,
              n(x.limit_value),
              x.limit_source as string,
              x.data_source as string,
              x.exceeded === 1,
            ]),
          },
        ],
        notes: ['Zone estimates come from fixed detectors and badge presence, not from personal samplers. They do not replace personal monitoring.'],
      };
      await kit.audit(req, res, {
        userId: a.session.userId,
        action: 'exposure.report_viewed',
        entity: 'exposure_results',
        entityId: null,
        after: { from: base.from, to: base.to, facilityId, rows: rows.length, format },
      });
    }

    if (format === 'csv') {
      const name = `igpms-${type}-report-${base.from.slice(0, 10)}-${base.to.slice(0, 10)}.csv`;
      res.set('Content-Disposition', `attachment; filename="${name}"`);
      // The byte order mark makes Excel read the file as UTF-8.
      res.type('text/csv; charset=utf-8').send(CSV_BOM + reportToCsv(report));
      return;
    }
    res.json(report);
  });

  return r;
}
