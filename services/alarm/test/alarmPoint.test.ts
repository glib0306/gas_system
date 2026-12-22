import { Quality, type QualityCode } from '@igpms/shared';
import { describe, expect, it } from '@jest/globals';
import { AlarmError, AlarmPoint, MAX_SHELVE_MS } from '../src/alarmPoint.js';
import type { AlarmRule } from '../src/types.js';

const rule = (over: Partial<AlarmRule> = {}): AlarmRule => ({
  id: 7,
  version: 1,
  channelId: 1,
  type: 'HIGH',
  priority: 'HIGH',
  latching: false,
  onDelayMs: 0,
  offDelayMs: 0,
  setpoint: 25,
  deadband: 2,
  ...over,
});
const s = (ts: number, value: number | null, quality: QualityCode = Quality.GOOD) => ({ ts, value, quality });
const states = (p: AlarmPoint, ...samples: ReturnType<typeof s>[]) =>
  samples.flatMap((x) => p.evaluate(x)).map((t) => t.to);

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof AlarmError ? e.code : 'OTHER';
  }
  return undefined;
}

describe('non-latching alarm', () => {
  it('raises, is acknowledged and clears', () => {
    const p = new AlarmPoint(rule());
    expect(states(p, s(0, 10), s(1, 30))).toEqual(['UNACK_ACTIVE']);
    expect(p.ack(5, 2, 'seen')).toEqual([
      { ruleId: 7, from: 'UNACK_ACTIVE', to: 'ACK_ACTIVE', ts: 2, cause: 'ack', value: 30, userId: 5, comment: 'seen' },
    ]);
    expect(states(p, s(3, 10))).toEqual(['NORMAL']);
  });

  it('returns to normal unacknowledged, then clears on acknowledgment', () => {
    const p = new AlarmPoint(rule());
    expect(states(p, s(0, 30), s(1, 10))).toEqual(['UNACK_ACTIVE', 'UNACK_RTN']);
    expect(p.ack(5, 2).map((t) => t.to)).toEqual(['NORMAL']);
  });

  it('raises again from an unacknowledged return to normal', () => {
    const p = new AlarmPoint(rule());
    expect(states(p, s(0, 30), s(1, 10), s(2, 30))).toEqual(['UNACK_ACTIVE', 'UNACK_RTN', 'UNACK_ACTIVE']);
  });

  it('uses the deadband when clearing', () => {
    const p = new AlarmPoint(rule());
    expect(states(p, s(0, 25), s(1, 24), s(2, 23.5), s(3, 22.9))).toEqual(['UNACK_ACTIVE', 'UNACK_RTN']);
  });
});

describe('latching alarm', () => {
  it('latches after clearing and needs a reset', () => {
    const p = new AlarmPoint(rule({ latching: true }));
    p.evaluate(s(0, 30));
    p.ack(5, 1);
    expect(states(p, s(2, 10))).toEqual(['LATCHED']);
    expect(p.reset(5, 3).map((t) => [t.to, t.cause])).toEqual([['NORMAL', 'reset']]);
  });

  it('latches when an unacknowledged return to normal is acknowledged', () => {
    const p = new AlarmPoint(rule({ latching: true }));
    states(p, s(0, 30), s(1, 10));
    expect(p.ack(5, 2).map((t) => t.to)).toEqual(['LATCHED']);
  });

  it('needs a fresh acknowledgment if the condition returns while latched', () => {
    const p = new AlarmPoint(rule({ latching: true }));
    p.evaluate(s(0, 30));
    p.ack(5, 1);
    expect(states(p, s(2, 10), s(3, 30))).toEqual(['LATCHED', 'UNACK_ACTIVE']);
  });
});

describe('operator actions in the wrong state', () => {
  it('refuses to acknowledge or reset a normal alarm', () => {
    const p = new AlarmPoint(rule());
    expect(errorCode(() => p.ack(5, 0))).toBe('NOT_ACKABLE');
    expect(errorCode(() => p.reset(5, 0))).toBe('NOT_RESETTABLE');
  });
});

describe('delays', () => {
  it('raises only after the on-delay, and a clear before then cancels it', () => {
    const p = new AlarmPoint(rule({ onDelayMs: 5000 }));
    expect(states(p, s(0, 30), s(4000, 30))).toEqual([]);
    expect(p.tick(5000).map((t) => t.to)).toEqual(['UNACK_ACTIVE']);

    const q = new AlarmPoint(rule({ onDelayMs: 5000 }));
    expect(states(q, s(0, 30), s(1000, 10))).toEqual([]);
    expect(q.tick(6000)).toEqual([]);
  });

  it('clears only after the off-delay, and a new rise cancels it', () => {
    const p = new AlarmPoint(rule({ offDelayMs: 5000 }));
    states(p, s(0, 30), s(1000, 10), s(2000, 10));
    expect(p.tick(5999)).toEqual([]);
    expect(p.tick(6000).map((t) => t.to)).toEqual(['UNACK_RTN']);

    const q = new AlarmPoint(rule({ offDelayMs: 5000 }));
    states(q, s(0, 30), s(1000, 10), s(2000, 30));
    expect(q.tick(7000)).toEqual([]);
    expect(q.conditionActive).toBe(true);
  });
});

