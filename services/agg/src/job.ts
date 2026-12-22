import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { aggregateSelectSql, fromSqlDateTime, silentLogger, toSqlDateTime, writeAudit, type Logger } from '@igpms/shared';
import { PARTITION_SPECS, parseBound, planPartitions, type ExistingPartition, type PartitionSpec } from './partitions.js';

/** Buckets are built this long after they close, so most late rows are already in. */
export const AGG_LAG_MS = 5 * 60_000;
export const BUCKET_MS = 15 * 60_000;
/** Event copies hold raw rows from this long before to this long after the event (SRS 7.2). */
export const EVENT_WINDOW_MS = 3_600_000;

export interface AggregatorOptions {
  now?: () => number;
  lagMs?: number;
  /** Raw time aggregated per transaction. A multiple of 15 minutes. */
  chunkMs?: number;
  /** Upper limit of chunks per run, so a long catch-up does not hold the job. */
  maxChunks?: number;
  logger?: Logger;
}

export interface RunReport {
  skipped?: 'locked';
  tiers: { from: number | null; to: number | null; chunks: number };
  dirtyBuckets: number;
  eventCopies: { alarms: number; incidents: number };
}

export interface MaintenanceReport {
  skipped?: 'locked';
  created: Record<string, string[]>;
  dropped: Record<string, string[]>;
  /** Raw partitions past retention that were kept because their data is not yet aggregated or copied. */
  blocked: { table: string; partition: string; reason: string }[];
}

const floorTo = (t: number, step: number) => Math.floor(t / step) * step;
const sqlTs = (t: number) => toSqlDateTime(t).slice(0, 19);

/** Stores one tier for raw rows in [?, ?). The bucket rules are in aggregateSelectSql (shared). */
const aggregateSql = (table: 'readings_1m' | 'readings_15m', seconds: 60 | 900) => `
  INSERT INTO ${table} (channel_id, ts, v_min, v_max, v_avg, n_samples, n_good, worst_quality)
  SELECT * FROM (${aggregateSelectSql(seconds)}
  ) AS new
  ON DUPLICATE KEY UPDATE v_min = new.mn, v_max = new.mx, v_avg = new.av, n_samples = new.n, n_good = new.g, worst_quality = new.w`;

const copyEventSql = (channelSubquery: string) => `
  INSERT INTO readings_event (channel_id, ts, value, quality, flags, recv_ts)
  SELECT channel_id, ts, value, quality, flags, recv_ts FROM readings_raw
   WHERE channel_id IN (${channelSubquery}) AND ts >= ? AND ts <= ?
  ON DUPLICATE KEY UPDATE channel_id = readings_event.channel_id`;

const ZONE_CHANNELS = 'SELECT c.id FROM channels c JOIN devices d ON d.id = c.device_id WHERE d.zone_id = ?';
const INCIDENT_CHANNELS = `
  SELECT c.id FROM channels c JOIN devices d ON d.id = c.device_id
   WHERE d.zone_id IN (SELECT zone_id FROM incident_zones WHERE incident_id = ?)
      OR (NOT EXISTS (SELECT 1 FROM incident_zones WHERE incident_id = ?)
          AND d.zone_id IN (SELECT z.id FROM zones z JOIN incidents i ON i.facility_id = z.facility_id WHERE i.id = ?))`;

/**
 * The aggregation job (SDD 6.2, 6.4). Builds the 1-minute and 15-minute
 * tiers from raw rows, rebuilds buckets that received late rows, copies raw
 * rows around alarms and incidents to readings_event, and maintains
 * partitions. Only one instance works at a time, through a MySQL named lock.
 */
export class Aggregator {
  private readonly now: () => number;
  private readonly lag: number;
  private readonly chunk: number;
  private readonly maxChunks: number;
  private readonly log: Logger;

