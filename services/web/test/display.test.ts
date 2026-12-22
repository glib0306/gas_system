import { describe, expect, it } from '@jest/globals';
import { applyAlarmEvent, formatAge, formatNumber, formatReading, soundFor, sortAlarms, zoneStatus, type AlarmEvent, type AlarmRow, type ChannelReading } from '../lib/display.js';

const row = (over: Partial<AlarmRow>): AlarmRow => ({
  id: 1,
  ruleId: 1,
  channelId: 101,
  channelTag: 'T',
  zoneId: 1,
  zoneCode: 'A01',
  zoneName: 'Area',
  priority: 'HIGH',
  state: 'ACK_ACTIVE',
  message: 'm',
  operatorAction: '',
  advisory: false,
  latching: false,
  unit: 'ppm',
  setpoint: 10,
  raisedAt: '2026-12-19T08:00:00.000Z',
  raisedValue: 12,
  ackedAt: null,
  ackedBy: null,
  stateChangedAt: null,
  shelvedUntil: null,
  ...over,
});

describe('sortAlarms', () => {
  it('puts unacknowledged first, then priority, then newest', () => {
    const sorted = sortAlarms([
      row({ ruleId: 1, priority: 'LOW', state: 'UNACK_ACTIVE' }),
      row({ ruleId: 2, priority: 'CRITICAL', state: 'ACK_ACTIVE' }),
      row({ ruleId: 3, priority: 'HIGH', state: 'UNACK_RTN', raisedAt: '2026-12-19T08:00:00.000Z' }),
      row({ ruleId: 4, priority: 'HIGH', state: 'UNACK_ACTIVE', raisedAt: '2026-12-19T09:00:00.000Z' }),
      row({ ruleId: 5, priority: 'MEDIUM', state: 'LATCHED', raisedAt: null }),
    ]);
    expect(sorted.map((r) => r.ruleId)).toEqual([4, 3, 1, 2, 5]);
  });
});

describe('applyAlarmEvent', () => {
  const ev = (over: Partial<AlarmEvent>): AlarmEvent => ({
    ruleId: 7,
    alarmId: null,
    channelId: 101,
    zoneId: 1,
    priority: 'CRITICAL',
    from: 'NORMAL',
    to: 'UNACK_ACTIVE',
    cause: 'condition',
    ts: '2026-12-19T08:00:01.000Z',
    value: 25,
    message: 'H2S high',
    channelTag: 'S01-A01-GD-002.PV',
    zoneCode: 'A01',
    ...over,
  });

  it('shows a new alarm at once, before it has an ID', () => {
    const m = applyAlarmEvent(new Map(), ev({}));
    expect(m.get(7)).toMatchObject({ id: null, state: 'UNACK_ACTIVE', raisedAt: '2026-12-19T08:00:01.000Z', raisedValue: 25, message: 'H2S high', channelTag: 'S01-A01-GD-002.PV' });
  });

  it('records acknowledgement, keeps known IDs, and removes the alarm on return to normal', () => {
    let m = applyAlarmEvent(new Map(), ev({}));
    m = applyAlarmEvent(m, ev({ from: 'UNACK_ACTIVE', to: 'ACK_ACTIVE', cause: 'ack', alarmId: 42, userId: 3, ts: '2026-12-19T08:00:05.000Z' }));
    expect(m.get(7)).toMatchObject({ id: 42, state: 'ACK_ACTIVE', ackedAt: '2026-12-19T08:00:05.000Z', ackedBy: 3, raisedValue: 25 });
    m = applyAlarmEvent(m, ev({ from: 'ACK_ACTIVE', to: 'SHELVED', cause: 'shelve', alarmId: null }));
    expect(m.get(7)?.id).toBe(42);
    m = applyAlarmEvent(m, ev({ from: 'SHELVED', to: 'NORMAL', cause: 'unshelve' }));
    expect(m.has(7)).toBe(false);
  });

  it('fills defaults when an event carries no rule details', () => {
    const m = applyAlarmEvent(new Map(), { ruleId: 9, alarmId: 1, channelId: null, zoneId: null, priority: 'LOW', from: 'NORMAL', to: 'UNACK_ACTIVE', cause: 'condition', ts: 't', value: null });
    expect(m.get(9)).toMatchObject({ message: 'Alarm rule 9', channelTag: null, advisory: false });
  });

  it('clears the shelf time when the alarm leaves SHELVED', () => {
    const m = applyAlarmEvent(new Map([[7, row({ ruleId: 7, state: 'SHELVED', shelvedUntil: 'x' })]]), ev({ from: 'SHELVED', to: 'UNACK_ACTIVE', cause: 'unshelve' }));
    expect(m.get(7)?.shelvedUntil).toBeNull();
  });
});

