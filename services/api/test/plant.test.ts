import { describe, expect, it } from '@jest/globals';
import { safetyStale, ventilationStatus, type Reading } from '../src/plant.js';

const NOW = 1_000_000;
const r = (value: number | null, over: Partial<Reading> = {}): Reading => ({ value, quality: 0, ts: NOW - 1000, staleMs: 5000, ...over });

describe('ventilationStatus', () => {
  it('lets a fault input win over a run signal', () => {
    expect(ventilationStatus({ run: r(1), fault: r(1), designAirflow: null }, NOW)).toBe('fault');
  });
  it('reports stopped, running and low airflow', () => {
    expect(ventilationStatus({ run: r(0), designAirflow: null }, NOW)).toBe('stopped');
    expect(ventilationStatus({ run: r(1), designAirflow: null }, NOW)).toBe('running');
    expect(ventilationStatus({ run: r(1), airflow: r(700), designAirflow: 1000 }, NOW)).toBe('low_airflow');
    expect(ventilationStatus({ airflow: r(900), designAirflow: 1000 }, NOW)).toBe('running');
  });
  it('never assumes running from old or bad data', () => {
    expect(ventilationStatus({ run: r(1, { ts: NOW - 6000 }), designAirflow: null }, NOW)).toBe('unknown');
    expect(ventilationStatus({ run: r(1, { quality: 2 }), designAirflow: null }, NOW)).toBe('unknown');
    expect(ventilationStatus({ run: r(null), designAirflow: null }, NOW)).toBe('unknown');
    expect(ventilationStatus({ designAirflow: 1000 }, NOW)).toBe('unknown');
    // A stale fault input does not hide a good run signal.
    expect(ventilationStatus({ run: r(1), fault: r(1, { ts: NOW - 60_000 }), designAirflow: null }, NOW)).toBe('running');
  });
});

describe('safetyStale', () => {
  it('allows three missed polls and at least 10 s', () => {
    expect(safetyStale(null, 500, NOW)).toBe(true);
    expect(safetyStale(NOW - 9000, 500, NOW)).toBe(false);
    expect(safetyStale(NOW - 11_000, 500, NOW)).toBe(true);
    expect(safetyStale(NOW - 25_000, 10_000, NOW)).toBe(false);
    expect(safetyStale(NOW - 31_000, 10_000, NOW)).toBe(true);
  });
});
