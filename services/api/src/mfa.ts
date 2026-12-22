import { createHash, randomBytes, randomInt } from 'crypto';
import { base32Encode } from './totp.js';

/*
 * MFA enrolment helpers (SDD 10.3). An administrator issues a one-time setup
 * code when MFA is required for a user who has no authenticator linked. The
 * user needs that code, as well as the password, to link one.
 */

/** How long a setup code stays valid after it is issued. */
export const SETUP_CODE_TTL_MS = 72 * 3_600_000;

/** No 0/O or 1/I, so the code survives being read out or written down. */
const SETUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SETUP_LENGTH = 12; // 60 bits

/** A new setup code, shown as XXXX-XXXX-XXXX, and the hash to store. */
export function newSetupCode(): { code: string; hash: Buffer } {
  let raw = '';
  for (let i = 0; i < SETUP_LENGTH; i++) raw += SETUP_ALPHABET[randomInt(SETUP_ALPHABET.length)];
  return { code: (raw.match(/.{4}/g) as string[]).join('-'), hash: hashSetupCode(raw) };
}

/** Case, spaces and dashes do not matter when the user types the code. */
export function normalizeSetupCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '');
}

export function hashSetupCode(input: string): Buffer {
  return createHash('sha256').update(normalizeSetupCode(input)).digest();
}

/** A new 160-bit TOTP secret, the size RFC 4226 recommends for HMAC-SHA1. */
export const newTotpSecret = (): Buffer => randomBytes(20);

/**
 * The otpauth URI that authenticator apps read from the QR code.
 * Format: https://github.com/google/google-authenticator/wiki/Key-Uri-Format
 */
export function otpauthUri(issuer: string, account: string, secret: Buffer): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
