import { describe, expect, it } from '@jest/globals';
import { MAX_SAMPLES_PER_BATCH, parseIsoUtc, validateGatewayBatch } from '../src/messages.js';

const good = { tag: 1, ts: '2026-12-19T08:15:02.000Z', v: 12.4, q: 'GOOD' };
const batch = (over: Record<string, unknown> = {}) => ({
  gw: 'S01-A03-GW-001',
  seq: 1,
  sent: '2026-12-19T08:15:02.120Z',
  samples: [good],
  ...over,
});

describe('parseIsoUtc', () => {
  it('parses times with Z or an offset', () => {
    expect(parseIsoUtc('2026-12-19T08:15:02Z')).toBe(Date.UTC(2026, 11, 19, 8, 15, 2));
    expect(parseIsoUtc('2026-12-19T10:15:02.5+02:00')).toBe(Date.UTC(2026, 11, 19, 8, 15, 2, 500));
  });

  it('rejects times without a zone, impossible dates and non-strings', () => {
    expect(parseIsoUtc('2026-12-19T08:15:02')).toBeUndefined();
    expect(parseIsoUtc('2026-13-45T08:15:02Z')).toBeUndefined();
    expect(parseIsoUtc(1734596102000)).toBeUndefined();
  });
});

describe('validateGatewayBatch', () => {
  it('accepts a valid batch and copies the clock offset', () => {
    const r = validateGatewayBatch(batch({ clockOffsetMs: 4 }));
    expect(r).toEqual({ ok: true, batch: { ...batch(), clockOffsetMs: 4 }, sampleErrors: [] });
  });

  it('accepts a non-GOOD sample with a null value', () => {
    const r = validateGatewayBatch(batch({ samples: [{ ...good, v: null, q: 'BAD', mA: 2.1, state: 'INHIBIT' }] }));
    expect(r.ok && r.batch.samples).toHaveLength(1);
  });

  it.each([
    ['not an object', null, 'batch must be an object'],
    ['an array', [], 'batch must be an object'],
    ['empty gw', batch({ gw: '' }), 'gw must be 1-40 characters'],
    ['long gw', batch({ gw: 'x'.repeat(41) }), 'gw must be 1-40 characters'],
    ['numeric gw', batch({ gw: 7 }), 'gw must be 1-40 characters'],
    ['negative seq', batch({ seq: -1 }), 'seq must be a non-negative integer'],
    ['fractional seq', batch({ seq: 1.5 }), 'seq must be a non-negative integer'],
    ['bad sent', batch({ sent: 'yesterday' }), 'sent must be ISO 8601 with a zone'],
    ['bad clock offset', batch({ clockOffsetMs: Number.NaN }), 'clockOffsetMs must be a finite number'],
    ['samples not an array', batch({ samples: {} }), 'samples must be an array'],
    ['too many samples', batch({ samples: new Array(MAX_SAMPLES_PER_BATCH + 1).fill(good) }), `samples exceeds ${MAX_SAMPLES_PER_BATCH}`],
  ])('rejects a batch with %s', (_name, input, error) => {
    const r = validateGatewayBatch(input);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toContain(error);
  });

  it.each([
    ['not an object', 'x', undefined, 'sample must be an object'],
    ['tag zero', { ...good, tag: 0 }, 0, 'tag must be a positive integer'],
    ['non-numeric tag', { ...good, tag: 'a' }, undefined, 'tag must be a positive integer'],
    ['bad ts', { ...good, ts: 'now' }, 1, 'ts must be ISO 8601 with a zone'],
    ['unknown q', { ...good, q: 'OK' }, 1, 'q is not a known quality state'],
    ['string v', { ...good, v: '12' }, 1, 'v must be a finite number or null'],
    ['infinite v', { ...good, v: Number.POSITIVE_INFINITY }, 1, 'v must be a finite number or null'],
    ['GOOD without value', { ...good, v: null }, 1, 'GOOD sample has no value'],
    ['bad mA', { ...good, mA: 'high' }, 1, 'mA must be a finite number'],
    ['bad state', { ...good, state: 3 }, 1, 'state must be a string'],
  ])('drops a sample with %s and keeps the rest', (_name, sample, tag, error) => {
    const r = validateGatewayBatch(batch({ samples: [sample, good] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.samples).toEqual([good]);
    expect(r.sampleErrors).toEqual([tag === undefined ? { index: 0, error } : { index: 0, tag, error }]);
  });
});