describe('formatReading (SDD 4.4)', () => {
  const now = Date.parse('2026-12-19T08:10:00Z');
  const c = (over: Partial<ChannelReading>): ChannelReading => ({
    value: 4.5,
    quality: 'GOOD',
    flags: 0,
    ts: '2026-12-19T08:09:59Z',
    unit: 'ppm',
    rangeMin: 0,
    rangeMax: 50,
    lastGoodValue: 4.5,
    lastGoodTs: '2026-12-19T08:09:59Z',
    ...over,
  });

  it('shows a plain number only for GOOD', () => {
    expect(formatReading(c({}), now)).toEqual({ text: '4.50 ppm', good: true });
    expect(formatReading(c({ unit: 'state', value: 1 }), now)).toEqual({ text: '1.00', good: true });
  });

  it('shows a clamped over-range value as at least the maximum', () => {
    expect(formatReading(c({ value: 50, flags: 2 }), now).text).toBe('≥ 50.0 ppm');
    expect(formatReading(c({ value: 0, flags: 2 }), now).text).toBe('≤ 0.00 ppm');
    expect(formatReading(c({ value: 20, flags: 2 }), now).text).toBe('20.0 ppm');
  });

  it('shows a label, never a plain number, for any other state', () => {
    expect(formatReading(c({ quality: 'COMM_LOST', value: null, lastGoodTs: '2026-12-19T08:05:00Z' }), now)).toEqual({
      text: 'Comm lost',
      good: false,
      detail: 'last good 4.50 ppm, 5 min ago',
    });
    expect(formatReading(c({ quality: 'INHIBITED', value: 7 }), now)).toEqual({ text: 'Inhibited', good: false, detail: 'reads 7.00 ppm, not trusted; last good 4.50 ppm, 1 s ago' });
    expect(formatReading(c({ quality: 'BAD', value: null, lastGoodValue: null, lastGoodTs: null }), now)).toEqual({ text: 'Fault', good: false });
    expect(formatReading(c({ quality: 'GOOD', value: null }), now).good).toBe(false);
    expect(formatReading(c({ ts: null }), now)).toEqual({ text: 'No data', good: false });
  });

  it('formats numbers and ages', () => {
    expect([formatNumber(123.4), formatNumber(12.34), formatNumber(-1.234)]).toEqual(['123', '12.3', '-1.23']);
    expect([formatAge(5_000), formatAge(125_000), formatAge(5 * 3_600_000), formatAge(72 * 3_600_000), formatAge(-5)]).toEqual(['5 s', '2 min', '5 h', '3 d', '0 s']);
  });
});

describe('zoneStatus and soundFor', () => {
  it('counts a zone clear only when all channels are GOOD and no alarm is open', () => {
    expect(zoneStatus(['GOOD', 'GOOD'], 0)).toBe('clear');
    expect(zoneStatus(['GOOD', 'STALE'], 0)).toBe('degraded');
    expect(zoneStatus(['GOOD'], 1)).toBe('alarm');
    expect(zoneStatus([], 0)).toBe('empty');
  });

  it('sounds the horn for unacknowledged CRITICAL and HIGH alarms that are not silenced', () => {
    expect(soundFor([row({ priority: 'HIGH', state: 'UNACK_ACTIVE' })], new Set())).toBe('repeat');
    expect(soundFor([row({ priority: 'HIGH', state: 'UNACK_ACTIVE' })], new Set([1]))).toBe('none');
    expect(soundFor([row({ priority: 'MEDIUM', state: 'UNACK_ACTIVE' }), row({ priority: 'CRITICAL', state: 'ACK_ACTIVE' })], new Set())).toBe('none');
  });
});
