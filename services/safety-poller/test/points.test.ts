import { describe, expect, it } from '@jest/globals';
import { decode, parseAddress, planReads, pointQualities, requestFor, type PointReading, type SafetyPoint } from '../src/points.js';

describe('parseAddress', () => {
  it('parses each table with defaults', () => {
    expect(parseAddress('co:5')).toEqual({ table: 'co', offset: 5, type: 'u16', wordSwap: false, scale: 1 });
    expect(parseAddress('DI:7')).toMatchObject({ table: 'di', offset: 7 });
    expect(parseAddress('hr:20')).toEqual({ table: 'hr', offset: 20, type: 'u16', wordSwap: false, scale: 1 });
    expect(parseAddress(' ir:100:f32 ')).toMatchObject({ table: 'ir', offset: 100, type: 'f32', wordSwap: false });
  });

  it('parses types, word swap, scale and bits', () => {
    expect(parseAddress('hr:20:i16*0.1')).toMatchObject({ type: 'i16', scale: 0.1 });
    expect(parseAddress('ir:4:f32sw')).toMatchObject({ type: 'f32', wordSwap: true });
    expect(parseAddress('ir:4:u32*-2.5e-1')).toMatchObject({ type: 'u32', scale: -0.25 });
    expect(parseAddress('hr:300.4')).toMatchObject({ bit: 4, type: 'u16' });
  });

  it('rejects addresses it cannot read safely', () => {
    for (const bad of ['', 'xx:1', 'hr:', 'hr:-1', 'hr:70000', 'co:1.2', 'di:1:u16', 'co:1*2', 'hr:1.16', 'hr:1.2:i16', 'hr:1.2*3', 'hr:1:u16sw', 'hr:1*0', 'hr:65535:f32', 'hr:1:f64']) {
      expect(() => parseAddress(bad)).toThrow();
    }
  });
});

describe('planReads', () => {
  it('merges close addresses per table and keeps tables apart', () => {
    const reads = planReads(['hr:0', 'hr:5:f32', 'hr:20', 'ir:0', 'co:3', 'co:9', 'di:0'].map(parseAddress), 8);
    expect(reads).toEqual([
      { fc: 1, start: 3, count: 7 },
      { fc: 2, start: 0, count: 1 },
      { fc: 3, start: 0, count: 7 },
      { fc: 3, start: 20, count: 1 },
      { fc: 4, start: 0, count: 1 },
    ]);
  });

  it('splits at the protocol limit of 125 registers', () => {
    const reads = planReads(Array.from({ length: 131 }, (_, i) => parseAddress(`ir:${i}`)));
    expect(reads).toEqual([
      { fc: 4, start: 0, count: 125 },
      { fc: 4, start: 125, count: 6 },
    ]);
    // A 32-bit value is never split across two reads.
    expect(planReads([...Array.from({ length: 124 }, (_, i) => parseAddress(`ir:${i}`)), parseAddress('ir:124:f32')])).toEqual([
      { fc: 4, start: 0, count: 124 },
      { fc: 4, start: 124, count: 2 },
    ]);
  });

  it('covers overlapping and duplicate addresses once', () => {
    expect(planReads(['hr:10:f32', 'hr:10', 'hr:11.3'].map(parseAddress))).toEqual([{ fc: 3, start: 10, count: 2 }]);
  });

  it('finds the read that holds an address', () => {
    const a = parseAddress('hr:5:f32');
    const reads = planReads([a, parseAddress('hr:40')]);
    expect(requestFor(a, reads)).toEqual({ fc: 3, start: 5, count: 2 });
    expect(requestFor(parseAddress('ir:5'), reads)).toBeUndefined();
  });
});