describe('samples that are not GOOD', () => {
  it('never clear an active alarm', () => {
    const p = new AlarmPoint(rule());
    p.evaluate(s(0, 30));
    expect(states(p, s(1, null, Quality.BAD), s(2, null, Quality.STALE), s(3, 0, Quality.UNCERTAIN))).toEqual([]);
    expect(p.state).toBe('UNACK_ACTIVE');
  });

  it('cancel a pending clear', () => {
    const p = new AlarmPoint(rule({ offDelayMs: 5000 }));
    states(p, s(0, 30), s(1000, 10), s(2000, null, Quality.BAD));
    expect(p.tick(10_000)).toEqual([]);
    expect(p.conditionActive).toBe(true);
  });

  it('do not stop a pending raise', () => {
    const p = new AlarmPoint(rule({ onDelayMs: 5000 }));
    states(p, s(0, 30), s(1000, null, Quality.BAD));
    expect(p.tick(5000).map((t) => t.to)).toEqual(['UNACK_ACTIVE']);
  });

  it('keep the last real value in transitions', () => {
    const p = new AlarmPoint(rule({ onDelayMs: 5000 }));
    states(p, s(0, 30), s(1000, null, Quality.BAD));
    expect(p.tick(5000)[0]?.value).toBe(30);
  });
});

describe('rule types', () => {
  it('QUALITY raises on stale data and clears on good data', () => {
    const p = new AlarmPoint(rule({ type: 'QUALITY', qualityMask: 1 << Quality.STALE }));
    expect(states(p, s(0, null, Quality.STALE), s(1, 5))).toEqual(['UNACK_ACTIVE', 'UNACK_RTN']);
  });

  it('DISCRETE raises on the configured value', () => {
    const p = new AlarmPoint(rule({ type: 'DISCRETE', discreteValue: 1 }));
    expect(states(p, s(0, 0), s(1, 1))).toEqual(['UNACK_ACTIVE']);
  });

  it('LOW raises on a falling value', () => {
    const p = new AlarmPoint(rule({ type: 'LOW', setpoint: 19.5, deadband: 0.5 }));
    expect(states(p, s(0, 20.9), s(1, 19.4), s(2, 19.8), s(3, 20.1))).toEqual(['UNACK_ACTIVE', 'UNACK_RTN']);
  });

  it('RATE raises on a fast rise', () => {
    const p = new AlarmPoint(rule({ type: 'RATE', ratePerMin: 5, rateWindowS: 60 }));
    expect(states(p, s(0, 0), s(30_000, 1), s(60_000, 6))).toEqual(['UNACK_ACTIVE']);
  });
});

describe('shelving', () => {
  it('refuses CRITICAL alarms', () => {
    const p = new AlarmPoint(rule({ priority: 'CRITICAL' }));
    expect(errorCode(() => p.shelve(5, 0, 1000, 'sensor work'))).toBe('CRITICAL_NOT_SHELVABLE');
  });

  it('needs an expiry within 12 hours and a reason', () => {
    const p = new AlarmPoint(rule());
    expect(errorCode(() => p.shelve(5, 100, 100, 'sensor work'))).toBe('BAD_SHELVE_EXPIRY');
    expect(errorCode(() => p.shelve(5, 0, MAX_SHELVE_MS + 1, 'sensor work'))).toBe('BAD_SHELVE_EXPIRY');
    expect(errorCode(() => p.shelve(5, 0, 1000, '  ok  '))).toBe('REASON_REQUIRED');
    expect(p.shelve(5, 0, MAX_SHELVE_MS, 'sensor work').map((t) => [t.to, t.comment])).toEqual([['SHELVED', 'sensor work']]);
  });

  it('cannot shelve twice or unshelve an alarm that is not shelved', () => {
    const p = new AlarmPoint(rule());
    expect(errorCode(() => p.unshelve(5, 0))).toBe('NOT_SHELVED');
    p.shelve(5, 0, 1000, 'sensor work');
    expect(errorCode(() => p.shelve(5, 1, 1000, 'sensor work'))).toBe('ALREADY_SUPPRESSED');
  });

  it('tracks the condition while shelved and raises unacknowledged at expiry', () => {
    const p = new AlarmPoint(rule());
    p.shelve(5, 0, 10_000, 'sensor work');
    expect(states(p, s(1000, 30))).toEqual([]);
    expect(p.tick(9999)).toEqual([]);
    expect(p.tick(10_000).map((t) => [t.from, t.to, t.cause])).toEqual([['SHELVED', 'UNACK_ACTIVE', 'shelf_expired']]);
  });

  it('returns to normal when unshelved with no condition', () => {
    const p = new AlarmPoint(rule({ latching: true }));
    p.shelve(5, 0, 10_000, 'sensor work');
    expect(p.unshelve(6, 1).map((t) => [t.to, t.cause, t.userId])).toEqual([['NORMAL', 'unshelve', 6]]);
  });

  it('keeps a latched or unacknowledged return to normal through shelving', () => {
    const latched = new AlarmPoint(rule({ latching: true }));
    latched.evaluate(s(0, 30));
    latched.ack(5, 1);
    latched.evaluate(s(2, 10));
    latched.shelve(5, 3, 10_000, 'sensor work');
    expect(latched.unshelve(5, 4).map((t) => t.to)).toEqual(['LATCHED']);

    const rtn = new AlarmPoint(rule());
    states(rtn, s(0, 30), s(1, 10));
    rtn.shelve(5, 2, 10_000, 'sensor work');
    expect(rtn.unshelve(5, 3).map((t) => t.to)).toEqual(['UNACK_RTN']);
  });

  it('latches a latching alarm that cleared while shelved', () => {
    for (const ackFirst of [false, true]) {
      const p = new AlarmPoint(rule({ latching: true }));
      p.evaluate(s(0, 30));
      if (ackFirst) p.ack(5, 1);
      p.shelve(5, 2, 10_000, 'sensor work');
      p.evaluate(s(3, 10));
      expect(p.unshelve(5, 4).map((t) => t.to)).toEqual(['LATCHED']);
    }
  });

  it('clears a non-latching alarm that cleared while shelved', () => {
    const p = new AlarmPoint(rule());
    p.evaluate(s(0, 30));
    p.ack(5, 1);
    p.shelve(5, 2, 10_000, 'sensor work');
    p.evaluate(s(3, 10));
    expect(p.unshelve(5, 4).map((t) => t.to)).toEqual(['NORMAL']);
  });
});

