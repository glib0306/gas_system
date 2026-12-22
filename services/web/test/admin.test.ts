import { describe, expect, it } from '@jest/globals';
import { ruleDiff, ruleSummary, type RuleSpec } from '../lib/rules';

const rule = (over: Partial<RuleSpec> = {}): RuleSpec => ({
  channelId: 1,
  type: 'HIGH',
  priority: 'HIGH',
  setpoint: 20,
  deadband: 2,
  ratePerMin: null,
  rateWindowS: null,
  qualityMask: null,
  discreteValue: null,
  onDelayMs: 0,
  offDelayMs: 0,
  latching: false,
  message: 'CH4 high',
  operatorAction: 'Check',
  cause: null,
  consequence: null,
  responseTimeS: null,
  enabled: true,
  ...over,
});

describe('ruleSummary', () => {
  it('says when each type raises and clears', () => {
    expect(ruleSummary(rule(), '%LEL')).toBe('at or above 20 %LEL, clears below 18 %LEL');
    expect(ruleSummary(rule({ type: 'LOW_LOW', setpoint: 19.5, deadband: 0.5 }), '%vol')).toBe('at or below 19.5 %vol, clears above 20 %vol');
    expect(ruleSummary(rule({ type: 'RATE', ratePerMin: 5, rateWindowS: 60 }))).toBe('rises 5 per minute over 60 s');
    expect(ruleSummary(rule({ type: 'QUALITY', qualityMask: 48 }))).toBe('quality mask 48');
    expect(ruleSummary(rule({ type: 'DISCRETE', discreteValue: 1 }))).toBe('value equals 1');
  });
});

describe('ruleDiff', () => {
  it('lists only changed fields for an update', () => {
    expect(ruleDiff(rule(), rule({ setpoint: 25, latching: true }))).toEqual([
      { field: 'setpoint', before: 20, after: 25 },
      { field: 'latching', before: false, after: true },
    ]);
  });

  it('lists every field for a new rule', () => {
    expect(ruleDiff(undefined, rule())).toHaveLength(18);
  });
});
