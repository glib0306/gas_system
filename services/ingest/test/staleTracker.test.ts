import { Quality, type ProcessedSample } from '@igpms/shared';
import { describe, expect, it } from '@jest/globals';
import { StaleTracker } from '../src/staleTracker.js';

const T0 = 1_000_000;
const live = (channelId: number, recvTs: number, quality: ProcessedSample['quality'] = Quality.GOOD): ProcessedSample => ({
  channelId,
  ts: recvTs,
  value: quality === Quality.GOOD ? 1 : null,
  quality,
  flags: 0,
  recvTs,
  source: 'live',
});

function tracker() {
  return new StaleTracker(
    [
      { id: 1, sourceId: 'GW-1', staleTimeoutMs: 5000 },
      { id: 2, sourceId: 'GW-1', staleTimeoutMs: 5000 },
      { id: 3, sourceId: 'GW-2', staleTimeoutMs: 5000 },
    ],
    T0,
  );
}

describe('StaleTracker', () => {
  it('marks a channel that never reports STALE after its timeout, once', () => {
    const t = tracker();
    expect(t.sweep(T0 + 5000)).toEqual([]);
    const out = t.sweep(T0 + 5001);
    expect(out.map((s) => [s.channelId, s.quality, s.value, s.source])).toEqual([
      [1, Quality.STALE, null, 'synthetic'],
      [2, Quality.STALE, null, 'synthetic'],
      [3, Quality.STALE, null, 'synthetic'],
    ]);
    expect(t.sweep(T0 + 9000)).toEqual([]);
  });

  it('keeps a reporting channel fresh, and backfill does not count', () => {
    const t = tracker();
    t.observe(live(1, T0 + 4000));
    t.observe({ ...live(2, T0 + 4000), source: 'backfill' });
    t.observe(live(99, T0 + 4000));
    expect(t.sweep(T0 + 6000).map((s) => s.channelId)).toEqual([2, 3]);
    expect(t.quality(1)).toBe(Quality.GOOD);
    expect(t.quality(99)).toBeUndefined();
  });

  it('recovers when fresh data arrives', () => {
    const t = tracker();
    t.sweep(T0 + 6000);
    expect(t.quality(1)).toBe(Quality.STALE);
    t.observe(live(1, T0 + 7000, Quality.UNCERTAIN));
    expect(t.quality(1)).toBe(Quality.UNCERTAIN);
  });

  it('marks every channel of an offline source COMM_LOST at once, and only once', () => {
    const t = tracker();
    const out = t.sourceStatus('GW-1', false, T0 + 100);
    expect(out.map((s) => [s.channelId, s.quality])).toEqual([
      [1, Quality.COMM_LOST],
      [2, Quality.COMM_LOST],
    ]);
    expect(t.sourceStatus('GW-1', false, T0 + 200)).toEqual([]);
    expect(t.sweep(T0 + 6000).map((s) => s.channelId)).toEqual([3]);
  });

  it('keeps COMM_LOST after the source returns until data arrives, then STALE if none does', () => {
    const t = tracker();
    t.sourceStatus('GW-1', false, T0 + 100);
    expect(t.sourceStatus('GW-1', true, T0 + 10_000)).toEqual([]);
    expect(t.quality(1)).toBe(Quality.COMM_LOST);
    t.observe(live(1, T0 + 11_000));
    expect(t.quality(1)).toBe(Quality.GOOD);
    const out = t.sweep(T0 + 15_500);
    // Channel 1 reported after the gateway came back. Channel 2 did not. Channel 3 (GW-2) never reported.
    expect(out.map((s) => [s.channelId, s.quality])).toEqual([
      [2, Quality.STALE],
      [3, Quality.STALE],
    ]);
  });

  it('treats a live sample from an offline source as proof it is back', () => {
    const t = tracker();
    t.sourceStatus('GW-2', false, T0);
    t.observe(live(3, T0 + 1000));
    expect(t.sweep(T0 + 6001).map((s) => s.channelId)).toEqual([1, 2, 3]);
  });
});
