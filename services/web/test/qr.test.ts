import { createHash } from 'crypto';
import { describe, expect, it } from '@jest/globals';
import { dataCodewords, encodeQr, MAX_VERSION, qrSvgPath, rawDataModules, rsRemainder, utf8 } from '../lib/qr.js';

const URI = 'otpauth://totp/IGPMS%20S01:op1?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=IGPMS%20S01&algorithm=SHA1&digits=6&period=30';
const fingerprint = (rows: boolean[][]) =>
  createHash('sha256')
    .update(rows.map((r) => r.map((b) => (b ? '1' : '0')).join('')).join('\n'))
    .digest('hex');

describe('QR encoder', () => {
  it('has block tables that fill each version exactly', () => {
    // Error correction per block (level M) for versions 1-14, from ISO 18004 table 9.
    const ec = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24];
    const blocks = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9];
    for (let v = 1; v <= MAX_VERSION; v++) {
      expect(dataCodewords(v) + (ec[v - 1] as number) * (blocks[v - 1] as number)).toBe(Math.floor(rawDataModules(v) / 8));
    }
  });

  it('computes Reed-Solomon codewords (ISO 18004 annex I example, version 1-M)', () => {
    const data = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
    expect(rsRemainder(data, 10)).toEqual([0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
  });

  // Fingerprints from the Python qrcode 7.4.2 reference encoder, same text, version 8, level M.
  it('matches a reference encoder module for module', () => {
    expect(fingerprint(encodeQr(URI, { mask: 3 }).modules)).toBe('6d317126239f42d3014e181b3a85fb6aed3437204608c1744431189d09f53c4d');
    expect(fingerprint(encodeQr(URI, { mask: 6 }).modules)).toBe('c801b7bfe10186dc456090ecee91d451a3f303ded4042422f7c7c4af316ff20f');
  });

  it('picks the smallest version and a mask, and refuses text that does not fit', () => {
    const q = encodeQr(URI);
    expect(q.version).toBe(8);
    expect(q.size).toBe(49);
    expect(q.mask).toBeGreaterThanOrEqual(0);
    expect(q.mask).toBeLessThan(8);
    expect(encodeQr('a'.repeat(14)).version).toBe(1);
    expect(encodeQr('a'.repeat(15)).version).toBe(2);
    expect(encodeQr('a'.repeat(362)).version).toBe(14);
    expect(() => encodeQr('a'.repeat(363))).toThrow('too long');
  });

  it('encodes text as UTF-8', () => {
    for (const t of ['op.one', 'Zoë Müller', '東京', 'gas 🔥 alarm']) expect(utf8(t)).toEqual([...Buffer.from(t, 'utf8')]);
  });

  it('draws one square per dark module inside the quiet zone', () => {
    const q = encodeQr('hello');
    const dark = q.modules.flat().filter(Boolean).length;
    const path = qrSvgPath(q);
    expect(path.match(/M/g)).toHaveLength(dark);
    expect(path.startsWith('M4 4h1v1h-1z')).toBe(true); // finder corner
  });
});
