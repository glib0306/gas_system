import { describe, expect, it } from '@jest/globals';
import { parseBody } from '../src/crud.js';
import { DEVICE_SPECS, FACILITY_SPECS, fingerprint, peerFingerprint, validateBands } from '../src/sites.js';

const NAMUR = [
  { band: 'fault', maLow: 0, maHigh: 3.6, source: 'namur_ne43' },
  { band: 'under_range', maLow: 3.6, maHigh: 3.8, source: 'namur_ne43' },
  { band: 'valid', maLow: 3.8, maHigh: 20.5, source: 'namur_ne43' },
  { band: 'over_range', maLow: 20.5, maHigh: 21, source: 'namur_ne43' },
  { band: 'fault', maLow: 21, maHigh: 25, source: 'namur_ne43' },
];

describe('validateBands', () => {
  it('accepts the NAMUR NE 43 set in any order and sorts it by current', () => {
    expect(validateBands([...NAMUR].reverse()).map((b) => b.maLow)).toEqual([0, 3.6, 3.8, 20.5, 21]);
  });
  it('refuses overlaps, a missing or second valid band, and currents outside 0 to 25 mA', () => {
    expect(() => validateBands([...NAMUR, { band: 'inhibit', maLow: 1, maHigh: 2, source: 'datasheet' }])).toThrow(/overlaps/);
    expect(() => validateBands(NAMUR.filter((b) => b.band !== 'valid'))).toThrow(/exactly one valid/);
    expect(() => validateBands([...NAMUR.slice(0, 4), { band: 'valid', maLow: 21, maHigh: 22, source: 'datasheet' }])).toThrow(/exactly one valid/);
    expect(() => validateBands([{ band: 'valid', maLow: 4, maHigh: 26, source: 'datasheet' }])).toThrow(/0 to 25/);
    expect(() => validateBands([{ band: 'valid', maLow: 4.001, maHigh: 20, source: 'datasheet' }])).toThrow(/2 decimals/);
    expect(() => validateBands([{ band: 'valid', maLow: 20, maHigh: 4, source: 'datasheet' }])).toThrow(/above/);
    expect(() => validateBands([])).toThrow();
  });
});

describe('fingerprint', () => {
  it('takes hex with or without colons and stores it lowercase', () => {
    const hex = 'AB'.repeat(32);
    expect(fingerprint(hex.match(/../g)?.join(':'))).toBe('ab'.repeat(32));
    expect(() => fingerprint('abc')).toThrow(/64 hex/);
  });
});

describe('parseBody', () => {
  const facilities = FACILITY_SPECS[0] as Parameters<typeof parseBody>[0];
  const devices = DEVICE_SPECS[1] as Parameters<typeof parseBody>[0];
  it('needs every required field on create and maps keys to columns', () => {
    expect(() => parseBody(facilities, { code: 'S03', name: 'Site 3' }, true)).toThrow(/classification is required/);
    expect(parseBody(facilities, { code: 'S03', name: ' Site 3 ', classification: 'factory', responsibleUserId: null, reason: 'new site' }, true)).toEqual({
      code: 'S03',
      name: 'Site 3',
      classification: 'factory',
      responsible_user_id: null,
    });
  });
  it('refuses unknown fields, changes to fixed fields and bad values', () => {
    expect(() => parseBody(facilities, { colour: 'red' }, false)).toThrow(/unknown field colour/);
    expect(() => parseBody(facilities, { code: 'S04' }, false)).toThrow(/cannot be changed/);
    expect(() => parseBody(facilities, { timezone: 'Mars' }, false)).toThrow(/format/);
    expect(() => parseBody(devices, { status: 'lost' }, false)).toThrow(/one of/);
    expect(() => parseBody(devices, { installedAt: '2026-13-45' }, false)).toThrow(/date/);
    expect(() => parseBody(devices, { mapX: 2 }, false)).toThrow(/between/);
    expect(parseBody(devices, { manufacturer: '', mapX: 0.5 }, false)).toEqual({ manufacturer: null, map_x: 0.5 });
  });
});

describe('peerFingerprint', () => {
  const raw = Buffer.from('certificate bytes');
  it('hashes an authorized client certificate', () => {
    const fp = peerFingerprint({ authorized: true, getPeerCertificate: () => ({ raw }) });
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });
  it('ignores sockets without an authorized certificate', () => {
    expect(peerFingerprint({ authorized: false, getPeerCertificate: () => ({ raw }) })).toBeUndefined();
    expect(peerFingerprint({})).toBeUndefined();
    expect(peerFingerprint({ authorized: true, getPeerCertificate: () => ({}) })).toBeUndefined();
  });
});
