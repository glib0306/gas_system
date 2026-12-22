import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { MqttClient } from 'mqtt';
import type { Pool } from 'mysql2/promise';
import { connectAsync, createIgpmsPool, endAsync, Quality, toSqlDateTime } from '@igpms/shared';
import { WebSocket } from 'ws';
import { Bus, hashPassword, startApi, WS_PATH, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { seedSite, seedUsers } from '../support/seed.js';

/**
 * WebSocket events for sensors, links, plant, AI, maintenance and service
 * health (SDD 7.4) through a real broker, API and MySQL 8.4.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'live events test password 1';
const BASE = 'igpms/v1/S01';

type Msg = { type: string; [k: string]: any };

(enabled ? describe : describe.skip)('live WebSocket events', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  let mq: MqttClient;

  const waitFor = async (pred: () => boolean, ms = 4000) => {
    for (let i = 0; i < ms / 20 && !pred(); i++) await new Promise((r) => setTimeout(r, 20));
    return pred();
  };
  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    expect((await c.login(username, PW)).status).toBe(200);
    return c;
  };
  const socket = async (c: ApiClient, channels: string[]) => {
    const ws = new WebSocket(`${api.url.replace('http', 'ws')}${WS_PATH}`, { headers: { cookie: c.cookie ?? '' } });
    const messages: Msg[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString()) as Msg));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ op: 'subscribe', channels }));
    expect(await waitFor(() => messages.some((m) => m.type === 'subscribed' || m.type === 'error'))).toBe(true);
    return { ws, messages, of: (type: string) => messages.filter((m) => m.type === type) };
  };
  const pub = (topic: string, body: unknown) => mq.publish(`${BASE}/${topic}`, JSON.stringify(body), { qos: 1 });
  const sample = (channelId: number, quality: number, value: number | null) => ({
    channelId,
    ts: Date.now(),
    value,
    quality,
    flags: 0,
    recvTs: Date.now(),
    source: 'live',
  });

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
    // Gateway GW1 feeds device 1; channel 102 is the fan run signal of ventilation system 1 in zone A01.
    await pool.query("INSERT INTO gateways (id, tag, zone_id, cert_fingerprint) VALUES (1, 'S01-A01-GW-001', 1, ?)", ['a'.repeat(64)]);
    await pool.query('UPDATE devices SET gateway_id = 1 WHERE id = 1');
    await pool.query(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, unit, range_min, range_max, source, source_address, stale_timeout_ms)
       VALUES (102, 1, 'RUN', 'S01-A01-GD-001.RUN', 'status', '-', 0, 1, 'gateway', 'DI1', 600000)`,
    );
    await pool.query("INSERT INTO ventilation_systems (id, tag, name, zone_id, fan_run_channel_id) VALUES (1, 'S01-A01-FN-001', 'Process area fan', 1, 102)");
    await pool.query('INSERT INTO channel_last_value (channel_id, ts, value, quality) VALUES (102, ?, 1, 0)', [toSqlDateTime(Date.now())]);
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    mq = await connectAsync(broker.url, { clientId: `live-test-${Date.now()}` });
    api = await startApi({ pool, bus, port: 0, live: { plantPollMs: 150, maintenancePollMs: 150, healthCheckMs: 100, heartbeatTimeoutMs: 500 } });
  });
  afterEach(async () => {
    await api?.close();
    if (mq !== undefined) await endAsync(mq);
    await bus?.close();
    await broker?.close();
  });

  it('refuses topics the user may not see', async () => {
    const wk = await socket(await as('wk'), ['ai']);
    expect(wk.messages).toContainEqual(expect.objectContaining({ type: 'error', code: 'FORBIDDEN', channel: 'ai' }));
    wk.ws.close();
  });

  it('sends sensor quality, link, plant, AI, maintenance and service health changes', async () => {
    const op = await as('op');
    const s = await socket(op, ['sensors', 'plant', 'ai', 'maintenance', 'system']);
    expect(s.of('subscribed')[0]?.topics).toEqual(['ai', 'maintenance', 'plant', 'sensors', 'system']);
    // Let the plant and maintenance polls prime and the channel map load.
    await new Promise((r) => setTimeout(r, 600));

    // Sensor quality: the first value is only remembered, a change is announced.
    pub('proc', { source: 'S01-A01-GW-001', sent: Date.now(), tIng: Date.now(), samples: [sample(101, Quality.GOOD, 2)] });
    pub('proc', { source: 'ingest', sent: Date.now(), tIng: Date.now(), samples: [sample(101, Quality.STALE, null)] });
    expect(await waitFor(() => s.of('sensor.status_changed').length === 1)).toBe(true);
    expect(s.of('sensor.status_changed')[0]).toEqual(expect.objectContaining({ channelId: 101, zoneId: 1, from: 'GOOD', to: 'STALE' }));

    // Gateway link lost and back.
    pub('gw/S01-A01-GW-001/status', { state: 'online' });
    pub('gw/S01-A01-GW-001/status', { state: 'offline' });
    expect(await waitFor(() => s.of('sensor.communication_lost').length === 1)).toBe(true);
    expect(s.of('sensor.communication_lost')[0]).toEqual(expect.objectContaining({ sourceType: 'gateway', sourceId: 1, channelIds: expect.arrayContaining([101, 102]), zoneIds: [1] }));
    pub('gw/S01-A01-GW-001/status', { state: 'online' });
    expect(await waitFor(() => s.of('sensor.communication_restored').length === 1)).toBe(true);

    // Fan stops.
    await pool.query('UPDATE channel_last_value SET value = 0, ts = ? WHERE channel_id = 102', [toSqlDateTime(Date.now())]);
    expect(await waitFor(() => s.of('ventilation.status_changed').length === 1)).toBe(true);
    expect(s.of('ventilation.status_changed')[0]).toEqual(expect.objectContaining({ from: 'running', to: 'stopped', ventilation: expect.objectContaining({ id: 1, tag: 'S01-A01-FN-001' }) }));

    // AI finding from an active model.
    pub('ai', {
      type: 'ai_predictions',
      site: 'S01',
      ts: '2026-12-22T10:00:00Z',
      advisory: true,
      predictions: [{ deploymentId: 1, model: 'zscore 1', channelId: 101, tag: 'S01-A01-GD-001.PV', zoneId: 1, outcome: 'anomaly', score: 6.1, confidence: 0.9, explanation: 'far above baseline' }],
    });
    expect(await waitFor(() => s.of('ai.anomaly_detected').length === 1)).toBe(true);
    expect(s.of('ai.anomaly_detected')[0]?.prediction).toEqual(expect.objectContaining({ channelId: 101, outcome: 'anomaly', ts: '2026-12-22T10:00:00Z' }));

    // A task falls due.
    const today = new Date().toISOString().slice(0, 10);
    await pool.query("INSERT INTO maintenance_tasks (device_id, task_type, title, due_date) VALUES (1, 'inspection', 'Check housing', ?)", [today]);
    expect(await waitFor(() => s.of('maintenance.due').length === 1)).toBe(true);
    expect(s.of('maintenance.due')[0]?.task).toEqual(expect.objectContaining({ title: 'Check housing', zoneId: 1, overdue: false }));

    // A service stops sending heartbeats, then comes back.
    pub('sys', { service: 'ingest', instance: 'app-1', ts: new Date().toISOString() });
    expect(await waitFor(() => s.of('system.health_changed').length === 1)).toBe(true);
    expect(s.of('system.health_changed')[0]).toEqual(expect.objectContaining({ service: 'ingest', state: 'down' }));
    const svc = await op.req('GET', '/system/services');
    expect(svc.body.services).toEqual([expect.objectContaining({ service: 'ingest', state: 'down' })]);
    pub('sys', { service: 'ingest', instance: 'app-1', ts: new Date().toISOString() });
    expect(await waitFor(() => s.of('system.health_changed').length === 2)).toBe(true);
    expect(s.of('system.health_changed')[1]).toEqual(expect.objectContaining({ service: 'ingest', state: 'up' }));

    // Nothing was announced twice.
    expect(s.of('ventilation.status_changed')).toHaveLength(1);
    expect(s.of('maintenance.due')).toHaveLength(1);
    s.ws.close();
  });
});
