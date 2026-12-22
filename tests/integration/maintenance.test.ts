import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool } from '@igpms/shared';
import { Bus, hashPassword, startApi, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { seedSite, seedUsers } from '../support/seed.js';

/**
 * Maintenance tasks, calibration records and bump tests (SDD 7.2) against
 * real MySQL 8.4. DESTRUCTIVE: empties igpms_db. Runs only with
 * IGPMS_TEST_MYSQL_URL and IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'maintenance test password 1';
const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

(enabled ? describe : describe.skip)('maintenance API', () => {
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
        [2, 'tech', 'maint_eng', false],
        [3, 'aud', 'auditor', false],
      ],
      randomBytes(32),
      randomBytes(20),
    );
    await seedSite(pool);
    await pool.query('UPDATE channels SET calibration_due = ? WHERE id = 101', [day(-3)]);
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0 });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('plans tasks, shows overdue ones, and keeps finished tasks closed', async () => {
    const tech = await as('tech');
    const t1 = await tech.req('POST', '/maintenance', { deviceId: 1, taskType: 'inspection', title: 'Visual check of GD-001', dueDate: day(-1), assignedTo: 2 });
    expect(t1.status).toBe(201);
    expect(t1.body).toMatchObject({ overdue: true, assignedTo: { id: 2, displayName: 'TECH' }, deviceTag: 'S01-A01-GD-001' });
    await tech.req('POST', '/maintenance', { taskType: 'other', title: 'Order spare sensors', dueDate: day(10) });
    expect((await tech.req('GET', '/maintenance?status=overdue')).body.tasks.map((t: { id: number }) => t.id)).toEqual([t1.body.id]);
    expect((await tech.req('POST', '/maintenance', { taskType: 'polish', title: 'x', dueDate: day(1) })).status).toBe(400);
    expect((await tech.req('POST', '/maintenance', { deviceId: 99, taskType: 'repair', title: 'Fix it', dueDate: day(1) })).status).toBe(400);

    const done = await tech.req('PATCH', `/maintenance/${t1.body.id as number}`, { status: 'done', notes: 'No damage found', certificatePath: 'insp/2026/gd-001.pdf' });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'done', overdue: false, completedBy: { id: 2 } });
    expect((await tech.req('PATCH', `/maintenance/${t1.body.id as number}`, { status: 'planned' })).status).toBe(409);
    expect((await tech.req('PATCH', `/maintenance/${t1.body.id as number}`, { certificatePath: '../../etc/passwd' })).status).toBe(400);

    const aud = await as('aud');
    expect((await aud.req('GET', '/maintenance?status=all')).body.tasks).toHaveLength(2);
    expect((await aud.req('POST', '/maintenance', { taskType: 'other', title: 'x x x', dueDate: day(1) })).status).toBe(403);
    expect((await (await as('op')).req('GET', '/maintenance')).status).toBe(200);
  });

  it('records a calibration, moves the channel due date and finishes the task', async () => {
    const tech = await as('tech');
    const task = await tech.req('POST', '/maintenance', { deviceId: 1, taskType: 'calibration', title: 'Six-monthly calibration', dueDate: day(-3) });
    const base = {
      deviceId: 1,
      performedAt: new Date(Date.now() - 3_600_000).toISOString(),
      calGas: 'H2S',
      calGasConc: 25,
      calGasUnit: 'ppm',
      calGasLot: 'L-42',
      zeroBefore: 0.4,
      zeroAfter: 0,
      spanBefore: 23.1,
      spanAfter: 25,
    };
    expect((await tech.req('POST', '/calibration', { ...base, calGasExpiry: day(-10), result: 'adjusted' })).status).toBe(400);
    expect((await tech.req('POST', '/calibration', { ...base, performedAt: new Date(Date.now() + DAY).toISOString(), result: 'pass' })).status).toBe(400);

    // A failed calibration leaves the due date alone.
    const fail = await tech.req('POST', '/calibration', { ...base, result: 'fail', nextDue: day(180) });
    expect(fail.status).toBe(201);
    expect(fail.body.channelsUpdated).toEqual([]);

    const ok = await tech.req('POST', '/calibration', { ...base, calGasExpiry: day(300), result: 'adjusted', nextDue: day(180), taskId: task.body.id });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ channelsUpdated: [101], taskCompleted: task.body.id, performedBy: 'tech', source: 'manual' });
    const [[ch]] = await pool.query<RowDataPacket[]>('SELECT calibration_due FROM channels WHERE id = 101');
    expect(String(ch?.calibration_due).slice(0, 10)).toBe(day(180));
    const [hist] = await pool.query<RowDataPacket[]>("SELECT reason FROM config_history WHERE entity = 'channels'");
    expect(hist.map((h) => h.reason)).toEqual([`calibration record ${ok.body.id as number}`]);
    expect((await tech.req('GET', '/maintenance?status=done')).body.tasks.map((t: { id: number }) => t.id)).toEqual([task.body.id]);
    // The same task cannot be finished twice.
    expect((await tech.req('POST', '/calibration', { ...base, result: 'pass', taskId: task.body.id })).status).toBe(409);

    expect((await tech.req('GET', '/calibration?deviceId=1')).body.calibrations.map((c: { result: string }) => c.result)).toEqual(['adjusted', 'fail']);
    const devices = await tech.req('GET', '/maintenance/devices');
    expect(devices.body.devices).toEqual([expect.objectContaining({ deviceTag: 'S01-A01-GD-001', calibrationDue: day(180), calibrationOverdue: false })]);
  });

  it('records bump tests', async () => {
    const tech = await as('tech');
    const task = await tech.req('POST', '/maintenance', { deviceId: 1, taskType: 'bump_test', title: 'Daily bump test', dueDate: day(0) });
    const b = await tech.req('POST', '/bump-tests', { deviceId: 1, performedAt: new Date().toISOString(), gas: 'H2S', conc: 25, unit: 'ppm', result: 'pass', taskId: task.body.id });
    expect(b.status).toBe(201);
    expect(b.body.taskCompleted).toBe(task.body.id);
    expect((await tech.req('POST', '/bump-tests', { deviceId: 1, performedAt: new Date().toISOString(), gas: 'H2S', conc: 0, unit: 'ppm', result: 'pass' })).status).toBe(400);
    expect((await tech.req('GET', '/bump-tests')).body.bumpTests).toHaveLength(1);
    expect((await tech.req('GET', '/maintenance/devices')).body.devices[0].lastBumpResult).toBe('pass');
    const [aud] = await pool.query<RowDataPacket[]>('SELECT action FROM audit_log ORDER BY id');
    expect(aud.map((a) => a.action)).toEqual(['maintenance.create', 'bump_test.record']);
  });
});