describe('out of service', () => {
  it('needs an approved change request', () => {
    const p = new AlarmPoint(rule());
    expect(errorCode(() => p.outOfService(5, 0, 0))).toBe('CHANGE_REQUEST_REQUIRED');
    expect(errorCode(() => p.outOfService(5, 0, 1.5))).toBe('CHANGE_REQUEST_REQUIRED');
    expect(errorCode(() => p.returnToService(5, 0))).toBe('NOT_OUT_OF_SERVICE');
  });

  it('suppresses the alarm, and comes back in the right state', () => {
    const p = new AlarmPoint(rule({ priority: 'CRITICAL' }));
    expect(p.outOfService(5, 0, 42).map((t) => [t.to, t.comment])).toEqual([['OUT_OF_SERVICE', 'change request 42']]);
    expect(errorCode(() => p.outOfService(5, 1, 43))).toBe('ALREADY_SUPPRESSED');
    expect(states(p, s(2, 30))).toEqual([]);
    expect(p.returnToService(5, 3).map((t) => [t.to, t.cause])).toEqual([['UNACK_ACTIVE', 'return_to_service']]);
  });
});

describe('snapshot and restore', () => {
  it('saves and restores a latched alarm', () => {
    const p = new AlarmPoint(rule({ latching: true }));
    p.evaluate(s(0, 30));
    p.ack(5, 1);
    p.evaluate(s(2, 10));
    const snap = p.snapshot();
    expect(snap).toEqual({ state: 'LATCHED', conditionActive: false, suppressedFrom: null, shelvedUntil: null });
    const q = AlarmPoint.restore(rule({ latching: true }), snap);
    expect(q.state).toBe('LATCHED');
    expect(q.reset(5, 3).map((t) => t.to)).toEqual(['NORMAL']);
  });

  it('saves and restores a shelved alarm with its expiry and earlier state', () => {
    const p = new AlarmPoint(rule());
    p.evaluate(s(0, 30));
    p.shelve(5, 1, 10_000, 'sensor work');
    const snap = p.snapshot();
    expect(snap).toEqual({ state: 'SHELVED', conditionActive: true, suppressedFrom: 'UNACK_ACTIVE', shelvedUntil: 10_000 });
    const q = AlarmPoint.restore(rule(), snap);
    expect(q.tick(9_999)).toEqual([]);
    expect(q.tick(10_000).map((t) => t.to)).toEqual(['UNACK_ACTIVE']);
  });

  it('saves the earlier state of an out-of-service alarm', () => {
    const p = new AlarmPoint(rule());
    p.outOfService(5, 0, 42);
    expect(p.snapshot()).toEqual({ state: 'OUT_OF_SERVICE', conditionActive: false, suppressedFrom: 'NORMAL', shelvedUntil: null });
  });

  it('restores an active alarm so it can clear', () => {
    const q = AlarmPoint.restore(rule(), { state: 'ACK_ACTIVE', conditionActive: true, suppressedFrom: null, shelvedUntil: null });
    expect(q.evaluate(s(0, 10)).map((t) => t.to)).toEqual(['NORMAL']);
  });
});
