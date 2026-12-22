import { describe, expect, it } from '@jest/globals';
import { computeAlarmReport, csvCell, reportCsv, type ReportAlarm } from '../src/reports.js';
import { forecastCrossing, per100ChannelWeeks } from '../src/ai.js';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const MIN = 60_000;
let nextId = 1;
const a = (over: Partial<ReportAlarm>): ReportAlarm => ({
  id: nextId++,
  ruleId: 1,
  tag: 'T1.PV',
  message: 'CH4 high',
  priority: 'HIGH',
  raisedAt: T0,
  ackedAt: null,
  closedAt: null,
  shelved: false,
  ...over,
});

describe('computeAlarmReport', () => {
  it('counts by priority with acknowledge times', () => {
    const list = [
      a({ priority: 'CRITICAL', raisedAt: T0, ackedAt: T0 + 30_000 }),
      a({ priority: 'CRITICAL', raisedAt: T0 + MIN, ackedAt: T0 + MIN + 90_000 }),
      a({ priority: 'LOW', raisedAt: T0 + 2 * MIN }),
    ];
    const r = computeAlarmReport(list, T0, T0 + 3_600_000);
    expect(r.total).toBe(3);
    expect(r.byPriority.CRITICAL).toEqual({ count: 2, share: 0.6667, ackMedianS: 30, ackP90S: 90, unacked: 0 });
    expect(r.byPriority.LOW).toMatchObject({ count: 1, ackMedianS: null, unacked: 1 });
    expect(r.byPriority.HIGH?.count).toBe(0);
    expect(r.perHour).toBe(3);
  });

  it('finds the busiest 10 minutes and flood periods', () => {
    const burst = Array.from({ length: 12 }, (_, i) => a({ ruleId: 100 + i, raisedAt: T0 + 20 * MIN + i * 1000 }));
    const r = computeAlarmReport([a({ raisedAt: T0 }), ...burst], T0, T0 + 3_600_000);
    expect(r.per10Min).toEqual({ average: 2.17, peak: 12, peakAt: new Date(T0 + 20 * MIN).toISOString(), floodPeriods: 1, floodShare: 0.1667 });
  });

  it('ranks the most frequent rules and finds chattering ones', () => {
    const chatter = [0, 10, 20, 30, 40, 50].map((s) => a({ ruleId: 5, message: 'Flow switch', raisedAt: T0 + s * 1000 }));
    const slow = [0, 2, 4].map((m) => a({ ruleId: 6, raisedAt: T0 + m * MIN }));
    const r = computeAlarmReport([...chatter, ...slow], T0, T0 + 3_600_000);
    expect(r.topRules.map((t) => [t.ruleId, t.count])).toEqual([
      [5, 6],
      [6, 3],
    ]);
    expect(r.chattering).toEqual([{ ruleId: 5, tag: 'T1.PV', message: 'Flow switch', bursts: 2 }]);
  });

  it('lists alarms open for more than a day at the end, oldest first, and ignores closed ones', () => {
    const end = T0 + 3 * 86_400_000;
    const r = computeAlarmReport(
      [a({ raisedAt: T0 + 86_400_000 }), a({ raisedAt: T0 }), a({ raisedAt: T0, closedAt: T0 + 3600_000 }), a({ raisedAt: end - 3_600_000 })],
      T0,
      end,
    );
    expect(r.stale.map((s) => s.openHours)).toEqual([72, 48]);
  });

  it('handles an empty period', () => {
    const r = computeAlarmReport([], T0, T0 + 3_600_000);
    expect(r.total).toBe(0);
    expect(r.per10Min).toMatchObject({ peak: 0, peakAt: null });
    expect(r.byPriority.CRITICAL?.share).toBe(0);
  });

  it('counts shelved alarms', () => {
    expect(computeAlarmReport([a({ shelved: true }), a({})], T0, T0 + MIN).shelved).toBe(1);
  });
});

describe('CSV', () => {
  it('quotes and neutralises formula-like cells', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-5')).toBe("'-5");
    expect(csvCell(null)).toBe('');
    expect(csvCell(3)).toBe('3');
  });

  it('writes every section with CRLF lines', () => {
    const csv = reportCsv(computeAlarmReport([a({ raisedAt: T0 + 1000, ackedAt: T0 + 5000 })], T0, T0 + 3_600_000));
    expect(csv).toContain('Total alarms,1\r\n');
    expect(csv).toContain('HIGH,1,100%,4,4,0\r\n');
    expect(csv).toContain('Most frequent alarms');
    expect(csv).toContain('Stale alarms');
    expect(csv.endsWith('\r\n')).toBe(true);
  });
});

describe('AI dashboard rules', () => {
  it('finds when a forecast reaches a HIGH or LOW setpoint', () => {
    const pts = [
      { minutes: 60, value: 35 },
      { minutes: 15, value: 14 },
      { minutes: 30, value: 21 },
    ];
    expect(forecastCrossing(pts, 20, null)).toEqual({ rule: 'HIGH', setpoint: 20, minutes: 30 });
    expect(forecastCrossing(pts, 50, null)).toBeNull();
    expect(forecastCrossing([{ minutes: 15, value: 19.5 }], null, 19.5)).toEqual({ rule: 'LOW', setpoint: 19.5, minutes: 15 });
    expect(forecastCrossing([], 20, 19.5)).toBeNull();
  });

  it('gives performance per 100 channels per week', () => {
    expect(per100ChannelWeeks(1, 100, 7)).toBe(1);
    expect(per100ChannelWeeks(3, 3, 3)).toBeCloseTo(233.33, 2);
    expect(per100ChannelWeeks(5, 0, 7)).toBeNull();
  });
});
