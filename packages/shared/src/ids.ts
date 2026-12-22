import { randomBytes } from 'crypto';

/*
 * Node 12 has neither crypto.randomUUID (added in 14.17) nor the base64url
 * Buffer encoding (added in 15.7), so both are built here.
 */

/** A random RFC 4122 version 4 UUID. */
export function randomUUID(): string {
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Unpadded base64url (RFC 4648 section 5), the same as Buffer's 'base64url' encoding in newer Node. */
export function toBase64Url(b: Buffer): string {
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
