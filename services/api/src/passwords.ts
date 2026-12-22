import { randomBytes, timingSafeEqual } from 'crypto';
import { argon2id } from 'hash-wasm';

export interface Argon2Params {
  memory: number;
  passes: number;
  parallelism: number;
  tagLength: number;
}

/** Argon2id parameters from SDD 10.1: 64 MiB, 3 passes, parallelism 1. */
export const ARGON2_DEFAULTS: Readonly<Argon2Params> = { memory: 65_536, passes: 3, parallelism: 1, tagLength: 32 };

export const MIN_PASSWORD_LENGTH = 12;

// Node 12 has no built-in argon2 (crypto.argon2 arrived in Node 24), so the
// WebAssembly build in hash-wasm does the work. The output is the same RFC 9106
// argon2id tag, so stored hashes stay valid across the two.
async function derive(password: string, salt: Buffer, p: Argon2Params): Promise<Buffer> {
  const tag = await argon2id({
    password,
    salt,
    parallelism: p.parallelism,
    iterations: p.passes,
    memorySize: p.memory,
    hashLength: p.tagLength,
    outputType: 'binary',
  });
  return Buffer.from(tag.buffer, tag.byteOffset, tag.byteLength);
}

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');

/** Hashes a password into a PHC string: $argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>. */
export async function hashPassword(password: string, p: Argon2Params = ARGON2_DEFAULTS): Promise<string> {
  const salt = randomBytes(16);
  const tag = await derive(password, salt, p);
  return `$argon2id$v=19$m=${p.memory},t=${p.passes},p=${p.parallelism}$${b64(salt)}$${b64(tag)}`;
}

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** Checks a password against a stored PHC string. A malformed string never verifies. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const m = PHC.exec(encoded);
  if (m === null) return false;
  const [, memory, passes, parallelism, salt, hash] = m as unknown as [string, string, string, string, string, string];
  const expected = Buffer.from(hash, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'), {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    tagLength: expected.length,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Returns a problem with the password, or undefined if it meets the policy (SDD 10.1). */
export function passwordProblem(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) return `password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  return undefined;
}
