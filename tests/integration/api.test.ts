import { randomBytes } from 'crypto';
import { mkdtempSync, rmdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import fetch from 'node-fetch';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { WebSocket } from 'ws';
import { Quality, createIgpmsPool, toSqlDateTime, topics, type ProcBatch } from '@igpms/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { MysqlAlarmStore, startAlarmService, type AlarmServiceHandle } from '../../services/alarm/src/index.js';
import { Bus, hashPassword, seal, startApi, totp, WS_PATH, type ApiServer } from '../../services/api/src/index.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { sleep, startBroker } from '../support/harness.js';

/**
 * API service against real MySQL 8.4, an MQTT broker and the alarm service.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1 (see README).
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';

const PW = 'operator password 1';
const MFA_KEY = randomBytes(32);
const MFA_SECRET = Buffer.from('12345678901234567890');

let pool: Pool;
let pwHash: string;

async function seed(): Promise<void> {
  await resetDatabase(pool);
  const role = async (code: string) => ((await pool.query<RowDataPacket[]>('SELECT id FROM roles WHERE code = ?', [code]))[0][0] as RowDataPacket).id as number;
  await pool.query(
    `INSERT INTO users (id, username, display_name, password_hash, mfa_required, mfa_secret_enc) VALUES
       (1,'op1','Operator 1',?,0,NULL), (2,'aud1','Auditor 1',?,0,NULL), (3,'mfa1','MFA Operator',?,1,?), (4,'wk1','Worker 1',?,0,NULL)`,
    [pwHash, pwHash, pwHash, seal(MFA_KEY, MFA_SECRET), pwHash],
  );
  await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES (1,?),(2,?),(3,?),(4,?)', [
    await role('operator'),
    await role('auditor'),
    await role('operator'),
    await role('worker'),
  ]);
  await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Reference site R1','chemical_plant')`);
  await pool.query(`INSERT INTO buildings (id, facility_id, code, name) VALUES (1,1,'B1','Process building')`);
  await pool.query(
    `INSERT INTO floors (id, building_id, code, name, level_index, plan_image_path, plan_width_px, plan_height_px) VALUES
       (1,1,'G','Ground floor',0,'plan-g.png',800,600), (2,1,'R','Roof',1,'plan-r.png',800,600)`,
  );
  await pool.query(
    `INSERT INTO zones (id, facility_id, floor_id, code, name, responsible_user_id, geometry) VALUES
       (1,1,1,'A01','Process area 1',NULL,'{"points":[[10,10],[400,10],[400,300],[10,300]]}'),
       (2,1,1,'A02','Tank farm',4,'{"points":[[400,10],[790,10],[790,590]]}'),
       (3,1,2,'R01','Roof',NULL,NULL)`,
  );
  await pool.query(
    `INSERT INTO devices (id, tag, device_type, zone_id, technology, status) VALUES
       (1,'S01-A01-GD-001','GD',1,'infrared','active'), (2,'S01-A01-GD-002','GD',1,'electrochemical','active'), (3,'S01-A02-GD-001','GD',2,'infrared','active')`,
  );
  await pool.query(
    `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, lel_basis, source, source_address) VALUES
       (101,1,'PV','S01-A01-GD-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','gateway','AI1'),
       (102,2,'PV','S01-A01-GD-002.PV','concentration','H2S','ppm',0,50,NULL,'gateway','AI2'),
       (201,3,'PV','S01-A02-GD-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','gateway','AI1')`,
  );
  await pool.query('UPDATE devices SET map_x = 100 + id * 50, map_y = 120 WHERE id IN (1, 3)');
  await pool.query(`UPDATE channels SET calibration_due = '2027-03-31' WHERE id = 101`);
  await pool.query(
    `INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, latching, message, operator_action) VALUES
       (1,101,'HIGH','igpms',20,2,'HIGH',0,'CH4 high','Check area'),
       (3,102,'HIGH','igpms',10,1,'CRITICAL',1,'H2S high','Evacuate area'),
       (5,201,'HIGH','igpms',20,2,'HIGH',0,'Tank farm CH4 high','Check tank farm')`,
  );
}

/** Minimal browser stand-in: keeps the session cookie and sends the CSRF header. */
class Client {
  cookie: string | undefined;
  csrf: string | undefined;
  constructor(private readonly base: string) {}

  async req(method: string, path: string, body?: unknown, opts: { csrf?: boolean } = {}): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookie !== undefined) headers.cookie = this.cookie;
    if (this.csrf !== undefined && opts.csrf !== false && method !== 'GET') headers['x-csrf-token'] = this.csrf;
    const res = await fetch(`${this.base}/api/v1${path}`, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
    for (const c of res.headers.raw()['set-cookie'] ?? []) {
      const pair = c.split(';')[0] as string;
      this.cookie = pair.endsWith('=') ? undefined : pair;
    }
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  }

  async login(username: string, password = PW) {
    const r = await this.req('POST', '/auth/login', { username, password });
    if (r.status === 200) this.csrf = r.body.csrfToken as string;
    return r;
  }

  /** Opens the WebSocket, subscribes, and collects every message. */
  async socket(channels: string[]): Promise<{ ws: WebSocket; messages: any[]; waitFor(pred: (m: any) => boolean, ms?: number): Promise<any> }> {
    const ws = new WebSocket(`${this.base.replace('http', 'ws')}${WS_PATH}`, { headers: { cookie: this.cookie ?? '' } });
    const messages: any[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ op: 'subscribe', channels }));
    const waitFor = async (pred: (m: any) => boolean, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const m = messages.find(pred);
        if (m !== undefined) return m;
        await sleep(20);
      }
      throw new Error(`no matching message; got ${JSON.stringify(messages.map((x) => x.type))}`);
    };
    await waitFor((m) => m.type === 'subscribed');
    return { ws, messages, waitFor };
  }
}

