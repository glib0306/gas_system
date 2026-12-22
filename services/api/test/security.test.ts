import { randomBytes } from 'crypto';
import { describe, expect, it } from '@jest/globals';
import { auditHash, canonicalJson, type AuditRecord } from '@igpms/shared';
import { alarmEventType, parseCookies, parseTime, selectTier } from '../src/index.js';
import { hashPassword, passwordProblem, verifyPassword } from '../src/passwords.js';
import { base32Decode, base32Encode, open, seal, totp, verifyTotp } from '../src/totp.js';

describe('passwords', () => {
  it('hashes to a PHC string and verifies', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('correct horse batterY', h)).toBe(false);
  });

  it('uses a fresh salt each time', async () => {
    expect(await hashPassword('same password here')).not.toBe(await hashPassword('same password here'));
  });

  it('never verifies a malformed hash', async () => {
    expect(await verifyPassword('x', '')).toBe(false);
    expect(await verifyPassword('x', '$argon2i$v=19$m=65536,t=3,p=1$abc$def')).toBe(false);
  });

  it('honours the parameters stored in the hash', async () => {
    const h = await hashPassword('cheaper params ok', { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
    expect(h).toContain('m=8192,t=1,p=1');
    expect(await verifyPassword('cheaper params ok', h)).toBe(true);
  });

  it('enforces the minimum length', () => {
    expect(passwordProblem('short')).toMatch(/12/);
    expect(passwordProblem('twelve chars')).toBeUndefined();
  });
});

describe('TOTP', () => {
  const secret = Buffer.from('12345678901234567890');

  it('matches the RFC 6238 SHA1 test vectors (6 digits)', () => {
    expect(totp(secret, 59_000)).toBe('287082');
    expect(totp(secret, 1_111_111_109_000)).toBe('081804');
    expect(totp(secret, 1_234_567_890_000)).toBe('005924');
    expect(totp(secret, 20_000_000_000_000)).toBe('353130');
  });

  it('accepts one step of drift either way, not two', () => {
    const t = 1_234_567_890_000;
    expect(verifyTotp(secret, totp(secret, t - 30_000), t)).toBe(true);
    expect(verifyTotp(secret, totp(secret, t + 30_000), t)).toBe(true);
    expect(verifyTotp(secret, totp(secret, t - 60_000), t)).toBe(false);
    expect(verifyTotp(secret, '12345', t)).toBe(false);
    expect(verifyTotp(secret, 'abcdef', t)).toBe(false);
  });

  it('round-trips base32', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    expect(base32Decode('mzxw6ytboi======').toString()).toBe('foobar');
    const r = randomBytes(20);
    expect(base32Decode(base32Encode(r)).equals(r)).toBe(true);
    expect(() => base32Decode('M1')).toThrow('invalid base32');
  });

  it('seals secrets so tampering or a wrong key fails', () => {
    const key = randomBytes(32);
    const sealed = seal(key, secret);
    expect(open(key, sealed).equals(secret)).toBe(true);
    const bad = Buffer.from(sealed);
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 1;
    expect(() => open(key, bad)).toThrow();
    expect(() => open(randomBytes(32), sealed)).toThrow();
  });
});

describe('audit hashing', () => {
  it('canonical JSON sorts keys at every level and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null }, u: undefined })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson(undefined)).toBe('null');
  });

  it('changes the hash when any field or the previous hash changes', () => {
    const rec: AuditRecord = {
      id: 1,
      ts: '2026-12-19 08:00:00.000',
      user_id: 3,
      device_identity: '10.0.0.5',
      action: 'alarm.ack',
      entity: 'alarm',
      entity_id: '7',
      before_json: { state: 'UNACK_ACTIVE' },
      after_json: { state: 'ACK_ACTIVE' },
      reason: null,
      authorization_json: null,
      related_alarm_id: 7,
      related_incident_id: null,
      request_id: 'r1',
    };
    const zero = Buffer.alloc(32);
    const h = auditHash(zero, rec);
    expect(auditHash(zero, { ...rec, after_json: { state: 'ACK_ACTIVE' } }).equals(h)).toBe(true);
    expect(auditHash(zero, { ...rec, user_id: 4 }).equals(h)).toBe(false);
    expect(auditHash(Buffer.alloc(32, 1), rec).equals(h)).toBe(false);
  });
});

describe('API helpers', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const H = 3_600_000;
  const D = 24 * H;

  it('selects the history tier by span and age', () => {
    expect(selectTier(now - 6 * H, now, now)).toBe('raw');
    expect(selectTier(now - 6 * H - 1, now, now)).toBe('1m');
    expect(selectTier(now - 31 * D, now - 31 * D + H, now)).toBe('1m');
    expect(selectTier(now - 7 * D, now, now)).toBe('1m');
    expect(selectTier(now - 8 * D, now, now)).toBe('15m');
    expect(selectTier(now - 400 * D, now - 400 * D + H, now)).toBe('15m');
  });

  it('parses times as epoch ms or zoned ISO only', () => {
    expect(parseTime('1766145600000', 'from')).toBe(1_766_145_600_000);
    expect(parseTime(5, 'from')).toBe(5);
    expect(parseTime('2026-12-19T12:00:00Z', 'from')).toBe(now);
    expect(parseTime('2026-12-19T21:00:00+09:00', 'from')).toBe(now);
    expect(() => parseTime('2026-12-19T12:00:00', 'from')).toThrow(/time zone/);
    expect(() => parseTime(undefined, 'from')).toThrow();
  });

  it('parses cookies', () => {
    expect(parseCookies('a=1; igpms_sid=abc%3D; b=')).toEqual({ a: '1', igpms_sid: 'abc=', b: '' });
    expect(parseCookies(undefined)).toEqual({});
  });

  it('names alarm events for clients', () => {
    expect(alarmEventType('NORMAL', 'UNACK_ACTIVE', 'condition')).toBe('alarm.created');
    expect(alarmEventType('UNACK_ACTIVE', 'ACK_ACTIVE', 'ack')).toBe('alarm.acknowledged');
    expect(alarmEventType('UNACK_RTN', 'NORMAL', 'ack')).toBe('alarm.acknowledged');
    expect(alarmEventType('ACK_ACTIVE', 'NORMAL', 'condition')).toBe('alarm.resolved');
    expect(alarmEventType('ACK_ACTIVE', 'SHELVED', 'shelve')).toBe('alarm.state_changed');
  });
});
