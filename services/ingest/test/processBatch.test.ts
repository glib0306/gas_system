import { Flag, Quality } from '@igpms/shared';
import { describe, expect, it } from '@jest/globals';
import { RANGE_TOLERANCE, applyRange, processBatch, type ChannelConfig, type ProcessContext } from '../src/processBatch.js';
import { SequenceTracker } from '../src/sequenceTracker.js';

const NOW = Date.UTC(2026, 11, 19, 8, 15, 3);
const iso = (ms: number) => new Date(ms).toISOString();

const channel = (id: number, over: Partial<ChannelConfig> = {}): ChannelConfig => ({
  id,
  sourceTag: 'GW-1',
  rangeMin: 0,
  rangeMax: 100,
  calibrationDue: null,
  enabled: true,
  ...over,
});

let seq = 0;
const batch = (samples: unknown[], over: Record<string, unknown> = {}) => ({
  gw: 'GW-1',
  seq: ++seq,
  sent: iso(NOW),
  samples,
  ...over,
});
const sample = (tag: number, v: number | null, q = 'GOOD', ts = NOW - 1000) => ({ tag, ts: iso(ts), v, q });

function ctx(channels: ChannelConfig[], over: Partial<ProcessContext> = {}): ProcessContext {
  return { channels: new Map(channels.map((c) => [c.id, c])), sequences: new SequenceTracker(), now: NOW, source: 'live', ...over };
}

describe('applyRange', () => {
  it('passes values inside the range', () => {
    expect(applyRange(42, 0, 100)).toEqual({ value: 42, quality: Quality.GOOD, flags: 0 });
    expect(applyRange(0, 0, 100)).toEqual({ value: 0, quality: Quality.GOOD, flags: 0 });
  });

  it('holds values above the range at rangeMax and keeps them GOOD', () => {
    expect(applyRange(150, 0, 100)).toEqual({ value: 100, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE });
  });

  it('holds small negative drift at rangeMin', () => {
    expect(applyRange(-RANGE_TOLERANCE * 100, 0, 100)).toEqual({ value: 0, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE });
  });

  it('marks values well below the range BAD and keeps the raw value', () => {
    expect(applyRange(-5, 0, 100)).toEqual({ value: -5, quality: Quality.BAD, flags: 0 });
  });
});

