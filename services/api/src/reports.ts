import express from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import type { RouteKit } from './routeKit.js';

/*
 * Alarm system performance report (SRS Module 06 "Alarm reporting"), with the
 * ISA-18.2 / EEMUA 191 measures: alarm rate per operator per 10 minutes,
 * flood periods (more than 10 alarms in 10 minutes), time to acknowledge,
 * the most frequent alarms, chattering alarms and stale alarms.
 */

export interface ReportAlarm {
  id: number;
  ruleId: number;
  tag: string | null;
  message: string;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  raisedAt: number;
  ackedAt: number | null;
  closedAt: number | null;
  shelved: boolean;
}

export interface AlarmReport {
  from: string;
  to: string;
  total: number;
  byPriority: Record<string, { count: number; share: number; ackMedianS: number | null; ackP90S: number | null; unacked: number }>;
  perHour: number;
  per10Min: { average: number; peak: number; peakAt: string | null; floodPeriods: number; floodShare: number };
  topRules: { ruleId: number; tag: string | null; message: string; count: number; share: number }[];
  chattering: { ruleId: number; tag: string | null; message: string; bursts: number }[];
  stale: { id: number; tag: string | null; message: string; priority: string; raisedAt: string; openHours: number }[];
  shelved: number;
}

const PRIORITY_ORDER = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
const TEN_MIN = 600_000;
/** ISA-18.2 calls more than 10 alarms in 10 minutes a flood. */
export const FLOOD_PER_10_MIN = 10;
/** Three raises of one rule within a minute count as one chattering burst. */
const CHATTER_COUNT = 3;
const CHATTER_WINDOW_MS = 60_000;
/** Open for longer than a day at the end of the period. */
const STALE_MS = 86_400_000;

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number;
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export function computeAlarmReport(alarms: ReportAlarm[], from: number, to: number): AlarmReport {
  const inRange = alarms.filter((a) => a.raisedAt >= from && a.raisedAt < to);
  const total = inRange.length;
  const hours = (to - from) / 3_600_000;

  const byPriority: AlarmReport['byPriority'] = {};
  for (const p of PRIORITY_ORDER) {
    const list = inRange.filter((a) => a.priority === p);
    const acks = list.filter((a) => a.ackedAt !== null).map((a) => ((a.ackedAt as number) - a.raisedAt) / 1000).sort((x, y) => x - y);
    byPriority[p] = {
      count: list.length,
      share: total === 0 ? 0 : round(list.length / total, 4),
      ackMedianS: acks.length === 0 ? null : round(quantile(acks, 0.5) as number, 1),
      ackP90S: acks.length === 0 ? null : round(quantile(acks, 0.9) as number, 1),
      unacked: list.filter((a) => a.ackedAt === null).length,
    };
  }

  // 10-minute buckets aligned to the period start.
  const buckets = Math.max(1, Math.ceil((to - from) / TEN_MIN));
  const counts = new Array<number>(buckets).fill(0);
  for (const a of inRange) counts[Math.floor((a.raisedAt - from) / TEN_MIN)]! += 1;
  let peak = 0;
  let peakIndex = -1;
  counts.forEach((c, i) => {
    if (c > peak) {
      peak = c;
      peakIndex = i;
    }
  });
  const floods = counts.filter((c) => c > FLOOD_PER_10_MIN).length;

  const byRule = new Map<number, ReportAlarm[]>();
  for (const a of inRange) byRule.set(a.ruleId, [...(byRule.get(a.ruleId) ?? []), a]);
  const topRules = [...byRule.entries()]
    .map(([ruleId, list]) => ({ ruleId, tag: list[0]!.tag, message: list[0]!.message, count: list.length, share: round(list.length / total, 4) }))
    .sort((x, y) => y.count - x.count || x.ruleId - y.ruleId)
    .slice(0, 10);

  const chattering: AlarmReport['chattering'] = [];
  for (const [ruleId, list] of byRule) {
    const times = list.map((a) => a.raisedAt).sort((x, y) => x - y);
    let bursts = 0;
    let i = 0;
    while (i + CHATTER_COUNT - 1 < times.length) {
      if ((times[i + CHATTER_COUNT - 1] as number) - (times[i] as number) <= CHATTER_WINDOW_MS) {
        bursts++;
        i += CHATTER_COUNT;
      } else {
        i++;
      }
    }
    if (bursts > 0) chattering.push({ ruleId, tag: list[0]!.tag, message: list[0]!.message, bursts });
  }
  chattering.sort((x, y) => y.bursts - x.bursts || x.ruleId - y.ruleId);

  const stale = alarms
    .filter((a) => a.raisedAt < to - STALE_MS && (a.closedAt === null || a.closedAt > to))
    .sort((x, y) => x.raisedAt - y.raisedAt)
    .map((a) => ({ id: a.id, tag: a.tag, message: a.message, priority: a.priority, raisedAt: new Date(a.raisedAt).toISOString(), openHours: round((to - a.raisedAt) / 3_600_000, 1) }));

  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    total,
    byPriority,
    perHour: hours === 0 ? 0 : round(total / hours),
    per10Min: {
      average: round(total / buckets),
      peak,
      peakAt: peakIndex < 0 ? null : new Date(from + peakIndex * TEN_MIN).toISOString(),
      floodPeriods: floods,
      floodShare: round(floods / buckets, 4),
    },
    topRules,
    chattering,
    stale,
    shelved: inRange.filter((a) => a.shelved).length,
  };
}

