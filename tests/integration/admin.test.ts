import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { WebSocket } from 'ws';
import { createIgpmsPool, topics } from '@igpms/shared';
import { MysqlAlarmStore, startAlarmService, type AlarmServiceHandle } from '../../services/alarm/src/index.js';
import { Bus, WS_PATH, hashPassword, seal, startApi, totp, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { sleep, startBroker } from '../support/harness.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * Alarm rule change requests (SDD 7.3) and user administration (SDD 7.2, 8)
 * against real MySQL 8.4, with the alarm service picking up approved changes.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'admin test password 1';
const MFA_KEY = randomBytes(32);
const MFA_SECRET = Buffer.from('12345678901234567890');
/** Roles whose users need MFA (SDD 10.3). */
const MFA_ROLES = ['super_admin', 'sys_admin', 'safety_mgr'];

const USERS: [number, string, string][] = [
  [1, 'sa', 'super_admin'],
  [2, 'sys', 'sys_admin'],
  [3, 'sm1', 'safety_mgr'],
  [4, 'sm2', 'safety_mgr'],
  [5, 'ins', 'instr_eng'],
  [6, 'op', 'operator'],
  [7, 'aud', 'auditor'],
];

(enabled ? describe : describe.skip)('administration', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let alarms: AlarmServiceHandle;
  let bus: Bus;
  let api: ApiServer;
  const codes = new TotpCodes();

  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    const r = await c.login(username, PW);
    expect(r.status).toBe(200);
    if (r.body.mfaRequired === true) expect((await c.req('POST', '/auth/mfa', { code: await codes.next(username, MFA_SECRET) })).status).toBe(200);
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
    codes.reset();
    for (const [id, username, role] of USERS) {
      const mfa = MFA_ROLES.includes(role);
      await pool.query('INSERT INTO users (id, username, display_name, email, password_hash, mfa_required, mfa_secret_enc) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        id,
        username,
        username.toUpperCase(),
        `${username}@site.local`,
        pwHash,
        mfa,
        mfa ? seal(MFA_KEY, MFA_SECRET) : null,
      ]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?', [id, role]);
    }
    await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Site','chemical_plant')`);
    await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area')`);
    await pool.query(
      `INSERT INTO devices (id, tag, device_type, zone_id, technology, status) VALUES (1,'S01-A01-GD-001','GD',1,'infrared','active'), (3,'S01-A01-SC-001','GD',1,'infrared','active')`,
    );
    await pool.query(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, lel_basis, source, source_address) VALUES
         (101,1,'PV','S01-A01-GD-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','gateway','AI1'),
         (301,3,'PV','S01-A01-SC-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','safety_system','hr:100')`,
    );
    await pool.query(
      `INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, message, operator_action) VALUES (1,101,'HIGH','igpms',20,2,'HIGH','CH4 high','Check area')`,
    );
    broker = await startBroker();
    alarms = await startAlarmService({ site: 'S01', mqttUrl: broker.url, store: new MysqlAlarmStore(pool), tickMs: 100, ruleReloadMs: 0 });
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
  });

  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await alarms?.stop();
    await broker?.close();
  });

  const patchSetpoint = (c: ApiClient, setpoint: number, baseVersion = 1) =>
    c.req('PATCH', '/alarm-rules/1', { baseVersion, changes: { setpoint }, reason: 'Raise setpoint after review MOC-17' });

  describe('alarm rule change requests', () => {
    it('stores a request, changes nothing until a second person approves, then the alarm service uses the new rule', async () => {
      const ins = await as('ins');
      const req = await patchSetpoint(ins, 25);
      expect(req.status).toBe(202);
      expect(req.body).toMatchObject({ entity: 'alarm_rules', entityId: '1', action: 'update', status: 'pending', requestedBy: { id: 5 } });
      expect(req.body.payload.rule.setpoint).toBe(25);
      expect(req.body.payload.before.setpoint).toBe(20);
      expect((await ins.req('GET', '/alarm-rules/1')).body).toMatchObject({ setpoint: 20, version: 1 });

      // The requester's role cannot approve at all.
      expect((await ins.req('POST', `/change-requests/${req.body.id}/approve`, {})).status).toBe(403);

      const sm = await as('sm1');
      expect((await sm.req('GET', '/change-requests')).body.changeRequests.map((c: any) => c.id)).toEqual([req.body.id]);
      const ok = await sm.req('POST', `/change-requests/${req.body.id}/approve`, { note: 'Checked against the cause and effect chart' });
      expect(ok.status).toBe(200);
      expect(ok.body.changeRequest).toMatchObject({ status: 'applied', decidedBy: { id: 3 }, decisionNote: 'Checked against the cause and effect chart' });
      expect((await sm.req('GET', '/alarm-rules/1')).body).toMatchObject({ setpoint: 25, version: 2 });

      const [[hist]] = await pool.query<RowDataPacket[]>('SELECT user_id, action, change_request_id, JSON_EXTRACT(after_json, "$.setpoint") AS sp FROM config_history');
      expect(hist).toMatchObject({ user_id: 5, action: 'update', change_request_id: req.body.id, sp: 25 });
      const [[au]] = await pool.query<RowDataPacket[]>("SELECT user_id, authorization_json FROM audit_log WHERE action = 'alarm_rule.update'");
      expect(au?.user_id).toBe(3);
      expect(au?.authorization_json).toMatchObject({ changeRequestId: req.body.id, requestedBy: 5, approvedBy: 3 });

      // The approval published a config notice; the alarm service reloads.
      for (let i = 0; i < 100 && alarms.point(1)?.rule.setpoint !== 25; i++) await sleep(20);
      expect(alarms.point(1)?.rule).toMatchObject({ setpoint: 25, version: 2 });
    });

    it('never lets the requester approve or reject their own request', async () => {
      const sm1 = await as('sm1');
      const req = await patchSetpoint(sm1, 22);
      const self = await sm1.req('POST', `/change-requests/${req.body.id}/approve`, {});
      expect(self.status).toBe(403);
      expect(self.body.error.code).toBe('SAME_USER');
      expect((await sm1.req('POST', `/change-requests/${req.body.id}/reject`, { note: 'changed my mind' })).body.error.code).toBe('SAME_USER');
      const sm2 = await as('sm2');
      expect((await sm2.req('POST', `/change-requests/${req.body.id}/approve`, {})).status).toBe(200);
      expect((await sm2.req('POST', `/change-requests/${req.body.id}/approve`, {})).body.error.code).toBe('NOT_PENDING');
    });

    it('refuses a request built on an old version, and fails the older of two requests at approval', async () => {
      const ins = await as('ins');
      const a = await patchSetpoint(ins, 25);
      const b = await patchSetpoint(ins, 30);
      const sm = await as('sm1');
      expect((await sm.req('POST', `/change-requests/${a.body.id}/approve`, {})).status).toBe(200);
      const late = await sm.req('POST', `/change-requests/${b.body.id}/approve`, {});
      expect(late.status).toBe(409);
      expect(late.body.error.code).toBe('STALE_VERSION');
      const [[row]] = await pool.query<RowDataPacket[]>('SELECT status, decision_note FROM change_requests WHERE id = ?', [b.body.id]);
      expect(row).toMatchObject({ status: 'failed', decision_note: 'the rule changed after this request was made' });
      expect((await sm.req('GET', '/alarm-rules/1')).body.setpoint).toBe(25);
      expect((await patchSetpoint(ins, 40, 1)).body.error.code).toBe('STALE_VERSION');
    });

    it('creates a rule on approval, marking rules on safety-wired channels advisory', async () => {
      const ins = await as('ins');
      const req = await ins.req('POST', '/alarm-rules', {
        channelId: 301,
        type: 'HIGH_HIGH',
        priority: 'CRITICAL',
        setpoint: 40,
        deadband: 2,
        latching: true,
        message: 'CH4 high high (safety channel)',
        operatorAction: 'Follow the evacuation plan',
        reason: 'New rule from HAZOP action 12',
      });
      expect(req.status).toBe(202);
      const sm = await as('sm2');
      const ok = await sm.req('POST', `/change-requests/${req.body.id}/approve`, {});
      expect(ok.status).toBe(200);
      const rule = (await sm.req('GET', `/alarm-rules/${ok.body.ruleId}`)).body;
      expect(rule).toMatchObject({ channelId: 301, type: 'HIGH_HIGH', advisory: true, source: 'igpms', version: 1, latching: true });
      for (let i = 0; i < 100 && alarms.point(ok.body.ruleId) === undefined; i++) await sleep(20);
      expect(alarms.point(ok.body.ruleId)).toBeDefined();
    });

    it('rejects with a note and checks requests up front', async () => {
      const ins = await as('ins');
      expect((await ins.req('PATCH', '/alarm-rules/1', { baseVersion: 1, changes: { setpoint: 20 }, reason: 'no real change' })).body.error.message).toContain('does not change');
      expect((await ins.req('PATCH', '/alarm-rules/1', { baseVersion: 1, changes: { setpoint: null }, reason: 'remove setpoint' })).status).toBe(400);
      expect((await ins.req('PATCH', '/alarm-rules/1', { baseVersion: 1, changes: { setpoint: 21 } })).status).toBe(400);
      expect((await ins.req('PATCH', '/alarm-rules/99', { baseVersion: 1, changes: { setpoint: 21 }, reason: 'missing rule' })).status).toBe(404);
      expect((await ins.req('POST', '/alarm-rules', { channelId: 999, type: 'HIGH', priority: 'LOW', setpoint: 1, deadband: 0, message: 'm', operatorAction: 'a', reason: 'bad channel' })).status).toBe(400);
      const req = await patchSetpoint(ins, 26);
      const sm = await as('sm1');
      expect((await sm.req('POST', `/change-requests/${req.body.id}/reject`, {})).status).toBe(400);
      const rej = await sm.req('POST', `/change-requests/${req.body.id}/reject`, { note: 'Setpoint above the HAZOP limit' });
      expect(rej.body.changeRequest).toMatchObject({ status: 'rejected', decisionNote: 'Setpoint above the HAZOP limit' });
      expect((await sm.req('GET', '/change-requests?status=rejected')).body.changeRequests).toHaveLength(1);
      expect((await sm.req('GET', '/alarm-rules/1')).body.setpoint).toBe(20);
    });

    it('lets operators read rules but not change them', async () => {
      const op = await as('op');
      expect((await op.req('GET', '/alarm-rules')).body.rules).toHaveLength(1);
      expect((await patchSetpoint(op, 25)).status).toBe(403);
      expect((await op.req('GET', '/change-requests')).status).toBe(403);
    });
  });

  describe('users', () => {
    it('lets a system admin create an operator who can then log in, with an audit entry free of secrets', async () => {
      const sys = await as('sys');
      const r = await sys.req('POST', '/users', {
        username: 'new.op',
        displayName: 'New Operator',
        email: 'new.op@site.local',
        password: 'a long enough password',
        roles: ['operator'],
        reason: 'Joined shift B',
      });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ username: 'new.op', roles: ['operator'], status: 'active', mfaRequired: false, mfaEnrolled: false });
      const fresh = new ApiClient(api.url);
      expect((await fresh.login('new.op', 'a long enough password')).status).toBe(200);
      const [[au]] = await pool.query<RowDataPacket[]>("SELECT CAST(after_json AS CHAR) AS a, reason FROM audit_log WHERE action = 'user.created'");
      expect(au?.reason).toBe('Joined shift B');
      expect(au?.a).not.toContain('argon2');
      expect((await sys.req('POST', '/users', { username: 'new.op', displayName: 'x', password: 'a long enough password', roles: [], reason: 'duplicate' })).status).toBe(409);
    });

    it('stops a system admin from handing out Super Admin or Auditor', async () => {
      const sys = await as('sys');
      const r = await sys.req('PATCH', '/users/6', { roles: ['super_admin'], reason: 'try to escalate' });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('ROLE_ABOVE_GRANTER');
      expect((await sys.req('PATCH', '/users/2', { roles: ['sys_admin', 'super_admin'], reason: 'self escalate' })).status).toBe(403);
      // Nor take away a role above their own.
      expect((await sys.req('PATCH', '/users/1', { roles: ['sys_admin'], reason: 'demote the super admin' })).status).toBe(403);
      const sa = await as('sa');
      expect((await sa.req('PATCH', '/users/6', { roles: ['auditor', 'operator'], reason: 'mixed roles' })).body.error.message).toContain('cannot be combined');
    });

    it('ends sessions on disable and password reset', async () => {
      const op = await as('op');
      expect((await op.req('GET', '/auth/me')).status).toBe(200);
      const sys = await as('sys');
      const reset = await sys.req('PATCH', '/users/6', { password: 'a brand new password', reason: 'Forgotten password, ticket 881' });
      expect(reset.status).toBe(200);
      expect((await op.req('GET', '/auth/me')).status).toBe(401);
      expect((await new ApiClient(api.url).login('op', PW)).status).toBe(401);
      const op2 = new ApiClient(api.url);
      expect((await op2.login('op', 'a brand new password')).status).toBe(200);
      expect((await sys.req('PATCH', '/users/6', { status: 'disabled', reason: 'Left the company' })).body.status).toBe('disabled');
      expect((await op2.req('GET', '/auth/me')).status).toBe(401);
      const [[au]] = await pool.query<RowDataPacket[]>("SELECT CAST(after_json AS CHAR) AS a FROM audit_log WHERE action = 'user.password_reset'");
      expect(au?.a).toMatch(/"passwordChanged": ?true/);
      expect(au?.a).not.toContain('brand new');
    });

    it('refuses self-disable, self-lockout, weak passwords and unknown fields', async () => {
      const sys = await as('sys');
      expect((await sys.req('PATCH', '/users/2', { status: 'disabled', reason: 'disable myself' })).body.error.code).toBe('SELF_DISABLE');
      expect((await sys.req('PATCH', '/users/2', { roles: ['operator'], reason: 'drop my admin role' })).body.error.code).toBe('SELF_LOCKOUT');
      expect((await sys.req('PATCH', '/users/6', { password: 'short', reason: 'weak password' })).status).toBe(400);
      expect((await sys.req('PATCH', '/users/6', { isAdmin: true, reason: 'unknown field' })).status).toBe(400);
      expect((await sys.req('POST', '/users', { username: 'Bad Name', displayName: 'x', password: 'a long enough password', reason: 'bad username' })).status).toBe(400);
    });

    it('unlocks a locked account and lists users with roles', async () => {
      await pool.query("UPDATE users SET failed_logins = 5, locked_until = '2099-01-01 00:00:00' WHERE id = 6");
      const sys = await as('sys');
      const list = (await sys.req('GET', '/users')).body.users;
      expect(list.find((u: any) => u.username === 'op')).toMatchObject({ roles: ['operator'], lockedUntil: '2099-01-01T00:00:00.000Z' });
      expect((await sys.req('PATCH', '/users/6', { unlock: true, reason: 'Identity checked by phone' })).body.lockedUntil).toBeNull();
      expect((await new ApiClient(api.url).login('op', PW)).status).toBe(200);
      expect((await sys.req('GET', '/roles')).body.roles.find((r: any) => r.code === 'operator').permissions).toContain('alarm.ack');
      const op = await as('op');
      expect((await op.req('GET', '/users')).status).toBe(403);
    });

    it('lets the Super Administrator create AI Engineers, but never one who also approves changes', async () => {
      const ai = { username: 'ai.eng', displayName: 'AI Engineer', password: 'a long enough password', roles: ['ai_eng'], mfaRequired: true, reason: 'New AI engineer' };
      const sys = await as('sys');
      const bySys = await sys.req('POST', '/users', ai);
      expect(bySys.status).toBe(403);
      expect(bySys.body.error.code).toBe('ROLE_ABOVE_GRANTER');

      const sa = await as('sa');
      expect((await sa.req('POST', '/users', { ...ai, mfaRequired: false })).body.error.code).toBe('MFA_REQUIRED_FOR_ROLE');
      const created = await sa.req('POST', '/users', ai);
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ roles: ['ai_eng'], mfaRequired: true });
      const id = created.body.id as number;

      const both = await sa.req('PATCH', `/users/${id}`, { roles: ['ai_eng', 'safety_mgr'], reason: 'Also approves' });
      expect(both.status).toBe(400);
      expect(both.body.error.code).toBe('SEPARATION_OF_DUTIES');
      // The Super Administrator holds change.approve, so cannot take the AI role either.
      expect((await sa.req('PATCH', '/users/1', { roles: ['super_admin', 'ai_eng'], reason: 'Deploy models myself' })).body.error.code).toBe('SEPARATION_OF_DUTIES');
      // A System Administrator cannot take the AI role away either; the Super Administrator can.
      expect((await sys.req('PATCH', `/users/${id}`, { roles: ['operator'], reason: 'Moved to operations' })).status).toBe(403);
      const moved = await sa.req('PATCH', `/users/${id}`, { roles: ['operator'], reason: 'Moved to operations' });
      expect(moved.status).toBe(200);
      expect(moved.body.roles).toEqual(['operator']);
    });
  });

  describe('reports and notification routes', () => {
    it('downloads the alarm report as CSV', async () => {
      await pool.query(
        `INSERT INTO alarms (id, rule_id, rule_version, channel_id, zone_id, priority, state, raised_at, acked_at, closed_at, state_changed_at)
         VALUES (1, 1, 1, 101, 1, 'HIGH', 'NORMAL', NOW(3) - INTERVAL 1 HOUR, NOW(3) - INTERVAL 59 MINUTE, NOW(3) - INTERVAL 50 MINUTE, NOW(3))`,
      );
      const op = await as('op');
      const json = await op.req('GET', '/reports/alarms');
      expect(json.body).toMatchObject({ total: 1, byPriority: { HIGH: { count: 1, ackMedianS: 60 } } });
      const csv = await op.req('GET', '/reports/alarms?format=csv');
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="igpms-alarm-report-/);
      expect(csv.text).toContain('Total alarms,1');
      expect((await op.req('GET', '/reports/alarms?from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z')).status).toBe(400);
      expect((await (await as('aud')).req('GET', '/reports/alarms')).status).toBe(200);
    });

    it('lists import jobs with their error summary for permitted roles only', async () => {
      await pool.query(
        `INSERT INTO import_jobs (id, kind, file_name, file_sha256, source, finished_at, status, rows_ok, rows_failed, error_summary) VALUES
           (1, 'dock', 'a.csv', REPEAT('a', 64), 'DOCK-01', NOW(3), 'partial', 3, 1, 'line 4: no device has serial number SN-9'),
           (2, 'access_control', 'b.csv', REPEAT('b', 64), 'ACS-1', NOW(3), 'ok', 10, 0, NULL)`,
      );
      const sys = await as('sys');
      const list = await sys.req('GET', '/import-jobs');
      expect(list.status).toBe(200);
      expect(list.body.jobs.map((j: { id: number }) => j.id)).toEqual([2, 1]);
      expect(list.body.jobs[1]).not.toHaveProperty('errorSummary');
      expect((await sys.req('GET', '/import-jobs?kind=dock&status=partial')).body.jobs).toHaveLength(1);
      expect((await sys.req('GET', '/import-jobs?kind=usb')).status).toBe(400);
      const one = await (await as('aud')).req('GET', '/import-jobs/1');
      expect(one.body).toMatchObject({ kind: 'dock', source: 'DOCK-01', status: 'partial', rowsOk: 3, rowsFailed: 1, errorSummary: 'line 4: no device has serial number SN-9' });
      expect(one.body.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
      expect((await sys.req('GET', '/import-jobs/99')).status).toBe(404);
      expect((await (await as('op')).req('GET', '/import-jobs')).status).toBe(403);
    });

    it('manages notification routes with an audit trail', async () => {
      const sm = await as('sm1');
      const created = await sm.req('POST', '/notification-routes', { name: 'Operators on HIGH', minPriority: 'HIGH', roleCode: 'operator', channel: 'push', reason: 'Shift alerting' });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ roleCode: 'operator', userId: null, delayS: 0, enabled: true });
      const patched = await sm.req('PATCH', `/notification-routes/${created.body.id}`, { userId: 3, delayS: 300, reason: 'Escalate to me after 5 min' });
      expect(patched.body).toMatchObject({ roleId: null, userId: 3, username: 'sm1', delayS: 300 });
      expect((await sm.req('POST', '/notification-routes', { name: 'x', minPriority: 'HIGH', roleCode: 'operator', userId: 3, channel: 'push', reason: 'both targets' })).status).toBe(400);
      expect((await sm.req('POST', '/notification-routes', { name: 'x', minPriority: 'HIGH', roleCode: 'operator', channel: 'sms', reason: 'bad channel' })).status).toBe(400);
      expect((await sm.req('GET', '/notification-routes')).body.routes).toHaveLength(1);
      const [[n]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'notification_route'");
      expect(n?.n).toBe(2);
      expect((await (await as('op')).req('GET', '/notification-routes')).status).toBe(403);
      expect((await sm.req('GET', '/notifications')).body).toMatchObject({ notifications: [], queued: 0, failedLastDay: 0 });
    });

    it('passes a push notification to every open session of that user only', async () => {
      const open = async (c: ApiClient) => {
        const ws = new WebSocket(`${api.url.replace('http', 'ws')}${WS_PATH}`, { headers: { cookie: c.cookie ?? '' } });
        const got: any[] = [];
        ws.on('message', (d) => got.push(JSON.parse(d.toString())));
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });
        for (let i = 0; i < 100 && !got.some((m) => m.type === 'hello'); i++) await sleep(10);
        return { ws, got };
      };
      const a = await open(await as('op'));
      const b = await open(await as('op'));
      const other = await open(await as('sm1'));
      const msg = { id: 9, alarmId: null, subject: '[IGPMS HIGH] test', body: 'b', ts: 1 };
      bus.client.publish(topics('S01').notify('op'), JSON.stringify(msg), { qos: 1 });
      for (let i = 0; i < 100 && !(a.got.some((m) => m.type === 'notification') && b.got.some((m) => m.type === 'notification')); i++) await sleep(20);
      expect(a.got.find((m) => m.type === 'notification')).toEqual({ type: 'notification', notification: msg });
      expect(b.got.some((m) => m.type === 'notification')).toBe(true);
      await sleep(100);
      expect(other.got.some((m) => m.type === 'notification')).toBe(false);
      for (const x of [a, b, other]) x.ws.close();
    });
  });
});