describe('processBatch', () => {
  it('passes a clean sample through', () => {
    const r = processBatch(batch([sample(1, 12.5)]), ctx([channel(1)]));
    expect(r.rejects).toEqual([]);
    expect(r.samples).toEqual([
      { channelId: 1, ts: NOW - 1000, value: 12.5, quality: Quality.GOOD, flags: 0, recvTs: NOW, source: 'live' },
    ]);
  });

  it('rejects an invalid batch', () => {
    const r = processBatch({ gw: 'GW-1' }, ctx([channel(1)]));
    expect(r.samples).toEqual([]);
    expect(r.rejects[0]?.reason).toBe('INVALID_BATCH');
  });

  it('drops a repeated batch', () => {
    const c = ctx([channel(1)]);
    const b = batch([sample(1, 1)]);
    expect(processBatch(b, c).samples).toHaveLength(1);
    expect(processBatch(b, c)).toEqual({ samples: [], rejects: [{ reason: 'DUPLICATE_BATCH', detail: `GW-1#${b.seq}` }] });
  });

  it('reports invalid samples with and without a tag', () => {
    const r = processBatch(batch([{ ...sample(1, 1), q: 'OK' }, 'junk', sample(1, 2)]), ctx([channel(1)]));
    expect(r.samples).toHaveLength(1);
    expect(r.rejects).toEqual([
      { reason: 'INVALID_SAMPLE', tag: 1, detail: 'q is not a known quality state' },
      { reason: 'INVALID_SAMPLE', detail: 'sample must be an object' },
    ]);
  });

  it('rejects unknown, foreign and disabled channels', () => {
    const r = processBatch(
      batch([sample(9, 1), sample(2, 1), sample(3, 1)]),
      ctx([channel(2, { sourceTag: 'GW-2' }), channel(3, { enabled: false })]),
    );
    expect(r.samples).toEqual([]);
    expect(r.rejects).toEqual([
      { reason: 'UNKNOWN_CHANNEL', tag: 9 },
      { reason: 'WRONG_GATEWAY', tag: 2, detail: 'GW-1' },
      { reason: 'CHANNEL_DISABLED', tag: 3 },
    ]);
  });

  it('rejects samples stamped too far in the future', () => {
    const r = processBatch(batch([sample(1, 1, 'GOOD', NOW + 6000), sample(1, 2, 'GOOD', NOW + 4000)]), ctx([channel(1)]));
    expect(r.samples.map((s) => s.value)).toEqual([2]);
    expect(r.rejects).toEqual([{ reason: 'FUTURE_TIMESTAMP', tag: 1, detail: iso(NOW + 6000) }]);
  });

  it('uses a custom future tolerance', () => {
    const r = processBatch(batch([sample(1, 1, 'GOOD', NOW + 4000)]), ctx([channel(1)], { futureToleranceMs: 1000 }));
    expect(r.rejects[0]?.reason).toBe('FUTURE_TIMESTAMP');
  });

  it('keeps the gateway state when it is not GOOD and skips the range check', () => {
    const r = processBatch(batch([sample(1, null, 'INHIBITED'), sample(1, -50, 'BAD', NOW - 500)]), ctx([channel(1)]));
    expect(r.samples.map((s) => [s.value, s.quality])).toEqual([
      [null, Quality.INHIBITED],
      [-50, Quality.BAD],
    ]);
  });

  it('applies the range rule to GOOD values', () => {
    const r = processBatch(batch([sample(1, 250), sample(1, -40, 'GOOD', NOW - 500)]), ctx([channel(1)]));
    expect(r.samples.map((s) => [s.value, s.quality, s.flags])).toEqual([
      [100, Quality.GOOD, Flag.CLAMPED_BY_RANGE],
      [-40, Quality.BAD, 0],
    ]);
  });

  it('marks GOOD values UNCERTAIN when calibration is overdue', () => {
    const r = processBatch(
      batch([sample(1, 5), sample(2, 5), sample(3, -40)]),
      ctx([channel(1, { calibrationDue: NOW - 1 }), channel(2, { calibrationDue: NOW + 86_400_000 }), channel(3, { calibrationDue: NOW - 1 })]),
    );
    expect(r.samples.map((s) => s.quality)).toEqual([Quality.UNCERTAIN, Quality.GOOD, Quality.BAD]);
  });

  it('marks GOOD values UNCERTAIN when the gateway clock is off', () => {
    const c = ctx([channel(1)]);
    expect(processBatch(batch([sample(1, 5)], { clockOffsetMs: 600 }), c).samples[0]?.quality).toBe(Quality.UNCERTAIN);
    expect(processBatch(batch([sample(1, 5)], { clockOffsetMs: -600 }), c).samples[0]?.quality).toBe(Quality.UNCERTAIN);
    expect(processBatch(batch([sample(1, 5)], { clockOffsetMs: 400 }), c).samples[0]?.quality).toBe(Quality.GOOD);
    expect(
      processBatch(batch([sample(1, 5)], { clockOffsetMs: 400 }), ctx([channel(1)], { clockOffsetLimitMs: 300 })).samples[0]?.quality,
    ).toBe(Quality.UNCERTAIN);
  });

  it('flags backfilled data', () => {
    const r = processBatch(batch([sample(1, 250)]), ctx([channel(1)], { source: 'backfill' }));
    expect(r.samples[0]).toMatchObject({ source: 'backfill', flags: Flag.CLAMPED_BY_RANGE | Flag.BACKFILLED });
  });
});

describe('SequenceTracker', () => {
  it('tracks gateways separately and forgets old sequence numbers', () => {
    const t = new SequenceTracker(2);
    expect(t.isDuplicate('A', 1)).toBe(false);
    expect(t.isDuplicate('B', 1)).toBe(false);
    expect(t.isDuplicate('A', 1)).toBe(true);
    t.isDuplicate('A', 2);
    t.isDuplicate('A', 3);
    expect(t.isDuplicate('A', 1)).toBe(false);
    expect(t.isDuplicate('A', 3)).toBe(true);
  });
});
