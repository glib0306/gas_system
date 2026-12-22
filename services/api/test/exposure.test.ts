import { describe, expect, it } from '@jest/globals';
import { estimateExposure, type ZoneMinutes } from '../src/exposure.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-01T06:00:00Z');
/** Zone 1 at a steady value for n minutes from T0. */
const steady = (value: number, n: number, zone = 1, max = value): ZoneMinutes => new Map([[zone, new Map(Array.from({ length: n }, (_x, i) => [T0 + i * MIN, { avg: value, max }]))]]);

describe('estimateExposure', () => {
  it('spreads a full 8-hour shift at a steady level into an equal TWA', () => {
    const e = estimateExposure([{ zoneId: 1, from: T0, to: T0 + 480 * MIN }], steady(5, 480), T0, T0 + 480 * MIN, { TWA8: 10 });
    expect(e).toMatchObject({ twa8: 5, stel15Max: 5, minutesInPeriod: 480, minutesInZones: 480, minutesWithoutData: 0, exceeded: false });
  });

  it('divides by 480 minutes whatever the time spent in the zone', () => {
    // Two hours at 20 ppm, then outside any monitored zone.
    const e = estimateExposure([{ zoneId: 1, from: T0, to: T0 + 120 * MIN }], steady(20, 480), T0, T0 + 480 * MIN, { TWA8: 10, STEL15: 15 });
    expect(e.twa8).toBe(5);
    expect(e.stel15Max).toBe(20);
    expect(e.exceededLimits).toEqual(['STEL15']);
    expect(e.minutesInZones).toBe(120);
  });

  it('finds the highest 15-minute mean and checks the ceiling against the 1-minute maximum', () => {
    const r = steady(1, 60, 1, 2);
    const z = r.get(1) as Map<number, { avg: number; max: number }>;
    for (let i = 20; i < 30; i++) z.set(T0 + i * MIN, { avg: 31, max: 60 });
    const e = estimateExposure([{ zoneId: 1, from: T0, to: null }], r, T0, T0 + 60 * MIN, { STEL15: 25, CEILING: 50 });
    // 10 minutes at 31 and 5 at 1 in the best window: (310 + 5) / 15 = 21.
    expect(e.stel15Max).toBe(21);
    expect(e.peak).toBe(60);
    expect(e.exceededLimits).toEqual(['CEILING']);
  });

  it('counts minutes in a zone without usable readings, and takes the higher zone when presence overlaps', () => {
    const r: ZoneMinutes = new Map([
      [1, new Map([[T0, { avg: 3, max: 3 }]])],
      [2, new Map([[T0, { avg: 7, max: 8 }]])],
    ]);
    const e = estimateExposure(
      [
        { zoneId: 1, from: T0, to: T0 + 10 * MIN },
        { zoneId: 2, from: T0, to: T0 + MIN },
      ],
      r,
      T0,
      T0 + 10 * MIN,
      {},
    );
    expect(e.minutesInZones).toBe(10);
    expect(e.minutesWithoutData).toBe(9);
    expect(e.twa8).toBe(Math.round((7 / 480) * 10_000) / 10_000);
    // Under 15 minutes of period: the mean over 15 minutes.
    expect(e.stel15Max).toBe(Math.round((7 / 15) * 10_000) / 10_000);
  });
});
