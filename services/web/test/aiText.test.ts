import { describe, expect, it } from '@jest/globals';
import { crossingText, explain, falseAlertStatus, minutesText, scopeText, shadowDaysLeft } from '../lib/aiText.js';

describe('AI dashboard wording', () => {
  it('explains an anomaly against the usual median and spread', () => {
    expect(explain({ rule: 'robust_zscore', value: 12.345, median: 2.1, z: 5.234, direction: 'up' }, '%LEL')).toBe(
      '12.35 %LEL, 5.2 times the usual spread above the median of 2.1 %LEL',
    );
    expect(explain({ value: 18.2, median: 20.9, z: -4, direction: 'down' }, '%vol')).toBe('18.2 %vol, 4 times the usual spread below the median of 20.9 %vol');
    expect(explain({ value: 3, median: 3, z: 0 }, null)).toBe('3, the same as the usual median');
  });

  it('prefers the reason a model gave, and explains a forecast by its trend', () => {
    expect(explain({ rule: 'robust_zscore', reason: 'no recent GOOD data', z: 9, value: 1, median: 0 }, '%LEL')).toBe('no recent GOOD data');
    expect(explain({ level: 12.5, trendPerMin: 0.25 }, '%LEL')).toBe('level 12.5 %LEL, rising 15 %LEL per hour');
    expect(explain({ level: 20.4, trendPerMin: -0.01 }, '%vol')).toBe('level 20.4 %vol, falling 0.6 %vol per hour');
    expect(explain({ level: 5, trendPerMin: 0.00001 }, 'ppm')).toBe('level 5 ppm, steady');
    expect(explain({}, 'ppm')).toBe('');
  });

  it('says when and which setpoint a forecast reaches', () => {
    expect(crossingText({ rule: 'HIGH', setpoint: 20, minutes: 30 }, '%LEL', 60)).toBe('Reaches HIGH 20 %LEL in about 30 min');
    expect(crossingText({ rule: 'LOW', setpoint: 19.5, minutes: 120 }, '%vol', 180)).toBe('Falls to LOW 19.5 %vol in about 2 h');
    expect(crossingText(null, '%LEL', 60)).toBe('No setpoint reached in the next 60 min');
    expect(crossingText(null, '%LEL', null)).toBe('No setpoint reached in the forecast');
    expect(minutesText(89)).toBe('89 min');
    expect(minutesText(135)).toBe('2.3 h');
  });

  it('judges the false alert rate only once someone has reviewed results', () => {
    expect(falseAlertStatus(0, 0)).toBe('unknown');
    expect(falseAlertStatus(1, 3)).toBe('ok');
    expect(falseAlertStatus(1.01, 3)).toBe('over');
  });

  it('counts the days a shadow run still needs before go-live', () => {
    const start = '2026-11-01T12:00:00.000Z';
    expect(shadowDaysLeft(start, Date.parse('2026-11-04T12:00:00.000Z'))).toBe(27);
    expect(shadowDaysLeft(start, Date.parse('2026-11-30T13:00:00.000Z'))).toBe(1);
    expect(shadowDaysLeft(start, Date.parse('2026-12-01T12:00:00.000Z'))).toBe(0);
    expect(shadowDaysLeft(start, Date.parse('2027-01-01T00:00:00.000Z'))).toBe(0);
  });

  it('names a deployment scope', () => {
    expect(scopeText(null)).toBe('whole site');
    expect(scopeText({ zones: [1] }, { 1: 'A01' })).toBe('zone A01');
    expect(scopeText({ zones: [1, 7] }, { 1: 'A01' })).toBe('zones A01, #7');
    expect(scopeText({ channels: [101, 102] })).toBe('2 channels');
    expect(scopeText({ zones: [2], channels: [5] }, { 2: 'B02' })).toBe('zone B02 and 1 channel');
    expect(scopeText({})).toBe('whole site');
  });
});