  constructor(
    private readonly pool: Pool,
    opts: AggregatorOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.lag = opts.lagMs ?? AGG_LAG_MS;
    this.chunk = opts.chunkMs ?? BUCKET_MS;
    this.maxChunks = opts.maxChunks ?? 96;
    this.log = opts.logger ?? silentLogger;
    if (this.chunk % BUCKET_MS !== 0 || this.chunk <= 0) throw new Error('chunkMs must be a positive multiple of 15 minutes');
  }

  /** Runs fn on one connection holding the job lock, at READ COMMITTED so reads of readings_raw take no row locks. */
  private async locked<T>(fn: (c: PoolConnection) => Promise<T>): Promise<T | undefined> {
    const c = await this.pool.getConnection();
    try {
      const [[l]] = await c.query<RowDataPacket[]>("SELECT GET_LOCK('igpms_agg', 0) AS ok");
      if (l?.ok !== 1) return undefined;
      try {
        await c.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
        return await fn(c);
      } finally {
        await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ').catch(() => {});
        await c.query("SELECT RELEASE_LOCK('igpms_agg')").catch(() => {});
      }
    } finally {
      c.release();
    }
  }

  private async getState(c: PoolConnection, name: string): Promise<number | undefined> {
    const [[r]] = await c.query<RowDataPacket[]>('SELECT value FROM agg_state WHERE name = ?', [name]);
    return r === undefined ? undefined : Number(r.value);
  }

  private async setState(c: PoolConnection, name: string, value: number): Promise<void> {
    await c.query('INSERT INTO agg_state (name, value) VALUES (?, ?) AS new ON DUPLICATE KEY UPDATE value = new.value', [name, value]);
  }

  private async inTx(c: PoolConnection, fn: () => Promise<void>): Promise<void> {
    await c.beginTransaction();
    try {
      await fn();
      await c.commit();
    } catch (err) {
      await c.rollback().catch(() => {});
      throw err;
    }
  }

  private async aggregateRange(c: PoolConnection, from: number, to: number): Promise<void> {
    const range = [sqlTs(from), sqlTs(to)];
    await c.query(aggregateSql('readings_1m', 60), range);
    await c.query(aggregateSql('readings_15m', 900), range);
  }

  async runOnce(): Promise<RunReport> {
    const report = await this.locked(async (c) => {
      const r: RunReport = { tiers: { from: null, to: null, chunks: 0 }, dirtyBuckets: 0, eventCopies: { alarms: 0, incidents: 0 } };
      await this.buildTiers(c, r);
      await this.rebuildDirty(c, r);
      r.eventCopies.alarms = await this.copyEvents(c, 'alarm');
      r.eventCopies.incidents = await this.copyEvents(c, 'incident');
      return r;
    });
    return report ?? { skipped: 'locked', tiers: { from: null, to: null, chunks: 0 }, dirtyBuckets: 0, eventCopies: { alarms: 0, incidents: 0 } };
  }

  private async buildTiers(c: PoolConnection, r: RunReport): Promise<void> {
    const target = floorTo(this.now() - this.lag, BUCKET_MS);
    let w = await this.getState(c, 'tiers');
    if (w === undefined) {
      // First run: start at the oldest raw row. This scans readings_raw once.
      const [[m]] = await c.query<RowDataPacket[]>('SELECT MIN(ts) AS t FROM readings_raw');
      w = m?.t == null ? target : floorTo(fromSqlDateTime(m.t as string), BUCKET_MS);
      await this.setState(c, 'tiers', w);
    }
    r.tiers.from = w;
    while (w < target && r.tiers.chunks < this.maxChunks) {
      const end = Math.min(w + this.chunk, target);
      const from = w;
      await this.inTx(c, async () => {
        await this.aggregateRange(c, from, end);
        await this.setState(c, 'tiers', end);
      });
      w = end;
      r.tiers.chunks++;
    }
    r.tiers.to = w;
  }

