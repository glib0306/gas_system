import { Quality } from '@igpms/shared';
import { describe, expect, it } from '@jest/globals';
import { RateWindow, discreteCondition, qualityCondition, thresholdCondition } from '../src/conditions.js';
import type { AlarmRule } from '../src/types.js';

const rule = (over: Partial<AlarmRule>): AlarmRule => ({
  id: 1,
  version: 1,
  channelId: 1,
  type: 'HIGH',
  priority: 'HIGH',
  latching: false,
  onDelayMs: 0,
  offDelayMs: 0,
  ...over,
});
const good = (value: number, ts = 0) => ({ ts, value, quality: Quality.GOOD });

describe('thresholdCondition', () => {
  const high = rule({ type: 'HIGH', setpoint: 25, deadband: 2 });
  const low = rule({ type: 'LOW_LOW', setpoint: 19.5, deadband: 0.5 });

  it('raises HIGH at the setpoint and clears below setpoint minus deadband', () => {
    expect(thresholdCondition(high, good(24.9), false)).toBe(false);
    expect(thresholdCondition(high, good(25), false)).toBe(true);
    expect(thresholdCondition(high, good(23.1), true)).toBe(true);
    expect(thresholdCondition(high, good(23), true)).toBe(false);
  });

  it('raises LOW at the setpoint and clears above setpoint plus deadband', () => {
    expect(thresholdCondition(low, good(19.6), false)).toBe(false);
    expect(thresholdCondition(low, good(19.5), false)).toBe(true);
    expect(thresholdCondition(low, good(19.9), true)).toBe(true);
    expect(thresholdCondition(low, good(20), true)).toBe(false);
  });

  it('cannot evaluate a sample that is not GOOD', () => {
    expect(thresholdCondition(high, { ts: 0, value: 50, quality: Quality.UNCERTAIN }, false)).toBeNull();
    expect(thresholdCondition(high, { ts: 0, value: null, quality: Quality.GOOD }, false)).toBeNull();
  });

  it('refuses a rule without its parameters', () => {
    expect(() => thresholdCondition(rule({ type: 'HIGH', deadband: 1 }), good(1), false)).toThrow('has no setpoint');
  });
});

describe('qualityCondition', () => {
  it('raises for the quality codes in the mask', () => {
    const r = rule({ type: 'QUALITY', qualityMask: (1 << Quality.STALE) | (1 << Quality.COMM_LOST) });
    expect(qualityCondition(r, { ts: 0, value: null, quality: Quality.STALE })).toBe(true);
    expect(qualityCondition(r, { ts: 0, value: null, quality: Quality.BAD })).toBe(false);
  });
});

describe('discreteCondition', () => {
  const r = rule({ type: 'DISCRETE', discreteValue: 1 });
  it('compares GOOD values with the configured value', () => {
    expect(discreteCondition(r, good(1))).toBe(true);
    expect(discreteCondition(r, good(0))).toBe(false);
    expect(discreteCondition(r, { ts: 0, value: 1, quality: Quality.BAD })).toBeNull();
    expect(discreteCondition(r, { ts: 0, value: null, quality: Quality.GOOD })).toBeNull();
  });
});

describe('RateWindow', () => {
  const r = rule({ type: 'RATE', ratePerMin: 5, rateWindowS: 60 });

  it('needs data covering half the window', () => {
    const w = new RateWindow(r);
    expect(w.evaluate(good(0, 0))).toBeNull();
    expect(w.evaluate(good(10, 29_000))).toBeNull();
  });

  it('raises when the rise per minute reaches the limit', () => {
    const w = new RateWindow(r);
    w.evaluate(good(0, 0));
    expect(w.evaluate(good(2, 30_000))).toBe(false);
    expect(w.evaluate(good(5, 60_000))).toBe(true);
  });

  it('forgets samples older than the window', () => {
    const w = new RateWindow(r);
    w.evaluate(good(0, 0));
    w.evaluate(good(100, 60_000));
    // The 0 at t=0 is now out of the window, so the rate is measured from 100.
    expect(w.evaluate(good(101, 120_000))).toBe(false);
  });

  it('skips samples that are not GOOD', () => {
    const w = new RateWindow(r);
    expect(w.evaluate({ ts: 0, value: null, quality: Quality.STALE })).toBeNull();
  });
});
