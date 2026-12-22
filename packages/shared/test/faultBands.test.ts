import { describe, expect, it } from '@jest/globals';
import { NAMUR_NE43, classifyCurrent, convertCurrent, validateBands, type AnalogState, type FaultBand } from '../src/faultBands.js';
import { Flag, Quality } from '../src/quality.js';

describe('classifyCurrent with NAMUR NE43 defaults', () => {
  it.each([
    [0, 'FAULT'],
    [3.6, 'FAULT'],
    [3.7, 'UNDER_RANGE'],
    [3.8, 'VALID'],
    [4, 'VALID'],
    [12, 'VALID'],
    [20.5, 'VALID'],
    [20.7, 'OVER_RANGE'],
    [21.0, 'FAULT'],
    [25, 'FAULT'],
    [26, 'FAULT'],
    [-1, 'FAULT'],
    [Number.NaN, 'FAULT'],
    [Number.POSITIVE_INFINITY, 'FAULT'],
  ] as [number, AnalogState][])('%s mA is %s', (mA, state) => {
    expect(classifyCurrent(mA)).toBe(state);
  });
});

describe('classifyCurrent with vendor bands', () => {
  const vendor: FaultBand[] = [
    { band: 'fault', maLow: 0, maHigh: 0.9 },
    { band: 'beam_block', maLow: 1.0, maHigh: 1.4 },
    { band: 'inhibit', maLow: 2.0, maHigh: 2.4 },
    { band: 'maintenance', maLow: 2.5, maHigh: 2.9 },
    { band: 'valid', maLow: 3.8, maHigh: 20.5 },
  ];

  it('uses the vendor codes', () => {
    expect(classifyCurrent(0.5, vendor)).toBe('FAULT');
    expect(classifyCurrent(1.2, vendor)).toBe('BEAM_BLOCK');
    expect(classifyCurrent(2.2, vendor)).toBe('INHIBIT');
    expect(classifyCurrent(2.7, vendor)).toBe('MAINTENANCE');
    expect(classifyCurrent(10, vendor)).toBe('VALID');
  });

  it('treats a current in a gap between bands as a fault', () => {
    expect(classifyCurrent(3.0, vendor)).toBe('FAULT');
    expect(classifyCurrent(22, vendor)).toBe('FAULT');
  });

  it('lets fault win where special bands overlap', () => {
    const overlap: FaultBand[] = [
      { band: 'inhibit', maLow: 2.0, maHigh: 3.0 },
      { band: 'fault', maLow: 0, maHigh: 3.0 },
      { band: 'valid', maLow: 3.8, maHigh: 20.5 },
    ];
    expect(classifyCurrent(2.5, overlap)).toBe('FAULT');
  });
});

describe('convertCurrent', () => {
  it('scales a valid current linearly', () => {
    expect(convertCurrent(12, 0, 100)).toEqual({ state: 'VALID', value: 50, quality: Quality.GOOD, flags: 0 });
    expect(convertCurrent(4, 0, 100).value).toBe(0);
    expect(convertCurrent(20, 0, 100).value).toBe(100);
    expect(convertCurrent(8, 10, 50).value).toBe(20);
  });

  it('holds 3.8-4 mA at rangeMin and 20-20.5 mA at rangeMax, flagged', () => {
    expect(convertCurrent(3.9, 0, 100)).toEqual({ state: 'VALID', value: 0, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE });
    expect(convertCurrent(20.3, 0, 100)).toEqual({ state: 'VALID', value: 100, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE });
  });

  it('keeps over-range as a GOOD reading at rangeMax so high alarms still fire', () => {
    expect(convertCurrent(20.8, 0, 100)).toEqual({ state: 'OVER_RANGE', value: 100, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE });
  });

  it('never turns a current below the valid band into a value', () => {
    for (let mA = 0; mA < 3.8; mA = Math.round((mA + 0.01) * 100) / 100) {
      const r = convertCurrent(mA, 0, 100);
      expect(r.value).toBeNull();
      expect(r.quality).not.toBe(Quality.GOOD);
    }
  });

  it('maps inhibit and maintenance to INHIBITED, and faults to BAD', () => {
    const bands: FaultBand[] = [
      { band: 'beam_block', maLow: 1.0, maHigh: 1.4 },
      { band: 'inhibit', maLow: 2.0, maHigh: 2.4 },
      { band: 'maintenance', maLow: 2.5, maHigh: 2.9 },
      { band: 'valid', maLow: 3.8, maHigh: 20.5 },
    ];
    expect(convertCurrent(2.2, 0, 100, bands)).toEqual({ state: 'INHIBIT', value: null, quality: Quality.INHIBITED, flags: 0 });
    expect(convertCurrent(2.7, 0, 100, bands)).toEqual({ state: 'MAINTENANCE', value: null, quality: Quality.INHIBITED, flags: 0 });
    expect(convertCurrent(1.2, 0, 100, bands)).toEqual({ state: 'BEAM_BLOCK', value: null, quality: Quality.BAD, flags: 0 });
    expect(convertCurrent(3.7, 0, 100)).toEqual({ state: 'UNDER_RANGE', value: null, quality: Quality.BAD, flags: 0 });
    expect(convertCurrent(1, 0, 100)).toEqual({ state: 'FAULT', value: null, quality: Quality.BAD, flags: 0 });
  });
});

describe('validateBands', () => {
  it('accepts the NAMUR defaults', () => {
    expect(validateBands(NAMUR_NE43)).toEqual([]);
  });

  it('rejects inverted or non-finite bands', () => {
    expect(validateBands([{ band: 'valid', maLow: 3.8, maHigh: 20.5 }, { band: 'fault', maLow: 3, maHigh: 2 }])).toContain(
      'band fault: maHigh must be greater than maLow',
    );
    expect(validateBands([{ band: 'valid', maLow: 3.8, maHigh: 20.5 }, { band: 'fault', maLow: Number.NaN, maHigh: 2 }])).toHaveLength(1);
  });

  it('requires exactly one valid band', () => {
    expect(validateBands([{ band: 'fault', maLow: 0, maHigh: 3.6 }])).toEqual(['exactly one valid band is required, found 0']);
    expect(
      validateBands([
        { band: 'valid', maLow: 3.8, maHigh: 20.5 },
        { band: 'valid', maLow: 3.8, maHigh: 20.5 },
      ]),
    ).toEqual(['exactly one valid band is required, found 2']);
  });

  it('requires the valid band to cover 4-20 mA', () => {
    expect(validateBands([{ band: 'valid', maLow: 4.5, maHigh: 20.5 }])).toEqual(['valid band must include 4 mA to 20 mA']);
    expect(validateBands([{ band: 'valid', maLow: 3.8, maHigh: 19 }])).toEqual(['valid band must include 4 mA to 20 mA']);
  });

  it('rejects special bands inside the measuring range', () => {
    const errors = validateBands([
      { band: 'valid', maLow: 3.8, maHigh: 20.5 },
      { band: 'inhibit', maLow: 3.0, maHigh: 4.5 },
      { band: 'under_range', maLow: 3.6, maHigh: 3.8 },
      { band: 'fault', maLow: 21, maHigh: 25 },
      { band: 'beam_block', maLow: 3.8, maHigh: 3.9 },
    ]);
    expect(errors).toEqual(['band inhibit 3-4.5 mA overlaps the 4-20 mA measuring range']);
  });
});
