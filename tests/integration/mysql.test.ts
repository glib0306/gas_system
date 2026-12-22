import { promises as fsp } from 'fs';

const { mkdtemp, rmdir } = fsp;
import { tmpdir } from 'os';
import { join } from 'path';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { Flag, Quality, acquireActiveLock, createIgpmsPool, jsonLogger, topics, type ProcessedSample } from '@igpms/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { MysqlAlarmStore, startAlarmService, type AlarmMessage, type AlarmSnapshot, type AlarmState } from '../../services/alarm/src/index.js';
import { GatewaySimulator } from '../../services/gateway-sim/src/index.js';
import { MysqlIngestStore, startIngest } from '../../services/ingest/src/index.js';
import { loadSafetySystem } from '../../services/safety-poller/src/index.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { TopicRecorder, sleep, startBroker } from '../support/harness.js';

/**
 * Runs against a real MySQL 8.4 database with migrations 001 and 002 applied.
 * DESTRUCTIVE: empties every igpms_db table. Runs only when both are set:
 *   IGPMS_TEST_MYSQL_URL=mysql://root@127.0.0.1:3308/igpms_db
 *   IGPMS_TEST_DB_DESTRUCTIVE=1
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';

const T = Date.UTC(2026, 11, 19, 8, 0, 0);
const GW = 'S01-A01-GW-001';
let pool: Pool;

async function rows<T extends RowDataPacket>(sql: string, args: unknown[] = []): Promise<T[]> {
  const [r] = await pool.query<T[]>(sql, args);
  return r;
}

async function sqlError(sql: string, args: unknown[] = []): Promise<string> {
  try {
    await pool.query(sql, args);
  } catch (e) {
    return (e as { code?: string; sqlMessage?: string }).sqlMessage ?? String(e);
  }
  return 'no error';
}

async function resetAndSeed(): Promise<void> {
  await resetDatabase(pool);
  await pool.query(`INSERT INTO users (id, username, display_name, password_hash) VALUES (1,'op1','Operator 1','x'),(2,'sm1','Safety Mgr','x')`);
  await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Reference site R1','chemical_plant')`);
  await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area 1')`);
  await pool.query(`INSERT INTO gateways (id, tag, zone_id, cert_fingerprint) VALUES (1,?,1,REPEAT('a',64))`, [GW]);
  await pool.query(
    `INSERT INTO devices (id, tag, device_type, zone_id, technology, gateway_id, status) VALUES
       (1,'S01-A01-GD-001','GD',1,'infrared',1,'active'), (2,'S01-A01-GD-002','GD',1,'electrochemical',1,'active')`,
  );
  await pool.query(
    `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, lel_basis, source, source_address, calibration_due) VALUES
       (101,1,'PV','S01-A01-GD-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','gateway','AI1','2027-06-30'),
       (102,2,'PV','S01-A01-GD-002.PV','concentration','H2S','ppm',0,50,NULL,'gateway','AI2',NULL)`,
  );
  await pool.query(
    `INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, latching, message, operator_action) VALUES
       (1,101,'HIGH','igpms',20,2,'HIGH',0,'CH4 high','Check area'),
       (3,102,'HIGH','igpms',10,1,'CRITICAL',1,'H2S high','Evacuate area')`,
  );
}

const sample = (channelId: number, ts: number, value: number | null, over: Partial<ProcessedSample> = {}): ProcessedSample => ({
  channelId,
  ts,
  value,
  quality: Quality.GOOD,
  flags: 0,
  recvTs: ts + 50,
  source: 'live',
  ...over,
});

(enabled ? describe : describe.skip)('MySQL 8.4 integration', () => {
  let unlock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
  });
  beforeEach(resetAndSeed, 60_000);

  describe('schema rules', () => {
    it('requires an LEL basis on %LEL channels', async () => {
      expect(
        await sqlError(
          `INSERT INTO channels (device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, source, source_address)
           VALUES (1,'X','t.X','concentration','CH4','%LEL',0,100,'gateway','AI9')`,
        ),
      ).toMatch(/ck_channels_lel/);
    });

    it('refuses self-approval of a change request', async () => {
      await pool.query(`INSERT INTO change_requests (id, entity, action, payload, reason, requested_by) VALUES (1,'alarm_rules','update','{}','test',1)`);
      expect(await sqlError(`UPDATE change_requests SET status='approved', decided_by=1, decided_at=NOW(3) WHERE id=1`)).toMatch(/ck_cr_two_person/);
      await pool.query(`UPDATE change_requests SET status='approved', decided_by=2, decided_at=NOW(3) WHERE id=1`);
    });

    it('keeps audit records unchangeable', async () => {
      await pool.query(`INSERT INTO audit_log (action, prev_hash, row_hash) VALUES ('test', UNHEX(REPEAT('00',32)), UNHEX(REPEAT('11',32)))`);
      expect(await sqlError(`UPDATE audit_log SET action='edited'`)).toBe('audit_log rows cannot be changed');
      expect(await sqlError(`DELETE FROM audit_log`)).toBe('audit_log rows cannot be deleted');
    });

    it('gives the API account no UPDATE or DELETE on audit_log (migration 003)', async () => {
      await pool.query("CREATE USER IF NOT EXISTS 'igpms_test_api'@'%' IDENTIFIED BY 'test-only-password'");
      await pool.query("GRANT 'igpms_api_role' TO 'igpms_test_api'@'%'");
      await pool.query("SET DEFAULT ROLE ALL TO 'igpms_test_api'@'%'");
      const u = new URL(url as string);
      u.username = 'igpms_test_api';
      u.password = 'test-only-password';
      // The test server has a self-signed certificate. TLS is needed for caching_sha2_password.
      const api = createIgpmsPool(u.toString(), { ssl: { rejectUnauthorized: false } });
      try {
        await api.query('SELECT COUNT(*) FROM audit_log');
        await api.query('SELECT COUNT(*) FROM users');
        const denied = async (sql: string) => {
          try {
            await api.query(sql);
            return 'allowed';
          } catch (e) {
            return (e as { code?: string }).code;
          }
        };
        expect(await denied("UPDATE audit_log SET action = 'x'")).toBe('ER_TABLEACCESS_DENIED_ERROR');
        expect(await denied('DELETE FROM audit_log')).toBe('ER_TABLEACCESS_DENIED_ERROR');
        expect(await denied('DELETE FROM readings_raw')).toBe('ER_TABLEACCESS_DENIED_ERROR');
        expect(await denied("UPDATE users SET display_name = display_name WHERE id = 1")).toBe('allowed');
      } finally {
        await api.end();
        await pool.query("DROP USER 'igpms_test_api'@'%'");
      }
    });

    it('refuses to shelve a CRITICAL alarm, and limits shelving to 12 hours', async () => {
      await pool.query(
        `INSERT INTO alarms (id, rule_id, rule_version, channel_id, priority, state, raised_at, state_changed_at) VALUES
           (1,3,1,102,'CRITICAL','UNACK_ACTIVE',NOW(3),NOW(3)), (2,1,1,101,'HIGH','UNACK_ACTIVE',NOW(3),NOW(3))`,
      );
      expect(
        await sqlError(`INSERT INTO alarm_shelves (alarm_id, shelved_by, expires_at, reason) VALUES (1,1,NOW(3) + INTERVAL 1 HOUR,'sensor work')`),
      ).toBe('CRITICAL alarms cannot be shelved');
      expect(
        await sqlError(`INSERT INTO alarm_shelves (alarm_id, shelved_by, expires_at, reason) VALUES (2,1,NOW(3) + INTERVAL 13 HOUR,'sensor work')`),
      ).toMatch(/ck_as_expiry/);
    });
  });

  describe('active lock (SDD 2.1)', () => {
    const NAME = 'igpms_active_test';
    const holder = async () => (await rows<RowDataPacket>('SELECT IS_USED_LOCK(?) AS id', [NAME]))[0]?.id as number | null;

    it('lets one instance in and keeps the other waiting until it is released', async () => {
      const a = await acquireActiveLock(pool, NAME, { retryMs: 50, checkMs: 50, onLost: () => {} });
      let bIn = false;
      const bP = acquireActiveLock(pool, NAME, { retryMs: 50, checkMs: 50, onLost: () => {} }).then((l) => {
        bIn = true;
        return l;
      });
      await sleep(300);
      expect(bIn).toBe(false);
      await a.release();
      const b = await bP;
      expect(bIn).toBe(true);
      await b.release();
      expect(await holder()).toBeNull();
    });

    it('takes the lock again after its connection is killed, if nobody else has it', async () => {
      let lost = false;
      const a = await acquireActiveLock(pool, NAME, { retryMs: 50, checkMs: 50, onLost: () => (lost = true) });
      const first = await holder();
      await pool.query(`KILL ${Number(first)}`);
      for (let i = 0; i < 50 && ((await holder()) === null || (await holder()) === first); i++) await sleep(50);
      expect(await holder()).not.toBeNull();
      expect(await holder()).not.toBe(first);
      expect(lost).toBe(false);
      await a.release();
    });

    it('reports the lock lost when another instance took it meanwhile', async () => {
      let lost = false;
      const a = await acquireActiveLock(pool, NAME, { retryMs: 50, checkMs: 400, onLost: () => (lost = true) });
      const other = await pool.getConnection();
      try {
        await pool.query(`KILL ${Number(await holder())}`);
        const [[r]] = await other.query<RowDataPacket[]>('SELECT GET_LOCK(?, 2) AS ok', [NAME]);
        expect(r?.ok).toBe(1);
        for (let i = 0; i < 40 && !lost; i++) await sleep(50);
        expect(lost).toBe(true);
      } finally {
        await other.query('SELECT RELEASE_LOCK(?)', [NAME]);
        other.release();
        await a.release();
      }
    });
  });

  describe('safety poller configuration', () => {
    beforeEach(async () => {
      await pool.query(`INSERT INTO safety_systems (id, tag, name, protocol, endpoint, poll_ms) VALUES (1,'S01-SC-001','F&G controller','modbus_tcp','modbus://10.1.40.5/1',500)`);
      await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, safety_function, safety_system_id, status) VALUES (30,'S01-A01-GD-030','GD',1,1,1,'active')`);
      await pool.query(
        `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, source, source_address) VALUES
           (301,30,'PV','S01-A01-GD-030.PV','concentration','H2S','ppm',0,50,'safety_system','ir:0:f32'),
           (303,30,'FLT','S01-A01-GD-030.FLT','status',NULL,'state',0,1,'safety_system','di:1')`,
      );
    });

    it('loads the controller and its points', async () => {
      const cfg = await loadSafetySystem(pool, 'S01-SC-001');
      expect(cfg).toMatchObject({ id: 1, protocol: 'modbus_tcp', endpoint: 'modbus://10.1.40.5/1', pollMs: 500 });
      expect(cfg.points.map((p) => [p.channelId, p.deviceId, p.param, p.address.table])).toEqual([
        [301, 30, 'PV', 'ir'],
        [303, 30, 'FLT', 'di'],
      ]);
    });

    it('refuses to start with a bad address, naming every problem', async () => {
      await pool.query(`UPDATE channels SET source_address = 'hr:1:f64' WHERE id = 303`);
      await expect(loadSafetySystem(pool, 'S01-SC-001')).rejects.toThrow(/channel 303: bad safety controller address "hr:1:f64"/);
      await expect(loadSafetySystem(pool, 'nope')).rejects.toThrow('safety system nope not found');
    });
  });

  describe('MysqlIngestStore', () => {
    it('loads channels with their source and calibration due time', async () => {
      const ch = await new MysqlIngestStore(pool).loadChannels();
      expect(ch.find((c) => c.id === 101)).toEqual({
        id: 101,
        sourceTag: GW,
        rangeMin: 0,
        rangeMax: 100,
        staleTimeoutMs: 5000,
        calibrationDue: Date.UTC(2027, 6, 1),
        enabled: true,
      });
    });

    it('writes readings with millisecond UTC timestamps, first write wins', async () => {
      const store = new MysqlIngestStore(pool);
      await store.write([sample(101, T + 123, 12.5), sample(102, T + 123, null, { quality: Quality.STALE, source: 'synthetic' })]);
      await store.write([sample(101, T + 123, 99)]);
      const r = await rows(`SELECT channel_id, ts, value, quality FROM readings_raw ORDER BY channel_id`);
      expect(r.map((x) => ({ ...x }))).toEqual([
        { channel_id: 101, ts: '2026-12-19 08:00:00.123', value: 12.5, quality: 0 },
        { channel_id: 102, ts: '2026-12-19 08:00:00.123', value: null, quality: 4 },
      ]);
    });

    it('moves channel_last_value forward only, keeps the last good value, and ignores backfill', async () => {
      const store = new MysqlIngestStore(pool);
      await store.write([sample(101, T + 1000, 10)]);
      await store.write([sample(101, T + 2000, null, { quality: Quality.BAD })]);
      await store.write([sample(101, T + 1500, 50)]);
      await store.write([sample(101, T + 9000, 77, { source: 'backfill', flags: Flag.BACKFILLED })]);
      const [last] = await rows(`SELECT ts, value, quality, last_good_value, last_good_ts FROM channel_last_value WHERE channel_id = 101`);
      expect({ ...last }).toEqual({ ts: '2026-12-19 08:00:02.000', value: null, quality: 2, last_good_value: 10, last_good_ts: '2026-12-19 08:00:01.000' });
      const [{ n }] = (await rows<RowDataPacket & { n: number }>(`SELECT COUNT(*) AS n FROM readings_raw WHERE channel_id = 101`)) as [{ n: number }];
      expect(n).toBe(4);
    });

    it('records gateway status', async () => {
      await new MysqlIngestStore(pool).updateSourceStatus('gw', GW, { state: 'online', clockOffsetMs: 12, bufferFillPct: 3 }, T);
      const [g] = await rows(`SELECT status, last_seen_at, clock_offset_ms, buffer_fill_pct FROM gateways WHERE tag = ?`, [GW]);
      expect({ ...g }).toEqual({ status: 'online', last_seen_at: '2026-12-19 08:00:00.000', clock_offset_ms: 12, buffer_fill_pct: 3 });
    });
  });

  describe('MysqlAlarmStore', () => {
    it('stores an alarm, its events, and restores a LATCHED alarm', async () => {
      const store = new MysqlAlarmStore(pool);
      const [rule] = (await store.loadRules()).filter((r) => r.id === 3);
      expect(rule).toMatchObject({ id: 3, channelId: 102, zoneId: 1, type: 'HIGH', priority: 'CRITICAL', latching: true, setpoint: 10, deadband: 1 });

      const snap = (state: AlarmState, conditionActive: boolean): AlarmSnapshot => ({ state, conditionActive, suppressedFrom: null, shelvedUntil: null });
      let id = await store.applyTransitions(rule!, null, [{ ruleId: 3, from: 'NORMAL', to: 'UNACK_ACTIVE', ts: T, cause: 'condition', value: 20 }], snap('UNACK_ACTIVE', true));
      id = await store.applyTransitions(rule!, id, [{ ruleId: 3, from: 'UNACK_ACTIVE', to: 'ACK_ACTIVE', ts: T + 1000, cause: 'ack', value: 20, userId: 1 }], snap('ACK_ACTIVE', true));
      id = await store.applyTransitions(rule!, id, [{ ruleId: 3, from: 'ACK_ACTIVE', to: 'LATCHED', ts: T + 2000, cause: 'condition', value: 2 }], snap('LATCHED', false));

      const [a] = await rows(`SELECT state, raised_value, acked_by, acked_at, cleared_at, closed_at, condition_active FROM alarms WHERE id = ?`, [id]);
      expect({ ...a }).toEqual({
        state: 'LATCHED',
        raised_value: 20,
        acked_by: 1,
        acked_at: '2026-12-19 08:00:01.000',
        cleared_at: '2026-12-19 08:00:02.000',
        closed_at: null,
        condition_active: 0,
      });
      expect((await rows(`SELECT to_state FROM alarm_events WHERE alarm_id = ? ORDER BY id`, [id])).map((r) => r.to_state)).toEqual([
        'UNACK_ACTIVE',
        'ACK_ACTIVE',
        'LATCHED',
      ]);
      expect(await store.loadOpenAlarms()).toEqual([{ alarmId: id, ruleId: 3, snapshot: snap('LATCHED', false) }]);

      const closed = await store.applyTransitions(rule!, id, [{ ruleId: 3, from: 'LATCHED', to: 'NORMAL', ts: T + 3000, cause: 'reset', value: 2, userId: 2 }], snap('NORMAL', false));
      expect(closed).toBeNull();
      expect(await store.loadOpenAlarms()).toEqual([]);
    });
  });

  describe('full pipeline on MySQL', () => {
    it('raises and stores an alarm from a simulated gateway, and keeps it LATCHED across an alarm service restart', async () => {
      const broker = await startBroker();
      const journalDir = await mkdtemp(join(tmpdir(), 'igpms-it-'));
      const t = topics('S01');
      const rec = await TopicRecorder.open<AlarmMessage>(broker.url, t.alarm);
      const logger = process.env.IGPMS_TEST_LOG === '1' ? jsonLogger('ingest') : undefined;
      const ingest = await startIngest({ site: 'S01', mqttUrl: broker.url, store: new MysqlIngestStore(pool), journalDir, buffer: { flushMs: 100 }, ...(logger ? { logger } : {}) });
      let alarms = await startAlarmService({ site: 'S01', mqttUrl: broker.url, store: new MysqlAlarmStore(pool), tickMs: 100 });
      const sim = new GatewaySimulator({
        site: 'S01',
        gateway: GW,
        mqttUrl: broker.url,
        scanMs: 500,
        channels: [
          { id: 101, rangeMin: 0, rangeMax: 100, value: 5 },
          { id: 102, rangeMin: 0, rangeMax: 50, value: 1 },
        ],
      });
      try {
        await sim.start();
        const t0 = Date.now();
        sim.setValue(102, 20);
        await rec.waitFor((m) => m.events.some((e) => e.ruleId === 3 && e.to === 'UNACK_ACTIVE'), 5000, t0);
        alarms.ack(3, 1);
        sim.setValue(102, 1);
        await rec.waitFor((m) => m.events.some((e) => e.ruleId === 3 && e.to === 'LATCHED'), 5000, t0);
        await alarms.drain();

        await alarms.stop();
        alarms = await startAlarmService({ site: 'S01', mqttUrl: broker.url, store: new MysqlAlarmStore(pool), tickMs: 100 });
        expect(alarms.point(3)?.state).toBe('LATCHED');
        alarms.reset(3, 2);
        await alarms.drain();

        // Let the simulator run a few more 500 ms scans, then let the 100 ms flush catch up.
        await sleep(2000);
        const [{ n }] = (await rows<RowDataPacket & { n: number }>(`SELECT COUNT(*) AS n FROM readings_raw WHERE channel_id = 102`)) as [{ n: number }];
        expect(n).toBeGreaterThan(2);
        const [a] = await rows(`SELECT state, closed_at IS NOT NULL AS closed FROM alarms WHERE rule_id = 3`);
        expect({ ...a }).toEqual({ state: 'NORMAL', closed: 1 });
        const [g] = await rows(`SELECT status FROM gateways WHERE tag = ?`, [GW]);
        expect(g?.status).toBe('online');
      } finally {
        await sim.stop();
        await alarms.stop();
        await ingest.stop();
        await rec.close();
        await broker.close();
        await rmdir(journalDir, { recursive: true });
      }
    });
  });
});
