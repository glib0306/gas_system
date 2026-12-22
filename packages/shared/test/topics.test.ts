import { describe, expect, it } from '@jest/globals';
import { fromSqlDateTime, toSqlDateTime } from '../src/sqlTime.js';
import { parseSourceStatus, parseSourceTopic, topics } from '../src/topics.js';

describe('topics', () => {
  it('builds the SDD 3.1 topic names', () => {
    const t = topics('S01');
    expect(t.gwData('GW-1')).toBe('igpms/v1/S01/gw/GW-1/data');
    expect(t.scData('SC-1')).toBe('igpms/v1/S01/sc/SC-1/data');
    expect(t.proc).toBe('igpms/v1/S01/proc');
  });

  it('parses source topics and rejects others', () => {
    expect(parseSourceTopic('S01', 'igpms/v1/S01/gw/GW-1/backfill')).toEqual({ sourceType: 'gw', source: 'GW-1', kind: 'backfill' });
    expect(parseSourceTopic('S01', 'igpms/v1/S01/sc/SC-1/status')).toEqual({ sourceType: 'sc', source: 'SC-1', kind: 'status' });
    expect(parseSourceTopic('S01', 'igpms/v1/S02/gw/GW-1/data')).toBeUndefined();
    expect(parseSourceTopic('S01', 'igpms/v1/S01/sc/SC-1/backfill')).toBeUndefined();
    expect(parseSourceTopic('S01', 'igpms/v1/S01/xx/GW-1/data')).toBeUndefined();
    expect(parseSourceTopic('S01', 'igpms/v1/S01/gw//data')).toBeUndefined();
    expect(parseSourceTopic('S01', 'igpms/v1/S01/proc')).toBeUndefined();
  });

  it('parses status messages', () => {
    expect(parseSourceStatus({ state: 'online', clockOffsetMs: 3, bufferFillPct: 1, x: 1 })).toEqual({ state: 'online', clockOffsetMs: 3, bufferFillPct: 1 });
    expect(parseSourceStatus({ state: 'offline', clockOffsetMs: 'x' })).toEqual({ state: 'offline' });
    expect(parseSourceStatus({ state: 'up' })).toBeUndefined();
    expect(parseSourceStatus(null)).toBeUndefined();
  });
});

describe('SQL time', () => {
  it('converts to and from UTC DATETIME(3) and DATE', () => {
    const t = Date.UTC(2026, 11, 19, 8, 15, 2, 120);
    expect(toSqlDateTime(t)).toBe('2026-12-19 08:15:02.120');
    expect(fromSqlDateTime('2026-12-19 08:15:02.120')).toBe(t);
    expect(fromSqlDateTime('2027-06-30')).toBe(Date.UTC(2027, 5, 30));
  });
});
