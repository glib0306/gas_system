import { mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import fetch from 'node-fetch';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { Pool } from 'mysql2/promise';

import { createApp } from '../src/app.js';

// Static web client serving. The routes tested here never touch the database.
describe('web root', () => {
  let dir: string;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'igpms-web-'));
    mkdirSync(join(dir, '_next', 'static'), { recursive: true });
    mkdirSync(join(dir, 'alarms'));
    writeFileSync(join(dir, 'index.html'), '<title>home</title>');
    writeFileSync(join(dir, 'alarms', 'index.html'), '<title>alarms</title>');
    writeFileSync(join(dir, '404.html'), '<title>missing</title>');
    writeFileSync(join(dir, '_next', 'static', 'a-1234.js'), 'void 0;');
    const app = createApp({ pool: {} as Pool, bus: { connected: false, sendAlarmCommand: () => Promise.reject(new Error('unused')) }, webRoot: dir });
    server = await new Promise<Server>((ok) => {
      const s = app.listen(0, '127.0.0.1', () => ok(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((ok) => server.close(ok));
    rmdirSync(dir, { recursive: true });
  });

  it('serves pages with the CSP and no caching', async () => {
    const r = await fetch(`${base}/alarms/`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('alarms');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(r.headers.get('x-frame-options')).toBe('DENY');
  });

  it('lets browsers cache hashed build assets', async () => {
    const r = await fetch(`${base}/_next/static/a-1234.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('answers unknown paths with the 404 page, uncached', async () => {
    for (const p of ['/nothing/', '/_next/static/none.js']) {
      const r = await fetch(base + p);
      expect(r.status).toBe(404);
      expect(await r.text()).toContain('missing');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('keeps unknown API paths as JSON errors', async () => {
    const r = await fetch(`${base}/api/v1/nope`);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});