(enabled ? describe : describe.skip)('API service', () => {
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let alarms: AlarmServiceHandle;
  let bus: Bus;
  let api: ApiServer;
  let op: Client;
  const t = topics('S01');

  const publishProc = (samples: { channelId: number; value: number }[]) => {
    const ts = Date.now();
    const batch: ProcBatch = {
      source: 'S01-A01-GW-001',
      sent: ts,
      tIng: ts,
      samples: samples.map((s) => ({ ...s, ts, quality: Quality.GOOD, flags: 0, recvTs: ts, source: 'live' as const })),
    };
    bus.client.publish(t.proc, JSON.stringify(batch));
  };

  /** Raises the alarm for a rule and returns its alarms.id once stored. */
  const raise = async (channelId: number, ruleId: number, value = 30): Promise<number> => {
    publishProc([{ channelId, value }]);
    for (let i = 0; i < 100; i++) {
      await alarms.drain();
      const [[row]] = await pool.query<RowDataPacket[]>('SELECT id FROM alarms WHERE rule_id = ? AND closed_at IS NULL', [ruleId]);
      if (row !== undefined) return Number(row.id);
      await sleep(20);
    }
    throw new Error(`alarm for rule ${ruleId} was not stored`);
  };

  // Floor plan folder: plan-g.png exists, plan-r.png does not.
  const planDir = mkdtempSync(join(tmpdir(), 'igpms-plans-'));
  const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  writeFileSync(join(planDir, 'plan-g.png'), PNG);

  let unlock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
    pwHash = await hashPassword(PW, { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
    rmdirSync(planDir, { recursive: true });
  });

  beforeEach(async () => {
    await seed();
    broker = await startBroker();
    alarms = await startAlarmService({ site: 'S01', mqttUrl: broker.url, store: new MysqlAlarmStore(pool), tickMs: 100 });
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY, planDir, sessionPolicy: { idleMs: 30 * 60_000, absoluteMs: 12 * 3_600_000 } });
    op = new Client(api.url);
  }, 60_000);

  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await alarms?.stop();
    await broker?.close();
  });

  describe('auth', () => {
    it('logs in, reports the session, and logs out', async () => {
      const r = await op.login('op1');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ user: { id: 1, username: 'op1' }, mfaRequired: false });
      expect(r.body.permissions).toContain('alarm.ack');
      expect(op.cookie).toMatch(/^igpms_sid=/);
      expect((await op.req('GET', '/auth/me')).body.user.displayName).toBe('Operator 1');

      const [[s]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM sessions');
      expect(s?.n).toBe(1);
      const [ev] = await pool.query<RowDataPacket[]>('SELECT success, reason FROM login_events');
      expect(ev).toEqual([{ success: 1, reason: null }]);

      expect((await op.req('POST', '/auth/logout')).status).toBe(204);
      expect(op.cookie).toBeUndefined();
      const after = await new Client(api.url).req('GET', '/auth/me');
      expect(after.status).toBe(401);
    });

    it('does not store the session token itself', async () => {
      await op.login('op1');
      const token = (op.cookie as string).slice('igpms_sid='.length);
      const [[s]] = await pool.query<RowDataPacket[]>('SELECT HEX(id_hash) AS h FROM sessions');
      expect(s?.h).toHaveLength(64);
      expect(s?.h).not.toContain(Buffer.from(token.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('hex').toUpperCase());
    });

    it('gives the same answer for an unknown user and a wrong password', async () => {
      const a = await op.login('nobody');
      const b = await op.login('op1', 'wrong password 1');
      expect(a.status).toBe(401);
      expect(b.status).toBe(401);
      expect(a.body.error.code).toBe(b.body.error.code);
      expect(a.body.error.message).toBe(b.body.error.message);
    });

    it('locks the account after 5 wrong passwords and audits it', async () => {
      for (let i = 0; i < 5; i++) expect((await op.login('op1', 'wrong password 1')).status).toBe(401);
      const locked = await op.login('op1');
      expect(locked.status).toBe(423);
      expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
      const [[u]] = await pool.query<RowDataPacket[]>('SELECT locked_until FROM users WHERE id = 1');
      expect(u?.locked_until).not.toBeNull();
      const [au] = await pool.query<RowDataPacket[]>('SELECT action, entity_id FROM audit_log');
      expect(au).toEqual([{ action: 'user.locked', entity_id: '1' }]);
    });

    it('requires the CSRF header on state changes', async () => {
      await op.login('op1');
      const r = await op.req('POST', '/auth/logout', undefined, { csrf: false });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('CSRF');
    });

    it('needs a TOTP code before granting anything when MFA is required', async () => {
      const c = new Client(api.url);
      const r = await c.login('mfa1');
      expect(r.body).toMatchObject({ mfaRequired: true, permissions: [] });
      expect((await c.req('GET', '/alarms')).body.error.code).toBe('MFA_REQUIRED');
      expect((await c.req('POST', '/auth/mfa', { code: '000000' })).status).toBe(401);
      const ok = await c.req('POST', '/auth/mfa', { code: totp(MFA_SECRET, Date.now()) });
      expect(ok.status).toBe(200);
      expect(ok.body.permissions).toContain('alarm.ack');
      expect((await c.req('GET', '/alarms')).status).toBe(200);
    });

    it('rejects requests without a session', async () => {
      expect((await new Client(api.url).req('GET', '/alarms')).status).toBe(401);
      expect((await new Client(api.url).req('GET', '/telemetry/latest')).status).toBe(401);
    });
  });

  describe('alarms', () => {
    it('pushes a new alarm over WebSocket, and an operator acknowledges it through the API', async () => {
      await op.login('op1');
      const sock = await op.socket(['alarms']);
      publishProc([{ channelId: 101, value: 30 }]);
      const created = await sock.waitFor((m) => m.type === 'alarm.created');
      expect(created.alarm).toMatchObject({ ruleId: 1, channelId: 101, to: 'UNACK_ACTIVE', priority: 'HIGH', message: 'CH4 high', channelTag: 'S01-A01-GD-001.PV', zoneCode: 'A01' });

      const alarmId = await raise(101, 1);
      const list = await op.req('GET', '/alarms');
      expect(list.body.alarms).toHaveLength(1);
      expect(list.body.alarms[0]).toMatchObject({ id: alarmId, state: 'UNACK_ACTIVE', channelTag: 'S01-A01-GD-001.PV', zoneCode: 'A01', message: 'CH4 high' });

      const ack = await op.req('POST', `/alarms/${alarmId}/ack`, { comment: 'seen, sending tech' });
      expect(ack.status).toBe(200);
      expect(ack.body).toEqual({ alarmId, state: 'ACK_ACTIVE' });
      await sock.waitFor((m) => m.type === 'alarm.acknowledged');
      await alarms.drain();

      const detail = await op.req('GET', `/alarms/${alarmId}`);
      expect(detail.body.alarm.ackedBy).toBe(1);
      expect(detail.body.events.map((e: any) => [e.to, e.userName, e.comment])).toEqual([
        ['UNACK_ACTIVE', null, null],
        ['ACK_ACTIVE', 'Operator 1', 'seen, sending tech'],
      ]);
      const [au] = await pool.query<RowDataPacket[]>('SELECT action, user_id, related_alarm_id, before_json, after_json, reason FROM audit_log');
      expect(au).toEqual([
        { action: 'alarm.ack', user_id: 1, related_alarm_id: alarmId, before_json: { state: 'UNACK_ACTIVE' }, after_json: { state: 'ACK_ACTIVE' }, reason: 'seen, sending tech' },
      ]);
      sock.ws.close();
    });

    it('lets an auditor see alarms but not act on them', async () => {
      const alarmId = await raise(101, 1);
      const aud = new Client(api.url);
      await aud.login('aud1');
      expect((await aud.req('GET', '/alarms')).body.alarms).toHaveLength(1);
      const r = await aud.req('POST', `/alarms/${alarmId}/ack`, {});
      expect(r.status).toBe(403);
      expect(alarms.point(1)?.state).toBe('UNACK_ACTIVE');
    });

    it('refuses to shelve a CRITICAL alarm, and shelves a HIGH one with a record', async () => {
      await op.login('op1');
      const crit = await raise(102, 3);
      const until = Date.now() + 3_600_000;
      const r = await op.req('POST', `/alarms/${crit}/shelve`, { until, reason: 'sensor maintenance' });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('CRITICAL_NOT_SHELVABLE');

      const high = await raise(101, 1);
      expect((await op.req('POST', `/alarms/${high}/shelve`, { until, reason: 'no' })).status).toBe(400);
      expect((await op.req('POST', `/alarms/${high}/shelve`, { until: Date.now() + 10_000, reason: 'sensor maintenance' })).body.error.code).toBe('BAD_SHELVE_EXPIRY');
      const ok = await op.req('POST', `/alarms/${high}/shelve`, { until, reason: 'sensor maintenance' });
      expect(ok.body).toEqual({ alarmId: high, state: 'SHELVED' });
      const [sh] = await pool.query<RowDataPacket[]>('SELECT alarm_id, shelved_by, reason, unshelved_at FROM alarm_shelves');
      expect(sh).toEqual([{ alarm_id: high, shelved_by: 1, reason: 'sensor maintenance', unshelved_at: null }]);

      expect((await op.req('POST', `/alarms/${high}/unshelve`)).body.state).toBe('UNACK_ACTIVE');
      const [[sh2]] = await pool.query<RowDataPacket[]>('SELECT unshelved_by FROM alarm_shelves');
      expect(sh2?.unshelved_by).toBe(1);
      const [au] = await pool.query<RowDataPacket[]>('SELECT action FROM audit_log ORDER BY id');
      expect(au.map((a) => a.action)).toEqual(['alarm.shelve', 'alarm.unshelve']);
    });

    it('resets a latched alarm only after it has cleared', async () => {
      await op.login('op1');
      const id = await raise(102, 3);
      expect((await op.req('POST', `/alarms/${id}/ack`, {})).body.state).toBe('ACK_ACTIVE');
      expect((await op.req('POST', `/alarms/${id}/reset`)).body.error.code).toBe('NOT_RESETTABLE');
      publishProc([{ channelId: 102, value: 1 }]);
      for (let i = 0; i < 50 && alarms.point(3)?.state !== 'LATCHED'; i++) await sleep(20);
      expect((await op.req('POST', `/alarms/${id}/reset`)).body.state).toBe('NORMAL');
      await alarms.drain();
      expect((await op.req('GET', '/alarms')).body.alarms).toHaveLength(0);
      expect((await op.req('GET', '/alarms?state=closed')).body.alarms[0].id).toBe(id);
    });

    it('stores comments as alarm events', async () => {
      await op.login('op1');
      const id = await raise(101, 1);
      expect((await op.req('POST', `/alarms/${id}/comment`, { comment: 'gas detected by portable meter too' })).status).toBe(201);
      const d = await op.req('GET', `/alarms/${id}`);
      expect(d.body.events[d.body.events.length - 1]).toMatchObject({ from: 'UNACK_ACTIVE', to: 'UNACK_ACTIVE', userId: 1, comment: 'gas detected by portable meter too' });
    });

    it('shows a worker only the alarms in their own zones', async () => {
      await raise(101, 1);
      await raise(201, 5);
      const wk = new Client(api.url);
      await wk.login('wk1');
      const list = await wk.req('GET', '/alarms');
      expect(list.body.alarms.map((a: any) => a.zoneCode)).toEqual(['A02']);
      const all = await op.login('op1').then(() => op.req('GET', '/alarms'));
      expect(all.body.alarms).toHaveLength(2);
    });

    it('answers 503 when the alarm service is down, and changes nothing', async () => {
      await op.login('op1');
      const id = await raise(101, 1);
      await alarms.stop();
      const r = await op.req('POST', `/alarms/${id}/ack`, {});
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('ALARM_SERVICE_TIMEOUT');
      const [au] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM audit_log');
      expect(au[0]?.n).toBe(0);
      alarms = await startAlarmService({ site: 'S01', mqttUrl: broker.url, store: new MysqlAlarmStore(pool), tickMs: 100 });
    }, 15_000);
  });

  describe('telemetry', () => {
    it('streams live values per zone over WebSocket', async () => {
      await op.login('op1');
      const sock = await op.socket(['zone:2']);
      await sleep(100); // Let the channel map load.
      publishProc([
        { channelId: 101, value: 5 },
        { channelId: 201, value: 7 },
      ]);
      const m = await sock.waitFor((x) => x.type === 'telemetry.updated');
      expect(m.samples).toEqual([expect.objectContaining({ channelId: 201, zoneId: 2, value: 7, quality: 'GOOD' })]);
      sock.ws.close();
    });

    it('marks an old last value STALE even if it was stored as GOOD', async () => {
      await op.login('op1');
      const now = Date.now();
      await pool.query('INSERT INTO channel_last_value (channel_id, ts, value, quality, flags, last_good_value, last_good_ts) VALUES (?,?,?,?,?,?,?),(?,?,?,?,?,?,?)', [
        101, toSqlDateTime(now - 1000), 4.5, 0, 0, 4.5, toSqlDateTime(now - 1000),
        102, toSqlDateTime(now - 60_000), 2, 0, 0, 2, toSqlDateTime(now - 60_000),
      ]);
      const r = await op.req('GET', '/telemetry/latest?zoneId=1');
      expect(r.body.channels.map((c: any) => [c.channelId, c.value, c.quality])).toEqual([
        [101, 4.5, 'GOOD'],
        [102, 2, 'STALE'],
      ]);
    });

    it('reads history from the tier that fits the range', async () => {
      await op.login('op1');
      const now = Date.now();
      // Both raw rows in one minute bucket.
      const base = Math.floor((now - 3_600_000) / 60_000) * 60_000 + 5000;
      await pool.query('INSERT INTO readings_raw (channel_id, ts, value, quality, flags, recv_ts) VALUES (?,?,?,?,?,?),(?,?,?,?,?,?)', [
        101, toSqlDateTime(base), 1, 0, 0, toSqlDateTime(base),
        101, toSqlDateTime(base + 1000), null, 5, 0, toSqlDateTime(base + 1000),
      ]);
      const day = Math.floor((now - 3 * 86_400_000) / 60_000) * 60_000;
      await pool.query('INSERT INTO readings_1m (channel_id, ts, v_min, v_max, v_avg, n_samples, n_good, worst_quality) VALUES (?,?,?,?,?,?,?,?)', [
        101, toSqlDateTime(day).slice(0, 19), 1, 3, 2, 60, 58, 1,
      ]);
      const raw = await op.req('GET', `/telemetry/history?channelId=101&from=${now - 2 * 3_600_000}&to=${now}`);
      expect(raw.body.tier).toBe('raw');
      expect(raw.body.points.map((p: any) => [p.value, p.quality])).toEqual([
        [1, 'GOOD'],
        [null, 'COMM_LOST'],
      ]);
      const stored = { ts: new Date(day).toISOString(), min: 1, max: 3, avg: 2, samples: 60, good: 58, worstQuality: 'UNCERTAIN' };
      // The bucket the job has not stored yet, computed from the raw rows: the COMM_LOST row
      // counts but carries no value.
      const computed = { ts: new Date(base - 5000).toISOString(), min: 1, max: 1, avg: 1, samples: 2, good: 1, worstQuality: 'COMM_LOST' };
      // No job watermark yet: stored buckets, plus the last 6 hours computed.
      const agg = await op.req('GET', `/telemetry/history?channelId=101&from=${now - 5 * 86_400_000}&to=${now}`);
      expect(agg.body.tier).toBe('1m');
      expect(agg.body.points).toEqual([stored, computed]);
      expect(agg.body.computedFrom).toBe(new Date(now - 6 * 3_600_000).toISOString());
      // Watermark after the raw rows: those buckets are the job's to store, nothing is computed.
      const after = Math.ceil((base + 1) / 900_000) * 900_000;
      await pool.query("INSERT INTO agg_state (name, value) VALUES ('tiers', ?)", [after]);
      const caught = await op.req('GET', `/telemetry/history?channelId=101&from=${now - 5 * 86_400_000}&to=${now}`);
      expect(caught.body).toMatchObject({ points: [stored], computedFrom: null });
      // Watermark before them: computed again.
      await pool.query("UPDATE agg_state SET value = ? WHERE name = 'tiers'", [after - 2 * 900_000]);
      expect((await op.req('GET', `/telemetry/history?channelId=101&from=${now - 5 * 86_400_000}&to=${now}`)).body.points).toEqual([stored, computed]);
      expect((await op.req('GET', '/telemetry/history?channelId=101&from=2026-01-01T00:00:00')).status).toBe(400);
    });
  });

  describe('alarm history', () => {
    it('filters by priority, channel and time, newest first', async () => {
      await op.login('op1');
      const a1 = await raise(101, 1);
      await sleep(20);
      const a3 = await raise(102, 3);
      const recent = await op.req('GET', '/alarms?state=all&order=recent');
      expect(recent.body.alarms.map((a: any) => a.id)).toEqual([a3, a1]);
      expect(recent.body.truncated).toBe(false);
      expect((await op.req('GET', '/alarms?state=all&priority=HIGH')).body.alarms.map((a: any) => a.id)).toEqual([a1]);
      expect((await op.req('GET', '/alarms?state=all&priority=HIGH,CRITICAL')).body.alarms).toHaveLength(2);
      expect((await op.req('GET', '/alarms?state=all&channelId=102')).body.alarms.map((a: any) => a.id)).toEqual([a3]);
      const future = new Date(Date.now() + 60_000).toISOString();
      expect((await op.req('GET', `/alarms?state=all&from=${future}`)).body.alarms).toHaveLength(0);
      expect((await op.req('GET', `/alarms?state=all&to=${future}`)).body.alarms).toHaveLength(2);
      const one = await op.req('GET', '/alarms?state=all&order=recent&limit=1');
      expect(one.body).toMatchObject({ truncated: true, alarms: [{ id: a3 }] });
    });

    it('rejects bad filters', async () => {
      await op.login('op1');
      expect((await op.req('GET', '/alarms?priority=URGENT')).status).toBe(400);
      expect((await op.req('GET', '/alarms?order=random')).status).toBe(400);
      const t = new Date().toISOString();
      expect((await op.req('GET', `/alarms?from=${t}&to=${t}`)).status).toBe(400);
    });
  });

  describe('floors and channels', () => {
    it('lists floors with zone outlines and device positions', async () => {
      await op.login('op1');
      const list = await op.req('GET', '/floors');
      expect(list.body.floors).toEqual([
        expect.objectContaining({ id: 1, code: 'G', buildingCode: 'B1', facilityCode: 'S01', plan: { width: 800, height: 600 } }),
        expect.objectContaining({ id: 2, code: 'R' }),
      ]);
      const g = await op.req('GET', '/floors/1');
      expect(g.body.zones).toEqual([
        { id: 1, code: 'A01', name: 'Process area 1', points: [[10, 10], [400, 10], [400, 300], [10, 300]] },
        { id: 2, code: 'A02', name: 'Tank farm', points: [[400, 10], [790, 10], [790, 590]] },
      ]);
      expect(g.body.devices).toEqual([
        { id: 1, tag: 'S01-A01-GD-001', type: 'GD', zoneId: 1, x: 150, y: 120, status: 'active', channels: [{ id: 101, param: 'PV', tag: 'S01-A01-GD-001.PV' }] },
        expect.objectContaining({ id: 2, x: null, y: null }),
        expect.objectContaining({ id: 3, x: 250, zoneId: 2 }),
      ]);
      expect((await op.req('GET', '/floors/2')).body.zones).toEqual([{ id: 3, code: 'R01', name: 'Roof', points: null }]);
      expect((await op.req('GET', '/floors/99')).status).toBe(404);
    });

    it('shows a worker only the floors and zones they are responsible for', async () => {
      const wk = new Client(api.url);
      await wk.login('wk1');
      expect((await wk.req('GET', '/floors')).body.floors.map((f: any) => f.id)).toEqual([1]);
      const g = await wk.req('GET', '/floors/1');
      expect(g.body.zones.map((z: any) => z.id)).toEqual([2]);
      expect(g.body.devices.map((d: any) => d.id)).toEqual([3]);
      expect((await wk.req('GET', '/floors/2')).status).toBe(404);
      expect((await wk.req('GET', '/floors/2/plan')).status).toBe(404);
      expect((await wk.req('GET', '/channels/101')).status).toBe(404);
      expect((await wk.req('GET', '/channels/201')).status).toBe(200);
    });

    it('serves the plan image and answers 404 when the file is missing', async () => {
      await op.login('op1');
      const res = await fetch(`${api.url}/api/v1/floors/1/plan`, { headers: { cookie: op.cookie ?? '' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString('hex')).toBe('89504e47');
      expect((await op.req('GET', '/floors/2/plan')).status).toBe(404);
      expect((await new Client(api.url).req('GET', '/floors/1/plan')).status).toBe(401);
    });

    it('describes a channel with its device, zone and alarm rules', async () => {
      await op.login('op1');
      const r = await op.req('GET', '/channels/101');
      expect(r.status).toBe(200);
      expect(r.body.channel).toMatchObject({
        id: 101,
        tag: 'S01-A01-GD-001.PV',
        gas: 'CH4',
        unit: '%LEL',
        rangeMax: 100,
        calibrationDue: '2027-03-31',
        device: { id: 1, tag: 'S01-A01-GD-001', technology: 'infrared', safetyFunction: false },
        zone: { id: 1, code: 'A01' },
      });
      expect(r.body.rules).toEqual([expect.objectContaining({ id: 1, ruleType: 'HIGH', setpoint: 20, deadband: 2, priority: 'HIGH', enabled: true })]);
      expect((await op.req('GET', '/channels/999')).status).toBe(404);
    });
  });

  describe('audit', () => {
    it('verifies the chain, and finds a record changed behind the triggers', async () => {
      await op.login('op1');
      const id = await raise(101, 1);
      await op.req('POST', `/alarms/${id}/comment`, { comment: 'first note' });
      await op.req('POST', `/alarms/${id}/comment`, { comment: 'second note' });
      await op.req('POST', `/alarms/${id}/ack`, {});

      const aud = new Client(api.url);
      await aud.login('aud1');
      const list = await aud.req('GET', '/audit');
      expect(list.body.records.map((r: any) => r.id)).toEqual([1, 2, 3]);
      expect(list.body.records[1].prevHash).toBe(list.body.records[0].rowHash);
      expect((await aud.req('GET', '/audit/verify')).body).toEqual({ ok: true, checked: 3 });
      expect((await op.req('GET', '/audit')).status).toBe(403);
      // The audit screen asks for the newest records first, with the user's name.
      const newest = await aud.req('GET', '/audit?limit=2&order=desc');
      expect(newest.body.records.map((r: any) => r.id)).toEqual([3, 2]);
      const [[opUser]] = await pool.query<RowDataPacket[]>("SELECT id, display_name FROM users WHERE username = 'op1'");
      expect(newest.body.records[0]).toMatchObject({ userId: opUser?.id, userName: opUser?.display_name });
      expect((await aud.req('GET', '/audit?order=sideways')).status).toBe(400);

      // Someone with DBA rights drops the trigger and edits a record.
      await pool.query('DROP TRIGGER trg_audit_log_no_update');
      try {
        await pool.query(`UPDATE audit_log SET reason = 'nothing to see' WHERE id = 2`);
      } finally {
        await pool.query(`CREATE TRIGGER trg_audit_log_no_update BEFORE UPDATE ON audit_log FOR EACH ROW
                            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log rows cannot be changed'`);
      }
      expect((await aud.req('GET', '/audit/verify')).body).toEqual({ ok: false, checked: 1, brokenAt: { id: 2, reason: 'row_hash' } });
    });
  });

  it('reports health without a login', async () => {
    const r = await new Client(api.url).req('GET', '/system/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ok', db: true, bus: true });
  });

  it('refuses a WebSocket from another origin', async () => {
    await op.login('op1');
    const ws = new WebSocket(`${api.url.replace('http', 'ws')}${WS_PATH}`, { headers: { cookie: op.cookie ?? '', origin: 'http://evil.example' } });
    const status = await new Promise<number | undefined>((resolve) => ws.once('unexpected-response', (_req, res) => resolve(res.statusCode)));
    expect(status).toBe(403);
  });
});
