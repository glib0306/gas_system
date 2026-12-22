import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool } from 'mysql2/promise';
import { createIgpmsPool, toSqlDateTime } from '@igpms/shared';
import { Bus, hashPassword, startApi, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { seedSite, seedUsers } from '../support/seed.js';

/**
 * Safety systems and ventilation, read only (SDD 7.2), against real MySQL 8.4.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'plant test password 1';

(enabled ? describe : describe.skip)('safety systems and ventilation API', () => {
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
        [1, 'op', 'operator', false],
        [2, 'wk', 'worker', false],
      ],
      randomBytes(32),
      randomBytes(20),
    );
    await seedSite(pool);
    const now = Date.now();
    await pool.query(
      `INSERT INTO safety_systems (id, tag, name, protocol, endpoint, poll_ms, status, last_seen_at) VALUES
         (1, 'S01-FG-001', 'Fire and gas panel', 'opcua', 'opc.tcp://fg1:4840', 500, 'healthy', ?),
         (2, 'S01-FG-002', 'Old panel', 'modbus_tcp', 'fg2:502', 500, 'healthy', ?)`,
      [toSqlDateTime(now - 1000), toSqlDateTime(now - 60_000)],
    );
    await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, status) VALUES (2,'S01-A01-FN-001','FN',1,'active')`);
    await pool.query(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, unit, range_min, range_max, source, source_address) VALUES
         (201,2,'RUN','S01-A01-FN-001.RUN','status','state',0,1,'gateway','DI1'),
         (202,2,'FLT','S01-A01-FN-001.FLT','status','state',0,1,'gateway','DI2'),
         (203,2,'FLOW','S01-A01-FN-001.FLOW','environmental','m3/h',0,5000,'gateway','AI2')`,
    );
    await pool.query(
      `INSERT INTO channel_last_value (channel_id, ts, value, quality) VALUES (201, ?, 1, 0), (202, ?, 0, 0), (203, ?, 600, 0)`,
      [toSqlDateTime(now - 500), toSqlDateTime(now - 500), toSqlDateTime(now - 500)],
    );
    await pool.query(
      `INSERT INTO ventilation_systems (id, tag, name, zone_id, fan_run_channel_id, fan_fault_channel_id, airflow_channel_id, design_airflow, design_airflow_unit) VALUES
         (1, 'S01-A01-VS-001', 'Process area extract', 1, 201, 202, 203, 1000, 'm3/h'),
         (2, 'S01-A02-VS-001', 'Tank farm extract', 2, NULL, NULL, NULL, NULL, NULL)`,
    );
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0 });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('lists safety systems and marks one the poller has not reported for a while', async () => {
    const op = await as('op');
    const r = await op.req('GET', '/safety-systems');
    expect(r.status).toBe(200);
    expect(r.body.safetySystems.map((s: { tag: string; stale: boolean; status: string }) => [s.tag, s.status, s.stale])).toEqual([
      ['S01-FG-001', 'healthy', false],
      ['S01-FG-002', 'healthy', true],
    ]);
    expect((await (await as('wk')).req('GET', '/safety-systems')).status).toBe(403);
    // Read only: no write methods exist.
    expect((await op.req('POST', '/safety-systems', {})).status).toBe(404);
  });

  it('derives ventilation status from the linked channels', async () => {
    const op = await as('op');
    const r = await op.req('GET', '/ventilation');
    expect(r.body.ventilation.map((v: { tag: string; status: string }) => [v.tag, v.status])).toEqual([
      ['S01-A01-VS-001', 'low_airflow'],
      ['S01-A02-VS-001', 'unknown'],
    ]);
    expect(r.body.ventilation[0].airflow).toMatchObject({ value: 600, unit: 'm3/h', quality: 'GOOD' });
    await pool.query('UPDATE channel_last_value SET value = 1 WHERE channel_id = 202');
    expect((await op.req('GET', '/ventilation?zoneId=1')).body.ventilation.map((v: { status: string }) => v.status)).toEqual(['fault']);
    expect((await op.req('GET', '/ventilation?zoneId=x')).status).toBe(400);
  });
});
