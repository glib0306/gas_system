import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/** TOTP (RFC 6238, HMAC-SHA1), which works offline with any authenticator app (SDD 10.3). */
export function totp(secret: Buffer, timeMs: number, digits = 6, stepS = 30): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / 1000 / stepS)));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = (mac[mac.length - 1] as number) & 0x0f;
  const bin = mac.readUInt32BE(offset) & 0x7fffffff;
  return (bin % 10 ** digits).toString().padStart(digits, '0');
}

/**
 * The 30-second time step a code belongs to, checking the current step and one
 * either side to allow for clock drift; null when it matches none. Callers use
 * the step to refuse a code that was already accepted (RFC 6238 section 5.2).
 */
export function totpStep(secret: Buffer, code: string, timeMs: number, window = 1): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(timeMs / 30_000);
  let found: number | null = null;
  // Every step is compared, so the time taken does not show which one matched.
  for (let w = -window; w <= window; w++) {
    const expected = Buffer.from(totp(secret, (current + w) * 30_000));
    if (timingSafeEqual(expected, Buffer.from(code))) found = current + w;
  }
  return found;
}

/** Accepts the current code and one step either side, to allow for clock drift. */
export function verifyTotp(secret: Buffer, code: string, timeMs: number, window = 1): boolean {
  return totpStep(secret, code, timeMs, window) !== null;
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * AES-256-GCM for TOTP secrets in users.mfa_secret_enc. The 32-byte key is
 * held by the API service, never in the database.
 * Layout: 12-byte IV, 16-byte tag, ciphertext.
 */
export function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function open(key: Buffer, sealed: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}