describe('decode', () => {
  const req = { fc: 3 as const, start: 10, count: 4 };
  const f32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeFloatBE(v, 0);
    return [b.readUInt16BE(0), b.readUInt16BE(2)];
  };

  it('decodes 16-bit, 32-bit and float registers', () => {
    expect(decode(parseAddress('hr:10'), req, [0xfffe])).toBe(0xfffe);
    expect(decode(parseAddress('hr:10:i16'), req, [0xfffe])).toBe(-2);
    expect(decode(parseAddress('hr:10:i16'), req, [0x7fff])).toBe(32767);
    expect(decode(parseAddress('hr:11:u32'), req, [0, 0x0001, 0x0002])).toBe(0x00010002);
    expect(decode(parseAddress('hr:10:i32'), req, [0xffff, 0xfffe])).toBe(-2);
    expect(decode(parseAddress('hr:10:f32'), req, f32(12.5))).toBe(12.5);
    expect(decode(parseAddress('hr:10:f32sw'), req, f32(12.5).reverse())).toBe(12.5);
    expect(decode(parseAddress('hr:10:i16*0.1'), req, [123])).toBeCloseTo(12.3);
  });

  it('decodes bits and coils', () => {
    expect(decode(parseAddress('hr:10.4'), req, [0b10000])).toBe(1);
    expect(decode(parseAddress('hr:10.3'), req, [0b10000])).toBe(0);
    const coilReq = { fc: 1 as const, start: 0, count: 3 };
    expect(decode(parseAddress('co:2'), coilReq, [false, false, true])).toBe(1);
    expect(decode(parseAddress('co:1'), coilReq, [false, false, true])).toBe(0);
  });
});

describe('pointQualities', () => {
  const pts: SafetyPoint[] = [
    { channelId: 1, deviceId: 10, param: 'PV', address: parseAddress('ir:0:f32') },
    { channelId: 2, deviceId: 10, param: 'FLT', address: parseAddress('di:0') },
    { channelId: 3, deviceId: 10, param: 'INH', address: parseAddress('di:1') },
    { channelId: 4, deviceId: 20, param: 'PV', address: parseAddress('ir:2:f32') },
  ];
  const run = (r: Record<number, PointReading>) => Object.fromEntries(pointQualities(pts, new Map(Object.entries(r).map(([k, v]) => [Number(k), v]))));
  const ok = (value: number): PointReading => ({ value, ok: true });

  it('gives GOOD values when the detector is healthy', () => {
    expect(run({ 1: ok(12), 2: ok(0), 3: ok(0), 4: ok(3) })).toEqual({
      1: { v: 12, q: 'GOOD' },
      2: { v: 0, q: 'GOOD' },
      3: { v: 0, q: 'GOOD' },
      4: { v: 3, q: 'GOOD' },
    });
  });

  it('marks a faulted detector BAD with no value, even when also inhibited', () => {
    expect(run({ 1: ok(12), 2: ok(1), 3: ok(1), 4: ok(3) })[1]).toEqual({ v: null, q: 'BAD', state: 'FAULT' });
  });

  it('marks an inhibited detector INHIBITED and keeps its value', () => {
    expect(run({ 1: ok(12), 2: ok(0), 3: ok(1), 4: ok(3) })[1]).toEqual({ v: 12, q: 'INHIBITED', state: 'INHIBIT' });
  });

  it('marks a PV UNCERTAIN when its status could not be read', () => {
    expect(run({ 1: ok(12), 2: { value: null, ok: false }, 3: ok(0), 4: ok(3) })[1]).toEqual({ v: 12, q: 'UNCERTAIN', state: 'STATUS_UNKNOWN' });
    expect(run({ 1: ok(12), 2: ok(0), 3: { value: null, ok: false }, 4: ok(3) })[1]).toEqual({ v: 12, q: 'UNCERTAIN', state: 'STATUS_UNKNOWN' });
  });

  it('marks failed or invalid reads BAD', () => {
    const r = run({ 1: { value: null, ok: false }, 2: ok(0), 3: ok(0), 4: ok(Number.NaN) });
    expect(r[1]).toEqual({ v: null, q: 'BAD', state: 'READ_ERROR' });
    expect(r[4]).toEqual({ v: null, q: 'BAD', state: 'READ_ERROR' });
    expect(pointQualities(pts, new Map()).get(1)).toEqual({ v: null, q: 'BAD', state: 'READ_ERROR' });
  });
});
