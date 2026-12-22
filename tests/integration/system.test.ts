import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool, toSqlDateTime } from '@igpms/shared';
import { Bus, hashPassword, startApi, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { seedSite, seedUsers } from '../support/seed.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * Role permission changes, backup and update records, and the report types
 * after the alarm report, against real MySQL 8.4.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'system test password 1';
const MFA_KEY = randomBytes(32);
const SECRET = Buffer.from('12345678901234567890');
const MIN = 60_000;
const DAY = 86_400_000;
const DAY_START = Date.parse('2026-12-01T00:00:00Z');

(enabled ? describe : describe.skip)('administration and reports API', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  const codes = new TotpCodes();
  // resetDatabase keeps role_permissions, so the role test's change is undone after each test.
  let rolePerms: RowDataPacket[] = [];

  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    const r = await c.login(username, PW);
    expect(r.status).toBe(200);
    if (r.body.mfaRequired === true) expect((await c.req('POST', '/auth/mfa', { code: await codes.next(username, SECRET) })).status).toBe(200);
    return c;
  };
  const roleId = async (code: string) => {
    const [[r]] = await pool.query<RowDataPacket[]>('SELECT id FROM roles WHERE code = ?', [code]);
    return Number(r?.id);
  };
  const permsOf = async (code: string) => {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id JOIN roles r ON r.id = rp.role_id WHERE r.code = ? ORDER BY p.code',
      [code],
    );
    return rows.map((r) => r.code as string);
  };

  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
    pwHash = await hashPassword(PW, { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
    [rolePerms] = await pool.query<RowDataPacket[]>('SELECT role_id, permission_id FROM role_permissions');
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    codes.reset();
    await seedUsers(
      pool,
      pwHash,
      [
        [1, 'sa', 'super_admin', true],
        [2, 'mgr', 'safety_mgr', true],
        [3, 'op', 'operator', false],
        [4, 'sys', 'sys_admin', true],
        [5, 'env', 'env_officer', false],
      ],
      MFA_KEY,
      SECRET,
    );
    await seedSite(pool);
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
  });
  afterEach(async () => {
    await pool.query('DELETE FROM role_permissions');
    await pool.query('INSERT INTO role_permissions (role_id, permission_id) VALUES ?', [rolePerms.map((r) => [r.role_id, r.permission_id])]);
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('changes role permissions only through an approved change request', async () => {
    const sa = await as('sa');
    const mgr = await as('mgr');
    const op = await as('op');
    const opRole = await roleId('operator');
    const before = await permsOf('operator');
    expect(before).toContain('report.view');
    expect((await op.req('GET', '/reports/alarms')).status).toBe(200);
    const wanted = before.filter((p) => p !== 'report.view');

    expect((await mgr.req('PUT', `/roles/${opRole}/permissions`, { permissions: wanted, reason: 'operators use shift handover reports' })).status).toBe(403);
    expect((await sa.req('PUT', `/roles/${opRole}/permissions`, { permissions: before, reason: 'no change at all' })).status).toBe(409);
    const unknown = await sa.req('PUT', `/roles/${opRole}/permissions`, { permissions: [...before, 'nope.view'], reason: 'adding a made-up one' });
    expect(unknown.body.error.code).toBe('UNSAFE_CHANGE');
    // The operator role has users without MFA, so it cannot take an MFA permission.
    const mfa = await sa.req('PUT', `/roles/${opRole}/permissions`, { permissions: [...before, 'user.manage'], reason: 'operators manage users' });
    expect(mfa.status).toBe(409);
    expect(mfa.body.error.message).toMatch(/op/);
    // Only super_admin has role.manage; taking it away would lock everyone out.
    const sup = await sa.req('PUT', `/roles/${await roleId('super_admin')}/permissions`, {
      permissions: (await permsOf('super_admin')).filter((p) => p !== 'role.manage'),
      reason: 'drop role management',
    });
    expect(sup.body.error.message).toMatch(/role\.manage/);

    const cr = await sa.req('PUT', `/roles/${opRole}/permissions`, { permissions: wanted, reason: 'operators use shift handover reports' });
    expect(cr.status).toBe(202);
    expect(cr.body.payload).toEqual(expect.objectContaining({ roleCode: 'operator', add: [], remove: ['report.view'] }));
    expect((await sa.req('PUT', `/roles/${opRole}/permissions`, { permissions: wanted, reason: 'again, the same change' })).body.error.code).toBe('PENDING');
    expect((await sa.req('POST', `/change-requests/${cr.body.id as number}/approve`, {})).status).toBe(403);
    // Nothing changes until approval.
    expect(await permsOf('operator')).toEqual(before);
    const ok = await mgr.req('POST', `/change-requests/${cr.body.id as number}/approve`, {});
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(expect.objectContaining({ entity: 'role_permissions', roleId: opRole }));
    expect(await permsOf('operator')).toEqual(wanted);
    // Permissions are read on each request, so the operator loses access at once.
    expect((await op.req('GET', '/reports/alarms')).status).toBe(403);
    const [[audit]] = await pool.query<RowDataPacket[]>("SELECT entity, after_json FROM audit_log WHERE action = 'role.permissions_update'");
    expect(audit?.entity).toBe('role');

    // A request made against an older permission set fails at approval.
    const envRole = await roleId('env_officer');
    const envPerms = await permsOf('env_officer');
    const stale = await sa.req('PUT', `/roles/${envRole}/permissions`, { permissions: [...envPerms, 'incident.manage'], reason: 'env officers run incidents' });
    await pool.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ? AND p.code = 'alarm.view'", [envRole]);
    const failed = await mgr.req('POST', `/change-requests/${stale.body.id as number}/approve`, {});
    expect(failed.status).toBe(409);
    expect(failed.body.error.message).toMatch(/changed after this request/);
    const [[st]] = await pool.query<RowDataPacket[]>('SELECT status FROM change_requests WHERE id = ?', [stale.body.id]);
    expect(st?.status).toBe('failed');
  });

  it('shows backup state, records restore tests and software updates', async () => {
    const sys = await as('sys');
    const empty = await sys.req('GET', '/system/backups');
    expect(empty.body).toEqual(expect.objectContaining({ records: [], lastFull: null, backupOverdue: true, restoreTestOverdue: true }));
    const now = Date.now();
    await pool.query(
      "INSERT INTO backup_records (kind, started_at, finished_at, status, size_bytes, location, sha256) VALUES ('full', ?, ?, 'ok', 1000, 'nas/full-1', ?), ('incremental', ?, NULL, 'failed', NULL, NULL, NULL)",
      [toSqlDateTime(now - 3 * 3_600_000), toSqlDateTime(now - 2 * 3_600_000), 'a'.repeat(64), toSqlDateTime(now - 3_600_000)],
    );
    const b = await sys.req('GET', '/system/backups');
    expect(b.body.records).toHaveLength(2);
    expect(b.body.lastFull.location).toBe('nas/full-1');
    expect(b.body.backupOverdue).toBe(false);
    expect(b.body.restoreTestOverdue).toBe(true);

    const body = {
      status: 'ok',
      startedAt: new Date(now - 30 * MIN).toISOString(),
      finishedAt: new Date(now - 10 * MIN).toISOString(),
      backupId: b.body.lastFull.id,
      notes: 'restored on the spare server, counts match',
    };
    expect((await sys.req('POST', '/system/backups/restore-tests', { ...body, finishedAt: new Date(now - 40 * MIN).toISOString() })).status).toBe(400);
    expect((await sys.req('POST', '/system/backups/restore-tests', { ...body, backupId: 999 })).status).toBe(400);
    expect((await (await as('op')).req('POST', '/system/backups/restore-tests', body)).status).toBe(403);
    const rt = await sys.req('POST', '/system/backups/restore-tests', body);
    expect(rt.status).toBe(201);
    expect(rt.body.notes).toMatch(/^recorded by sys: /);
    const after = await sys.req('GET', '/system/backups');
    expect(after.body.restoreTestOverdue).toBe(false);
    expect(after.body.lastFull.verifiedAt).not.toBeNull();

    const up = await sys.req('GET', '/system/updates');
    expect(up.body.runningVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(up.body.updates).toEqual([]);
    const upd = { version: '0.2.0', manifestSha256: 'B'.repeat(64), installedAt: new Date(now - DAY).toISOString(), hosts: 'APP-1, APP-2', result: 'installed' };
    expect((await sys.req('POST', '/system/updates', { ...upd, version: 'latest' })).status).toBe(400);
    expect((await sys.req('POST', '/system/updates', { ...upd, result: 'failed' })).status).toBe(400);
    const rec = await sys.req('POST', '/system/updates', upd);
    expect(rec.status).toBe(201);
    expect(rec.body).toEqual(expect.objectContaining({ version: '0.2.0', manifestSha256: 'b'.repeat(64), recordedBy: expect.objectContaining({ id: 4 }) }));
    expect((await sys.req('GET', '/system/updates')).body.updates).toHaveLength(1);
    const [[a]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('system.update_recorded', 'backup.restore_test_recorded')");
    expect(Number(a?.n)).toBe(2);
  });

  it('builds the monitoring, incident, calibration, maintenance and exposure reports', async () => {
    const env = await as('env');
    const op = await as('op');
    // Channel 101 has data for the first 12 hours of the day only.
    const rows: unknown[][] = [];
    for (let m = 0; m < 12 * 60; m++) rows.push([101, toSqlDateTime(DAY_START + m * MIN).slice(0, 19), 1, 2, 3, 60, 60, 0]);
    await pool.query('INSERT INTO readings_1m (channel_id, ts, v_min, v_avg, v_max, n_samples, n_good, worst_quality) VALUES ?', [rows]);
    const range = `from=${new Date(DAY_START).toISOString()}&to=${new Date(DAY_START + DAY).toISOString()}`;

    const mon = await op.req('GET', `/reports/monitoring?${range}`);
    expect(mon.status).toBe(200);
    const ch = (mon.body.sections[0].rows as unknown[][]).find((r) => r[2] === 'H2S');
    expect(mon.body.sections[0].columns[7]).toBe('Availability %');
    expect(ch?.slice(4, 9)).toEqual([1, 2, 3, 50, 100]);

    const csv = await op.req('GET', `/reports/monitoring?${range}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain('Availability %');

    await pool.query(
      "INSERT INTO incidents (id, code, title, severity, status, facility_id, opened_at, opened_by, closed_at, closed_by, summary) VALUES (1, 'INC-2026-0001', 'H2S release at A01', 'major', 'closed', 1, ?, 3, ?, 3, 'valve packing replaced')",
      [toSqlDateTime(DAY_START + 3_600_000), toSqlDateTime(DAY_START + 3 * 3_600_000)],
    );
    await pool.query('INSERT INTO incident_zones (incident_id, zone_id) VALUES (1, 1)');
    const inc = await op.req('GET', `/reports/incidents?${range}`);
    expect(inc.body.summary).toEqual(expect.arrayContaining([['Incidents opened', 1], ['Severity major', 1], ['Average hours to close', 2]]));
    expect(inc.body.sections[0].rows[0].slice(0, 6)).toEqual(['INC-2026-0001', 'H2S release at A01', 'major', 'closed', expect.any(String), 'A01']);

    await pool.query("UPDATE channels SET calibration_due = '2026-11-15' WHERE id = 101");
    await pool.query("UPDATE devices SET status = 'active' WHERE id = 1");
    await pool.query(
      "INSERT INTO calibration_records (device_id, channel_id, performed_at, performed_by, cal_gas, cal_gas_conc, cal_gas_unit, result, source) VALUES (1, 101, ?, 'tech', 'H2S', 25, 'ppm', 'fail', 'manual')",
      [toSqlDateTime(DAY_START + 5 * 3_600_000)],
    );
    const cal = await op.req('GET', `/reports/calibration?${range}`);
    expect(cal.body.summary).toEqual(expect.arrayContaining([['Calibrations failed', 1], ['Channels overdue for calibration at the end of the period', 1]]));
    expect(cal.body.sections.map((s: { title: string }) => s.title)).toEqual(['Calibrations', 'Bump tests', 'Overdue calibrations']);

    await pool.query(
      "INSERT INTO maintenance_tasks (device_id, task_type, title, due_date, status, completed_at, completed_by) VALUES (1, 'inspection', 'Check housing', '2026-12-01', 'done', ?, 3), (1, 'cleaning', 'Clean filter', '2026-11-20', 'done', ?, 3)",
      [toSqlDateTime(DAY_START + 3_600_000), toSqlDateTime(DAY_START + 2 * 3_600_000)],
    );
    const mt = await op.req('GET', `/reports/maintenance?${range}`);
    expect(mt.body.summary).toEqual(expect.arrayContaining([['Tasks', 2], ['Done', 2], ['Done on time %', 50]]));

    // Exposure needs exposure.view on top of report.view, and each view is audited.
    expect((await op.req('GET', `/reports/exposure?${range}`)).status).toBe(403);
    const ex = await env.req('GET', `/reports/exposure?${range}`);
    expect(ex.status).toBe(200);
    expect(ex.body.summary).toEqual(expect.arrayContaining([['Results', 0]]));
    const [[seen]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'exposure.report_viewed'");
    expect(Number(seen?.n)).toBe(1);

    expect((await op.req('GET', '/reports/unknown')).status).toBe(404);
    expect((await op.req('GET', `/reports/monitoring?from=${new Date(DAY_START).toISOString()}&to=${new Date(DAY_START + 100 * DAY).toISOString()}`)).status).toBe(400);
  });
});
