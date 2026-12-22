import type { Pool, RowDataPacket } from 'mysql2/promise';
import { Quality, createIgpmsPool, toSqlDateTime, verifyAuditChain, type ProcessedSample } from '@igpms/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { Aggregator } from '../../services/agg/src/index.js';
import { MysqlIngestStore } from '../../services/ingest/src/index.js';
import { lockTestDatabase, resetDatabase, resetPartitions } from '../support/db.js';

/**
 * Aggregation job against real MySQL 8.4 with migrations 001 to 003.
 * DESTRUCTIVE: empties igpms_db and rebuilds the readings partitions.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';

const T = Date.UTC(2026, 11, 19, 8, 0, 0);
const MIN = 60_000;
const H = 3_600_000;
let pool: Pool;

async function seed(): Promise<void> {
  await resetDatabase(pool);
  await resetPartitions(pool);
  await pool.query(`INSERT INTO users (id, username, display_name, password_hash) VALUES (1,'op1','Operator 1','x')`);
  await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Reference site R1','chemical_plant')`);
  await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area 1'),(2,1,'A02','Tank farm')`);
  await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, status) VALUES (1,'S01-A01-GD-001','GD',1,'active'),(3,'S01-A02-GD-001','GD',2,'active')`);
  await pool.query(
    `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, source, source_address) VALUES
       (101,1,'PV','S01-A01-GD-001.PV','concentration','H2S','ppm',0,100,'gateway','AI1'),
       (201,3,'PV','S01-A02-GD-001.PV','concentration','H2S','ppm',0,100,'gateway','AI1')`,
  );
  await pool.query(`INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, message, operator_action) VALUES (1,101,'HIGH','igpms',20,2,'HIGH','H2S high','Check area')`);
}

const raw = (rows: [number, number, number | null, number][]) =>
  pool.query('INSERT INTO readings_raw (channel_id, ts, value, quality, flags, recv_ts) VALUES ?', [rows.map(([c, t, v, q]) => [c, toSqlDateTime(t), v, q, 0, toSqlDateTime(t)])]);

const q = async (sql: string, args: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, args))[0];
const agg = (now: number, extra = {}) => new Aggregator(pool, { now: () => now, ...extra });

(enabled ? describe : describe.skip)('aggregation job', () => {
  let unlock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
  }, 620_000);
  afterAll(async () => {
    if (pool !== undefined) {
      await resetDatabase(pool);
      await resetPartitions(pool);
    }
    await unlock?.();
    await pool?.end();
  });
  beforeEach(seed, 60_000);

  it('builds 1-minute and 15-minute rows from GOOD and UNCERTAIN values, counting every row', async () => {
    await raw([
      [101, T, 10, Quality.GOOD],
      [101, T + 20_000, 12, Quality.GOOD],
      [101, T + 40_000, 50, Quality.UNCERTAIN],
      [101, T + 50_000, null, Quality.COMM_LOST],
      [101, T + 70_000, 99, Quality.BAD],
      [101, T + 16 * MIN, 7, Quality.GOOD],
    ]);
    const r = await agg(T + 40 * MIN).runOnce();
    expect(r.tiers).toEqual({ from: T, to: T + 30 * MIN, chunks: 2 });

    expect(await q('SELECT ts, v_min, v_max, v_avg, n_samples, n_good, worst_quality FROM readings_1m ORDER BY ts')).toEqual([
      { ts: '2026-12-19 08:00:00', v_min: 10, v_max: 50, v_avg: 24, n_samples: 4, n_good: 2, worst_quality: 5 },
      { ts: '2026-12-19 08:01:00', v_min: null, v_max: null, v_avg: null, n_samples: 1, n_good: 0, worst_quality: 2 },
      { ts: '2026-12-19 08:16:00', v_min: 7, v_max: 7, v_avg: 7, n_samples: 1, n_good: 1, worst_quality: 0 },
    ]);
    expect(await q('SELECT ts, v_min, v_max, v_avg, n_samples, n_good, worst_quality FROM readings_15m ORDER BY ts')).toEqual([
      { ts: '2026-12-19 08:00:00', v_min: 10, v_max: 50, v_avg: 24, n_samples: 5, n_good: 2, worst_quality: 5 },
      { ts: '2026-12-19 08:15:00', v_min: 7, v_max: 7, v_avg: 7, n_samples: 1, n_good: 1, worst_quality: 0 },
    ]);

    // Nothing new: a second run does no work.
    expect((await agg(T + 40 * MIN).runOnce()).tiers.chunks).toBe(0);
  });

  it('waits 5 minutes after a bucket closes before building it', async () => {
    await raw([[101, T, 10, Quality.GOOD]]);
    expect((await agg(T + 19 * MIN).runOnce()).tiers).toEqual({ from: T, to: T, chunks: 0 });
    expect((await agg(T + 20 * MIN).runOnce()).tiers.to).toBe(T + 15 * MIN);
  });

  it('rebuilds a bucket when ingest writes a late row into it', async () => {
    await raw([
      [101, T, 10, Quality.GOOD],
      [101, T + 20_000, 12, Quality.GOOD],
    ]);
    await agg(T + 40 * MIN).runOnce();

    const late: ProcessedSample = { channelId: 101, ts: T + 2 * MIN, value: 30, quality: Quality.GOOD, flags: 1, recvTs: T + 40 * MIN, source: 'backfill' };
    await new MysqlIngestStore(pool, { now: () => T + 40 * MIN }).write([late]);
    expect(await q('SELECT bucket, seq FROM agg_dirty')).toEqual([{ bucket: '2026-12-19 08:00:00', seq: 1 }]);

    const r = await agg(T + 41 * MIN).runOnce();
    expect(r.dirtyBuckets).toBe(1);
    expect(await q('SELECT COUNT(*) AS n FROM agg_dirty')).toEqual([{ n: 0 }]);
    expect(await q("SELECT v_max, v_avg, n_samples FROM readings_15m WHERE ts = '2026-12-19 08:00:00'")).toEqual([{ v_max: 30, v_avg: 52 / 3, n_samples: 3 }]);
    expect(await q("SELECT v_avg FROM readings_1m WHERE ts = '2026-12-19 08:02:00'")).toEqual([{ v_avg: 30 }]);
  });

  it('does not mark rows written on time', async () => {
    const s: ProcessedSample = { channelId: 101, ts: T, value: 1, quality: Quality.GOOD, flags: 0, recvTs: T, source: 'live' };
    await new MysqlIngestStore(pool, { now: () => T + 1000 }).write([s]);
    expect(await q('SELECT COUNT(*) AS n FROM agg_dirty')).toEqual([{ n: 0 }]);
  });

  it('copies an hour either side of an alarm for its zone, and of an incident for its facility, once the window has closed', async () => {
    const rows: [number, number, number, number][] = [];
    for (let t = T; t <= T + 5 * H; t += 10 * MIN) rows.push([101, t, 1, 0], [201, t, 2, 0]);
    await raw(rows);
    await pool.query(`INSERT INTO alarms (id, rule_id, rule_version, channel_id, zone_id, priority, state, raised_at, state_changed_at) VALUES (1,1,1,101,1,'HIGH','UNACK_ACTIVE',?,?)`, [
      toSqlDateTime(T + 2 * H),
      toSqlDateTime(T + 2 * H),
    ]);
    await pool.query(`INSERT INTO incidents (id, code, title, severity, facility_id, opened_at, opened_by) VALUES (1,'INC-1','Gas release','serious',1,?,1)`, [toSqlDateTime(T + 4 * H)]);

    expect((await agg(T + 3 * H + 4 * MIN, { maxChunks: 0 }).runOnce()).eventCopies).toEqual({ alarms: 0, incidents: 0 });
    expect((await agg(T + 3 * H + 5 * MIN, { maxChunks: 0 }).runOnce()).eventCopies).toEqual({ alarms: 1, incidents: 0 });
    expect(await q('SELECT channel_id, COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi FROM readings_event GROUP BY channel_id')).toEqual([
      { channel_id: 101, n: 13, lo: '2026-12-19 09:00:00.000', hi: '2026-12-19 11:00:00.000' },
    ]);

    expect((await agg(T + 5 * H + 5 * MIN, { maxChunks: 0 }).runOnce()).eventCopies).toEqual({ alarms: 0, incidents: 1 });
    expect(await q('SELECT channel_id, COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi FROM readings_event GROUP BY channel_id ORDER BY channel_id')).toEqual([
      { channel_id: 101, n: 25, lo: '2026-12-19 09:00:00.000', hi: '2026-12-19 13:00:00.000' },
      { channel_id: 201, n: 13, lo: '2026-12-19 11:00:00.000', hi: '2026-12-19 13:00:00.000' },
    ]);
  });

  it('adds partitions ahead and drops raw partitions only once their data is aggregated and copied', async () => {
    const now = Date.UTC(2027, 1, 15);
    await raw([
      [101, Date.UTC(2027, 0, 5, 12), 3, 0],
      [101, Date.UTC(2027, 0, 10, 12, 30), 4, 0],
      [101, Date.UTC(2027, 1, 10), 5, 0],
    ]);
    await pool.query(`INSERT INTO alarms (id, rule_id, rule_version, channel_id, zone_id, priority, state, raised_at, state_changed_at) VALUES (1,1,1,101,1,'HIGH','UNACK_ACTIVE',?,?)`, [
      toSqlDateTime(Date.UTC(2027, 0, 10, 12)),
      toSqlDateTime(Date.UTC(2027, 0, 10, 12)),
    ]);
    const job = agg(now);

    // Nothing aggregated yet: partitions are added but nothing is dropped.
    const m1 = await job.maintain();
    expect(m1.created.readings_raw).toHaveLength(53);
    expect(m1.created.readings_raw?.[0]).toBe('p20270101');
    expect(m1.created.readings_1m).toEqual(['p202701', 'p202702', 'p202703', 'p202704']);
    expect(m1.dropped).toEqual({});
    expect(m1.blocked).toEqual([{ table: 'readings_raw', partition: 'p_hist', reason: 'aggregates not built' }]);

    // Aggregates done, but the alarm on 10 January is not copied yet.
    await pool.query("INSERT INTO agg_state (name, value) VALUES ('tiers', ?)", [now]);
    const m2 = await job.maintain();
    expect(m2.created).toEqual({});
    expect(m2.dropped.readings_raw).toEqual(['p_hist', ...Array.from({ length: 9 }, (_, i) => `p2027010${i + 1}`)]);
    expect(m2.blocked).toEqual([{ table: 'readings_raw', partition: 'p20270110', reason: 'alarm event data not yet copied' }]);

    expect((await job.runOnce()).eventCopies.alarms).toBe(1);
    const m3 = await job.maintain();
    expect(m3.dropped.readings_raw).toEqual(['p20270110', 'p20270111', 'p20270112', 'p20270113', 'p20270114', 'p20270115']);
    expect(m3.blocked).toEqual([]);

    expect(await q('SELECT ts FROM readings_raw ORDER BY ts')).toEqual([{ ts: '2027-02-10 00:00:00.000' }]);
    expect(await q('SELECT ts FROM readings_event')).toEqual([{ ts: '2027-01-10 12:30:00.000' }]);
    const audit = await q("SELECT entity, entity_id, JSON_UNQUOTE(before_json->'$.lessThan') AS lt FROM audit_log WHERE action = 'partition.drop' ORDER BY id");
    expect(audit).toHaveLength(16);
    expect(audit[0]).toEqual({ entity: 'readings_raw', entity_id: 'p_hist', lt: '2027-01-01T00:00:00.000Z' });
    expect(await verifyAuditChain(pool)).toEqual({ ok: true, checked: 16 });
  }, 120_000);

  it('lets only one job work at a time', async () => {
    const c = await pool.getConnection();
    try {
      await c.query("SELECT GET_LOCK('igpms_agg', 0)");
      expect((await agg(T).runOnce()).skipped).toBe('locked');
      expect((await agg(T).maintain()).skipped).toBe('locked');
    } finally {
      await c.query("SELECT RELEASE_LOCK('igpms_agg')");
      c.release();
    }
  });
});
