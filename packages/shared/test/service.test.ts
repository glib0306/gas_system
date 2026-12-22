import { promises as fsp } from 'fs';

const { mkdtemp, rmdir, writeFile } = fsp;
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { ConfigError, Env, commonConfig } from '../src/service.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'igpms-env-'));
  await writeFile(join(dir, 'db.url'), 'mysql://igpms_api:s3cret@db1:3306/igpms_db\n');
  await writeFile(join(dir, 'ca.pem'), 'CA');
});
afterAll(async () => {
  await rmdir(dir, { recursive: true });
});

const problems = (fn: () => void): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
};

describe('Env', () => {
  it('reads strings, integers and booleans with defaults', () => {
    const env = new Env({ A: ' x ', N: '42', B: 'yes', EMPTY: '  ' });
    expect(env.str('A')).toBe('x');
    expect(env.str('EMPTY', 'def')).toBe('def');
    expect(env.optional('MISSING')).toBeUndefined();
    expect(env.int('N', 1)).toBe(42);
    expect(env.int('MISSING', 7)).toBe(7);
    expect(env.bool('B')).toBe(true);
    expect(env.bool('MISSING')).toBe(false);
    expect(new Env({ B: 'off' }).bool('B', true)).toBe(true);
    env.done();
  });

  it('collects every problem before failing', () => {
    const env = new Env({ N: '3.5', M: '99', B: 'maybe' });
    env.str('REQ');
    env.int('N', 1);
    env.int('M', 1, 0, 10);
    env.bool('B');
    env.file('F');
    env.problem('custom');
    expect(problems(() => env.done())).toEqual([
      'REQ is required',
      'N must be an integer from 0 to 9007199254740991',
      'M must be an integer from 0 to 10',
      'B must be true or false',
      'F is required',
      'custom',
    ]);
  });

  it('reads files and prefers NAME_FILE for secrets', () => {
    const env = new Env({ DB_FILE: join(dir, 'db.url'), DB: 'ignored', OTHER: 'plain', CA: join(dir, 'ca.pem'), BAD: join(dir, 'nope') });
    expect(env.secret('DB')).toBe('mysql://igpms_api:s3cret@db1:3306/igpms_db');
    expect(env.secret('OTHER')).toBe('plain');
    expect(env.secret('NONE', false)).toBeUndefined();
    expect(env.file('CA')?.toString()).toBe('CA');
    expect(env.file('NONE', false)).toBeUndefined();
    env.file('BAD');
    env.secret('NONE');
    expect(problems(() => env.done())).toEqual([expect.stringMatching(/^BAD: cannot read .*nope \(ENOENT\)$/), 'NONE_FILE or NONE is required']);
  });
});

describe('commonConfig', () => {
  it('requires client certificates for mqtts', () => {
    const env = new Env({ IGPMS_SITE: 'S01', IGPMS_DB_URL: 'mysql://x@h/db' });
    const c = commonConfig(env);
    expect(c.mqttUrl).toBe('mqtts://127.0.0.1:8883');
    expect(problems(() => env.done())).toEqual(['IGPMS_MQTT_CA_FILE is required', 'IGPMS_MQTT_CERT_FILE is required', 'IGPMS_MQTT_KEY_FILE is required']);
  });

  it('builds TLS options from the files', () => {
    const ca = join(dir, 'ca.pem');
    const env = new Env({ IGPMS_SITE: 'S01', IGPMS_DB_URL_FILE: join(dir, 'db.url'), IGPMS_MQTT_CA_FILE: ca, IGPMS_MQTT_CERT_FILE: ca, IGPMS_MQTT_KEY_FILE: ca, IGPMS_DB_CA_FILE: ca });
    const c = commonConfig(env);
    env.done();
    expect(c.mqttOptions).toMatchObject({ rejectUnauthorized: true });
    expect(c.mqttOptions.ca?.toString()).toBe('CA');
    expect(c.dbUrl).toBe('mysql://igpms_api:s3cret@db1:3306/igpms_db');
    expect(c.dbCa?.toString()).toBe('CA');
  });

  it('allows plain MQTT without certificates, skips the database when not needed, and checks the site code', () => {
    const env = new Env({ IGPMS_SITE: 'S 01!', IGPMS_MQTT_URL: 'mqtt://127.0.0.1:1883' });
    const c = commonConfig(env, { db: false });
    expect(c.mqttOptions).toEqual({});
    expect(c.dbUrl).toBe('');
    expect(problems(() => env.done())).toEqual(['IGPMS_SITE must be 1-16 letters, digits, _ or -']);
  });
});
