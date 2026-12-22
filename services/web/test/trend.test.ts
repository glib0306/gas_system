import { describe, expect, it } from '@jest/globals';
import { badSpans, nearestIndex, niceTicks, segments, timeTicks, toSamples, yDomain, type TrendSample } from '../lib/trend.js';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const s = (i: number, v: number | null, quality: TrendSample['quality'] = 'GOOD'): TrendSample => ({ t: T0 + i * 1000, v, lo: v, hi: v, quality });

describe('toSamples', () => {
  it('keeps raw values only for GOOD and UNCERTAIN rows', () => {
    const out = toSamples({
      tier: 'raw',
      points: [
        { ts: '2026-12-01T00:00:00Z', value: 5, quality: 'GOOD' },
        { ts: '2026-12-01T00:00:01Z', value: 6, quality: 'UNCERTAIN' },
        { ts: '2026-12-01T00:00:02Z', value: 99, quality: 'BAD' },
        { ts: '2026-12-01T00:00:03Z', value: 7, quality: 'INHIBITED' },
      ],
    });
    expect(out.map((p) => p.v)).toEqual([5, 6, null, null]);
    expect(out[0]).toEqual({ t: T0, v: 5, lo: 5, hi: 5, quality: 'GOOD' });
  });

  it('maps buckets to average with minimum and maximum', () => {
    const [p] = toSamples({ tier: '1m', points: [{ ts: '2026-12-01T00:00:00Z', min: 1, max: 9, avg: 4, samples: 60, good: 58, worstQuality: 'UNCERTAIN' }] });
    expect(p).toEqual({ t: T0, v: 4, lo: 1, hi: 9, quality: 'UNCERTAIN', samples: 60, good: 58 });
  });
});

describe('segments', () => {
  it('breaks the line at missing values and long gaps', () => {
    const runs = segments([s(0, 1), s(1, 2), s(2, null), s(3, 3), s(4, 4), s(20, 5)], 5000);
    expect(runs.map((r) => r.map((p) => p.v))).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('returns nothing when no sample has a value', () => {
    expect(segments([s(0, null), s(1, null)], 5000)).toEqual([]);
  });
});

describe('badSpans', () => {
  it('merges neighbouring non-GOOD samples and keeps the worst quality', () => {
    const spans = badSpans([s(0, 1), s(1, 1, 'UNCERTAIN'), s(2, null, 'COMM_LOST'), s(3, 1), s(10, null, 'BAD')], 5000);
    expect(spans).toEqual([
      { start: T0 + 1000, end: T0 + 3000, quality: 'COMM_LOST' },
      { start: T0 + 10_000, end: T0 + 15_000, quality: 'BAD' },
    ]);
  });

  it('caps a span at one step when the next sample is far away', () => {
    expect(badSpans([s(0, null, 'STALE'), s(60, 1)], 5000)).toEqual([{ start: T0, end: T0 + 5000, quality: 'STALE' }]);
  });
});

describe('niceTicks and yDomain', () => {
  it('picks round steps', () => {
    expect(niceTicks(0, 100)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(0, 12)).toEqual([0, 2.5, 5, 7.5, 10, 12.5].filter((v) => v <= 12));
    expect(niceTicks(5, 5)).toEqual([5]);
  });

  it('starts at the range minimum and reaches the first setpoint above the data', () => {
    expect(yDomain([s(0, 3), s(1, 7)], [20, 40], 0, 100)).toEqual([0, 25]);
    expect(yDomain([s(0, 3), s(1, 26)], [20, 40], 0, 100)).toEqual([0, 50]);
    expect(yDomain([s(0, 3)], [], 0, 100)).toEqual([0, 4]);
  });

  it('never goes past the range maximum, and has a height with no data', () => {
    expect(yDomain([s(0, 100)], [], 0, 100)).toEqual([0, 100]);
    expect(yDomain([], [], 0, 50)).toEqual([0, 6]);
  });
});

describe('nearestIndex', () => {
  const list = [s(0, 1), s(10, 1), s(20, 1)];
  it('finds the closest sample', () => {
    expect(nearestIndex(list, T0 - 5000)).toBe(0);
    expect(nearestIndex(list, T0 + 4000)).toBe(0);
    expect(nearestIndex(list, T0 + 6000)).toBe(1);
    expect(nearestIndex(list, T0 + 99_000)).toBe(2);
    expect(nearestIndex([], T0)).toBe(-1);
  });
});

describe('timeTicks', () => {
  it('uses round steps for the span', () => {
    const ticks = timeTicks(T0 + 1, T0 + 3_600_000, 6);
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.length).toBeLessThanOrEqual(7);
    const step = (ticks[1] as number) - (ticks[0] as number);
    expect(step).toBe(900_000);
    expect(ticks.every((t) => t >= T0 + 1 && t <= T0 + 3_600_000)).toBe(true);
  });
});