  /** Rebuilds buckets marked by ingest, once the normal pass has gone past them. */
  private async rebuildDirty(c: PoolConnection, r: RunReport): Promise<void> {
    const w = (await this.getState(c, 'tiers')) ?? 0;
    const [rows] = await c.query<RowDataPacket[]>('SELECT bucket, seq FROM agg_dirty WHERE bucket < ? ORDER BY bucket LIMIT 500', [sqlTs(w)]);
    const alarmW = (await this.getState(c, 'events_alarm')) ?? 0;
    const incidentW = (await this.getState(c, 'events_incident')) ?? 0;
    for (const row of rows) {
      const b = fromSqlDateTime(row.bucket as string);
      await this.aggregateRange(c, b, b + BUCKET_MS);
      // Events already copied whose window overlaps the bucket get the late rows too.
      const lo = sqlTs(b - EVENT_WINDOW_MS);
      const hi = sqlTs(b + BUCKET_MS + EVENT_WINDOW_MS);
      const [alarms] = await c.query<RowDataPacket[]>('SELECT id, zone_id, channel_id, raised_at FROM alarms WHERE id <= ? AND raised_at > ? AND raised_at < ?', [alarmW, lo, hi]);
      for (const a of alarms) await this.copyAlarm(c, a);
      const [incidents] = await c.query<RowDataPacket[]>('SELECT id, opened_at FROM incidents WHERE id <= ? AND opened_at > ? AND opened_at < ?', [incidentW, lo, hi]);
      for (const i of incidents) await this.copyIncident(c, i);
      // Only remove the mark if no new late row arrived meanwhile.
      await c.query('DELETE FROM agg_dirty WHERE bucket = ? AND seq = ?', [row.bucket, row.seq]);
      r.dirtyBuckets++;
    }
  }

  private async copyAlarm(c: PoolConnection, a: RowDataPacket): Promise<void> {
    const t = fromSqlDateTime(a.raised_at as string);
    const range = [sqlTs(t - EVENT_WINDOW_MS), toSqlDateTime(t + EVENT_WINDOW_MS)];
    // The alarm's whole zone, for context; its own channel if it has no zone.
    if (a.zone_id !== null) await c.query(copyEventSql(ZONE_CHANNELS), [a.zone_id, ...range]);
    else if (a.channel_id !== null) await c.query(copyEventSql('?'), [a.channel_id, ...range]);
  }

  private async copyIncident(c: PoolConnection, i: RowDataPacket): Promise<void> {
    const t = fromSqlDateTime(i.opened_at as string);
    await c.query(copyEventSql(INCIDENT_CHANNELS), [i.id, i.id, i.id, sqlTs(t - EVENT_WINDOW_MS), toSqlDateTime(t + EVENT_WINDOW_MS)]);
  }

  /** Copies events in ID order, stopping at the first whose window has not closed. */
  private async copyEvents(c: PoolConnection, kind: 'alarm' | 'incident'): Promise<number> {
    const state = kind === 'alarm' ? 'events_alarm' : 'events_incident';
    let w = (await this.getState(c, state)) ?? 0;
    const sql =
      kind === 'alarm'
        ? 'SELECT id, zone_id, channel_id, raised_at AS t FROM alarms WHERE id > ? ORDER BY id LIMIT 200'
        : 'SELECT id, opened_at AS t FROM incidents WHERE id > ? ORDER BY id LIMIT 200';
    const [rows] = await c.query<RowDataPacket[]>(sql, [w]);
    const closedBefore = this.now() - this.lag - EVENT_WINDOW_MS;
    let n = 0;
    for (const row of rows) {
      if (fromSqlDateTime(row.t as string) > closedBefore) break;
      if (kind === 'alarm') await this.copyAlarm(c, { ...row, raised_at: row.t } as RowDataPacket);
      else await this.copyIncident(c, { ...row, opened_at: row.t } as RowDataPacket);
      w = Number(row.id);
      await this.setState(c, state, w);
      n++;
    }
    return n;
  }

  // ------------------------------------------------------------------ partitions