/** CSV quoting (RFC 4180). Cells that start like a formula are prefixed so spreadsheets do not run them. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportCsv(r: AlarmReport): string {
  const rows: unknown[][] = [
    ['IGPMS alarm system performance report'],
    ['From', r.from],
    ['To', r.to],
    ['Total alarms', r.total],
    ['Alarms per hour', r.perHour],
    ['Average per 10 minutes', r.per10Min.average],
    ['Peak in 10 minutes', r.per10Min.peak, r.per10Min.peakAt],
    [`Flood periods (more than ${FLOOD_PER_10_MIN} in 10 minutes)`, r.per10Min.floodPeriods, `${round(r.per10Min.floodShare * 100, 2)}%`],
    ['Shelved', r.shelved],
    [],
    ['Priority', 'Count', 'Share', 'Median time to acknowledge (s)', '90th percentile (s)', 'Not acknowledged'],
    ...PRIORITY_ORDER.map((p) => {
      const b = r.byPriority[p]!;
      return [p, b.count, `${round(b.share * 100, 2)}%`, b.ackMedianS, b.ackP90S, b.unacked];
    }),
    [],
    ['Most frequent alarms'],
    ['Rule', 'Channel', 'Message', 'Count', 'Share'],
    ...r.topRules.map((t) => [t.ruleId, t.tag, t.message, t.count, `${round(t.share * 100, 2)}%`]),
    [],
    ['Chattering alarms (3 or more within 1 minute)'],
    ['Rule', 'Channel', 'Message', 'Bursts'],
    ...r.chattering.map((c) => [c.ruleId, c.tag, c.message, c.bursts]),
    [],
    ['Stale alarms (open longer than 24 hours at the end of the period)'],
    ['Alarm', 'Channel', 'Message', 'Priority', 'Raised', 'Open hours'],
    ...r.stale.map((s) => [s.id, s.tag, s.message, s.priority, s.raisedAt, s.openHours]),
  ];
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const MAX_SPAN_MS = 92 * 86_400_000;
const MAX_ROWS = 200_000;

export function reportsRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, now, authenticate, requirePerm } = kit;
  const r = express.Router();

  r.get('/reports/alarms', authenticate(), requirePerm('report.view'), async (req, res) => {
    const to = req.query.to === undefined ? now() : parseTime(req.query.to, 'to');
    const from = req.query.from === undefined ? to - 7 * 86_400_000 : parseTime(req.query.from, 'from');
    if (from >= to) throw badRequest('from must be before to');
    if (to - from > MAX_SPAN_MS) throw badRequest('the report covers at most 92 days');
    const format = (req.query.format as string | undefined) ?? 'json';
    if (format !== 'json' && format !== 'csv') throw badRequest('format must be json or csv');

    // Alarms raised in the period, plus older ones still open at its end (for the stale list).
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT a.id, a.rule_id, a.priority, a.raised_at, a.acked_at, a.closed_at, c.tag, ru.message,
              EXISTS (SELECT 1 FROM alarm_shelves s WHERE s.alarm_id = a.id) AS shelved
         FROM alarms a
         JOIN alarm_rules ru ON ru.id = a.rule_id
         LEFT JOIN channels c ON c.id = a.channel_id
        WHERE (a.raised_at >= ? AND a.raised_at < ?)
           OR (a.raised_at < ? AND (a.closed_at IS NULL OR a.closed_at > ?))
        LIMIT ?`,
      [toSqlDateTime(from), toSqlDateTime(to), toSqlDateTime(to - STALE_MS), toSqlDateTime(to), MAX_ROWS + 1],
    );
    if (rows.length > MAX_ROWS) throw new ApiError(422, 'TOO_MANY_ROWS', 'too many alarms for one report; choose a shorter period');
    const alarms: ReportAlarm[] = rows.map((x) => ({
      id: Number(x.id),
      ruleId: x.rule_id as number,
      tag: x.tag as string | null,
      message: x.message as string,
      priority: x.priority as ReportAlarm['priority'],
      raisedAt: fromSqlDateTime(x.raised_at as string),
      ackedAt: x.acked_at === null ? null : fromSqlDateTime(x.acked_at as string),
      closedAt: x.closed_at === null ? null : fromSqlDateTime(x.closed_at as string),
      shelved: Number(x.shelved) === 1,
    }));
    const report = computeAlarmReport(alarms, from, to);
    if (format === 'csv') {
      const name = `igpms-alarm-report-${report.from.slice(0, 10)}-${report.to.slice(0, 10)}.csv`;
      res.set('Content-Disposition', `attachment; filename="${name}"`);
      res.type('text/csv; charset=utf-8').send(`﻿${reportCsv(report)}`);
      return;
    }
    res.json(report);
  });

  return r;
}
