import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool, toSqlDateTime } from '@igpms/shared';
import { Bus, hashPassword, startApi, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { seedSite, seedUsers } from '../support/seed.js';

/**
 * Workers, training and exposure (SRS FR-013) against real MySQL 8.4.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'personnel test password 1';
const MIN = 60_000;
const DAY_START = Date.parse('2026-12-01T00:00:00Z');

(enabled ? describe : describe.skip)('personnel and exposure API', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;

  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    expect((await c.login(username, PW)).status).toBe(200);
    return c;
  };

  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
    pwHash = await hashPassword(PW, { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    await seedUsers(
      pool,
      pwHash,
      [
        [1, 'mgr', 'safety_mgr', false],
        [2, 'env', 'env_officer', false],
        [3, 'eo', 'emergency_officer', false],
        [4, 'wk', 'worker', false],
        [5, 'op', 'operator', false],
      ],
      randomBytes(32),
      randomBytes(20),
    );
    await seedSite(pool);
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0 });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('keeps worker records and training, and hides badge numbers from incident staff', async () => {
    const mgr = await as('mgr');
    const w = await mgr.req('POST', '/workers', { employeeNo: 'E100', fullName: 'Ana Field', badgeId: 'B-77', facilityId: 1, userId: 4 });
    expect(w.status).toBe(201);
    expect(w.body.badgeId).toBe('B-77');
    expect((await mgr.req('POST', '/workers', { employeeNo: 'E100', fullName: 'Copy', facilityId: 1 })).status).toBe(409);
    expect((await mgr.req('POST', '/workers', { employeeNo: 'E101', fullName: 'Nobody', facilityId: 9 })).status).toBe(400);
    const t = await mgr.req('POST', `/workers/${w.body.id as number}/training`, { course: 'H2S awareness', completedOn: '2025-01-10', expiresOn: '2026-01-10' });
    expect(t.status).toBe(201);
    expect(t.body.expired).toBe(true);
    expect((await mgr.req('POST', `/workers/${w.body.id as number}/training`, { course: 'SCBA', completedOn: '2026-01-10', expiresOn: '2025-01-10' })).status).toBe(400);
    expect((await mgr.req('PATCH', `/workers/${w.body.id as number}/training/${t.body.id as number}`, { expiresOn: '2099-01-10' })).body.expired).toBe(false);
    const eo = await as('eo');
    const seen = await eo.req('GET', `/workers/${w.body.id as number}`);
    expect(seen.body).not.toHaveProperty('badgeId');
    expect(seen.body.training).toHaveLength(1);
    expect((await eo.req('PATCH', `/workers/${w.body.id as number}`, { fullName: 'Changed' })).status).toBe(403);
    expect((await (await as('wk')).req('GET', '/workers')).status).toBe(403);
    expect((await mgr.req('PATCH', `/workers/${w.body.id as number}`, { status: 'inactive' })).body.status).toBe('inactive');
    expect((await mgr.req('GET', '/workers')).body.workers).toEqual([]);
    expect((await mgr.req('GET', '/workers?status=all')).body.workers).toHaveLength(1);
  });

  it('calculates exposure from badge presence and zone readings, and shows workers only their own', async () => {
    const mgr = await as('mgr');
    const env = await as('env');
    expect((await env.req('POST', '/exposure-limits', { gasCode: 'H2S', limitType: 'TWA8', value: 1, unit: 'ppm', source: 'ACGIH TLV', sourceVersion: '2024', jurisdiction: 'US' })).status).toBe(403);
    for (const [type, value] of [
      ['TWA8', 1],
      ['STEL15', 5],
    ] as const) {
      expect((await mgr.req('POST', '/exposure-limits', { gasCode: 'H2S', limitType: type, value, unit: 'ppm', source: 'ACGIH TLV', sourceVersion: '2024', jurisdiction: 'US' })).status).toBe(201);
    }
    const ana = await mgr.req('POST', '/workers', { employeeNo: 'E1', fullName: 'Ana Field', facilityId: 1, userId: 4 });
    const ben = await mgr.req('POST', '/workers', { employeeNo: 'E2', fullName: 'Ben Tank', facilityId: 1 });
    // Ana: 2 hours in A01 from 08:00. Ben: 1 hour in A02, which has no H2S detector.
    await pool.query('INSERT INTO zone_presence (worker_id, zone_id, entered_at, exited_at, source) VALUES (?, 1, ?, ?, ?), (?, 2, ?, ?, ?)', [
      ana.body.id,
      toSqlDateTime(DAY_START + 8 * 60 * MIN),
      toSqlDateTime(DAY_START + 10 * 60 * MIN),
      'badge',
      ben.body.id,
      toSqlDateTime(DAY_START + 8 * 60 * MIN),
      toSqlDateTime(DAY_START + 9 * 60 * MIN),
      'badge',
    ]);
    // Channel 101 (H2S ppm in A01) reads 4 ppm all day, 12 ppm for 15 minutes from 09:00.
    const rows: unknown[][] = [];
    for (let m = 0; m < 24 * 60; m++) {
      const v = m >= 540 && m < 555 ? 12 : 4;
      rows.push([101, toSqlDateTime(DAY_START + m * MIN).slice(0, 19), v, v, v + 0.5, 60, 60, 0]);
    }
    await pool.query('INSERT INTO readings_1m (channel_id, ts, v_min, v_avg, v_max, n_samples, n_good, worst_quality) VALUES ?', [rows]);

    expect((await env.req('POST', '/exposure/calculate', { date: '2026-12-01', limitSource: 'OSHA PEL' })).status).toBe(400);
    const calc = await env.req('POST', '/exposure/calculate', { date: '2026-12-01', limitSource: 'ACGIH TLV' });
    expect(calc.status).toBe(200);
    // Ana: 105 min at 4 + 15 min at 12 = 600 ppm-min, / 480 = 1.25 ppm TWA8, STEL 12 ppm.
    expect(calc.body.results).toEqual([
      { workerId: ana.body.id, gas: 'H2S', twa8: 1.25, stel15Max: 12, exceeded: true },
      { workerId: ben.body.id, gas: 'H2S', twa8: 0, stel15Max: 0, exceeded: false },
    ]);
    // Calculating again replaces the results instead of adding to them.
    await env.req('POST', '/exposure/calculate', { date: '2026-12-01', limitSource: 'ACGIH TLV' });
    const [[n]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM exposure_results');
    expect(Number(n?.n)).toBe(2);

    const list = await env.req('GET', '/exposure?exceeded=1');
    expect(list.body.results).toEqual([
      expect.objectContaining({
        workerName: 'Ana Field',
        twa8: 1.25,
        method: 'zone_estimate_v1',
        limit: expect.objectContaining({ type: 'TWA8', value: 1, source: 'ACGIH TLV', version: '2024' }),
        detail: expect.objectContaining({ minutesInZones: 120, minutesWithoutData: 0, exceededLimits: ['TWA8', 'STEL15'] }),
      }),
    ]);
    expect((await env.req('GET', `/exposure?workerId=${ben.body.id as number}`)).body.results[0].detail.minutesWithoutData).toBe(60);

    const wk = await as('wk');
    expect((await wk.req('GET', '/exposure')).body.results.map((r: { workerName: string }) => r.workerName)).toEqual(['Ana Field']);
    expect((await wk.req('POST', '/exposure/calculate', { date: '2026-12-01', limitSource: 'ACGIH TLV' })).status).toBe(403);
    expect((await (await as('op')).req('GET', '/exposure')).status).toBe(403);
  });
});
