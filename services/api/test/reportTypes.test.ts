import { describe, expect, it } from '@jest/globals';
import { monitoringRow, reportToCsv, type ChannelAggregate } from '../src/reportTypes.js';

const agg = (over: Partial<ChannelAggregate> = {}): ChannelAggregate => ({
  channelId: 1,
  tag: 'S01-A01-GD-001.PV',
  zone: 'A01',
  gas: 'H2S',
  unit: 'ppm',
  intervals: 60,
  goodIntervals: 60,
  samples: 3600,
  goodSamples: 3600,
  min: 0.1234,
  max: 9.87654,
  weightedSum: 3600 * 2,
  alarms: 2,
  ...over,
});

describe('monitoring report rows', () => {
  it('works out availability from intervals with good data', () => {
    // 60 good minutes in a 2-hour period is 50 %.
    expect(monitoringRow(agg(), 2 * 3_600_000, 60_000)).toEqual(['S01-A01-GD-001.PV', 'A01', 'H2S', 'ppm', 0.123, 2, 9.877, 50, 100, 2]);
  });

  it('shows no average and 0 % for a channel with no data', () => {
    const row = monitoringRow(agg({ intervals: 0, goodIntervals: 0, samples: 0, goodSamples: 0, min: null, max: null, weightedSum: 0 }), 3_600_000, 60_000);
    expect(row.slice(4, 9)).toEqual([null, null, null, 0, null]);
  });

  it('never goes over 100 %', () => {
    expect(monitoringRow(agg({ goodIntervals: 90 }), 3_600_000, 60_000)[7]).toBe(100);
  });
});

describe('report CSV', () => {
  it('writes the summary, each table and the notes, and defuses formula cells', () => {
    const csv = reportToCsv({
      type: 'incidents',
      title: 'Test report',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      generatedAt: '2026-12-02T00:00:00.000Z',
      summary: [['Incidents', 1]],
      sections: [{ title: 'Incidents', columns: ['Code', 'Title'], rows: [['INC-1', '=cmd()'], ['INC-2', 'a, "b"']] }],
      notes: ['one note'],
    });
    expect(csv.split('\r\n')).toEqual([
      'Test report',
      'From,2026-12-01T00:00:00.000Z',
      'To,2026-12-02T00:00:00.000Z',
      'Generated,2026-12-02T00:00:00.000Z',
      'Incidents,1',
      '',
      'Incidents',
      'Code,Title',
      "INC-1,'=cmd()",
      'INC-2,"a, ""b"""',
      '',
      'Notes',
      'one note',
      '',
    ]);
  });
});