  private async partitions(c: PoolConnection, table: string): Promise<ExistingPartition[]> {
    const [rows] = await c.query<RowDataPacket[]>(
      `SELECT PARTITION_NAME AS name, PARTITION_DESCRIPTION AS d FROM information_schema.PARTITIONS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY PARTITION_ORDINAL_POSITION`,
      [table],
    );
    return rows.map((r) => ({ name: r.name as string, lessThan: parseBound(r.d as string) }));
  }

  /** Why raw rows before `bound` cannot be dropped yet, or undefined if they can. */
  private async rawNotReady(c: PoolConnection, bound: number): Promise<string | undefined> {
    const tiers = (await this.getState(c, 'tiers')) ?? 0;
    if (tiers < bound) return 'aggregates not built';
    const [[d]] = await c.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM agg_dirty WHERE bucket < ?', [sqlTs(bound)]);
    if (Number(d?.n) > 0) return 'late rows not yet aggregated';
    const until = sqlTs(bound + EVENT_WINDOW_MS);
    const [[a]] = await c.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM alarms WHERE id > ? AND raised_at < ?', [(await this.getState(c, 'events_alarm')) ?? 0, until]);
    if (Number(a?.n) > 0) return 'alarm event data not yet copied';
    const [[i]] = await c.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM incidents WHERE id > ? AND opened_at < ?', [(await this.getState(c, 'events_incident')) ?? 0, until]);
    if (Number(i?.n) > 0) return 'incident event data not yet copied';
    return undefined;
  }

  /** Daily maintenance (SDD 6.4). Run after runOnce, so the checks see current progress. */
  async maintain(specs: readonly PartitionSpec[] = PARTITION_SPECS): Promise<MaintenanceReport> {
    const report = await this.locked(async (c) => {
      const r: MaintenanceReport = { created: {}, dropped: {}, blocked: [] };
      const now = this.now();
      for (const spec of specs) {
        const existing = await this.partitions(c, spec.table);
        const max = existing.find((p) => p.lessThan === null);
        if (max === undefined) throw new Error(`${spec.table} has no MAXVALUE partition`);
        const plan = planPartitions(spec, existing, now);

        if (plan.create.length > 0) {
          const defs = plan.create.map((p) => `PARTITION ${p.name} VALUES LESS THAN ('${sqlTs(p.lessThan)}')`);
          await c.query(`ALTER TABLE ${spec.table} REORGANIZE PARTITION ${max.name} INTO (${defs.join(', ')}, PARTITION ${max.name} VALUES LESS THAN (MAXVALUE))`);
          r.created[spec.table] = plan.create.map((p) => p.name);
        }

        for (const p of plan.drop) {
          if (spec.table === 'readings_raw') {
            const reason = await this.rawNotReady(c, p.lessThan as number);
            if (reason !== undefined) {
              // Later partitions are newer, so they cannot be ready either.
              r.blocked.push({ table: spec.table, partition: p.name, reason });
              this.log.error('raw partition kept past retention', { partition: p.name, reason });
              break;
            }
          }
          const [[est]] = await c.query<RowDataPacket[]>(
            'SELECT TABLE_ROWS AS n FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND PARTITION_NAME = ?',
            [spec.table, p.name],
          );
          await c.query(`ALTER TABLE ${spec.table} DROP PARTITION ${p.name}`);
          (r.dropped[spec.table] ??= []).push(p.name);
          // DDL commits on its own, so the audit record follows the drop.
          await this.inTx(c, async () => {
            await writeAudit(
            c,
            {
              userId: null,
              deviceIdentity: 'igpms-agg',
              action: 'partition.drop',
              entity: spec.table,
              entityId: p.name,
              before: { lessThan: new Date(p.lessThan as number).toISOString(), rowsEstimate: Number(est?.n ?? 0) },
              reason: 'retention',
            },
            now,
            );
          }).catch((err: unknown) => this.log.error('partition dropped but audit write failed', { table: spec.table, partition: p.name, err: String(err) }));
        }
      }
      return r;
    });
    return report ?? { skipped: 'locked', created: {}, dropped: {}, blocked: [] };
  }
}
