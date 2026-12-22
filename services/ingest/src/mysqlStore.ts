import type { Pool, RowDataPacket } from 'mysql2/promise';
import { Quality, fromSqlDateTime, toSqlDateTime, type ProcessedSample, type SourceStatus } from '@igpms/shared';
import type { ChannelConfig } from './processBatch.js';
import type { SampleWriter } from './writeBuffer.js';

/** Channel configuration plus the stale timeout, as ingest loads it. */
export interface IngestChannel extends ChannelConfig {
  staleTimeoutMs: number;
}

export interface IngestStore extends SampleWriter {
  loadChannels(): Promise<IngestChannel[]>;
  updateSourceStatus(sourceType: 'gw' | 'sc', tag: string, status: SourceStatus, now: number): Promise<void>;
}

interface ChannelRow extends RowDataPacket {
  id: number;
  range_min: number;
  range_max: number;
  stale_timeout_ms: number;
  calibration_due: string | null;
  enabled: number;
  source_tag: string | null;
}

const DAY_MS = 86_400_000;
const BUCKET_MS = 15 * 60_000;

/**
 * A row this much older than the time it is written may land in a bucket
 * the aggregation job has already built. The job waits 5 minutes after a
 * bucket closes (AGG_LAG_MS in @igpms/agg), so 2 minutes leaves margin for
 * clock differences between servers.
 */
export const LATE_ROW_MS = 2 * 60_000;

export interface MysqlIngestStoreOptions {
  now?: () => number;
}

/**
 * MySQL access for ingest (SDD 6.2, 6.3). The pool must be created with
 * dateStrings: true and timezone: 'Z' (use createIgpmsPool).
 */
export class MysqlIngestStore implements IngestStore {
  private readonly now: () => number;

  constructor(
    private readonly pool: Pool,
    opts: MysqlIngestStoreOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  async loadChannels(): Promise<IngestChannel[]> {
    const [rows] = await this.pool.query<ChannelRow[]>(
      `SELECT c.id, c.range_min, c.range_max, c.stale_timeout_ms, c.calibration_due, c.enabled,
              IF(c.source = 'gateway', g.tag, s.tag) AS source_tag
         FROM channels c
         JOIN devices d ON d.id = c.device_id
         LEFT JOIN gateways g ON g.id = d.gateway_id
         LEFT JOIN safety_systems s ON s.id = d.safety_system_id`,
    );
    return rows
      .filter((r) => r.source_tag !== null)
      .map((r) => ({
        id: r.id,
        sourceTag: r.source_tag as string,
        rangeMin: r.range_min,
        rangeMax: r.range_max,
        staleTimeoutMs: r.stale_timeout_ms,
        // Due on a date means the end of that day (UTC).
        calibrationDue: r.calibration_due === null ? null : fromSqlDateTime(r.calibration_due) + DAY_MS,
        enabled: r.enabled === 1,
      }));
  }

  /**
   * Writes samples to readings_raw. The first row stored for a channel and
   * time wins, so a resent batch cannot overwrite what is already recorded.
   * Live and synthetic samples also update channel_last_value, which only
   * moves forward in time.
   */
  async write(samples: ProcessedSample[]): Promise<void> {
    if (samples.length === 0) return;
    const raw = samples.map((s) => [s.channelId, toSqlDateTime(s.ts), s.value, s.quality, s.flags, toSqlDateTime(s.recvTs)]);

    const latest = new Map<number, ProcessedSample>();
    for (const s of samples) {
      if (s.source === 'backfill') continue;
      const cur = latest.get(s.channelId);
      if (cur === undefined || s.ts >= cur.ts) latest.set(s.channelId, s);
    }
    const last = [...latest.values()].map((s) => {
      const good = s.quality === Quality.GOOD;
      return [s.channelId, toSqlDateTime(s.ts), s.value, s.quality, s.flags, good ? s.value : null, good ? toSqlDateTime(s.ts) : null];
    });

    // Late rows (backfill, journal replay) mark their 15-minute bucket, so the
    // aggregation job rebuilds it (SDD 6.2).
    const lateBefore = this.now() - LATE_ROW_MS;
    const dirty = new Set<number>();
    for (const s of samples) if (s.ts < lateBefore) dirty.add(Math.floor(s.ts / BUCKET_MS) * BUCKET_MS);

    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      if (dirty.size > 0) {
        await conn.query('INSERT INTO agg_dirty (bucket) VALUES ? AS new ON DUPLICATE KEY UPDATE seq = agg_dirty.seq + 1', [
          [...dirty].sort((a, b) => a - b).map((b) => [toSqlDateTime(b).slice(0, 19)]),
        ]);
      }
      await conn.query(
        `INSERT INTO readings_raw (channel_id, ts, value, quality, flags, recv_ts) VALUES ? AS new
         ON DUPLICATE KEY UPDATE channel_id = readings_raw.channel_id`,
        [raw],
      );
      if (last.length > 0) {
        // Column order matters: MySQL applies these left to right, so ts is updated last.
        await conn.query(
          `INSERT INTO channel_last_value (channel_id, ts, value, quality, flags, last_good_value, last_good_ts) VALUES ? AS new
           ON DUPLICATE KEY UPDATE
             value = IF(new.ts >= channel_last_value.ts, new.value, channel_last_value.value),
             quality = IF(new.ts >= channel_last_value.ts, new.quality, channel_last_value.quality),
             flags = IF(new.ts >= channel_last_value.ts, new.flags, channel_last_value.flags),
             last_good_value = IF(new.quality = 0 AND new.ts >= channel_last_value.ts, new.value, channel_last_value.last_good_value),
             last_good_ts = IF(new.quality = 0 AND new.ts >= channel_last_value.ts, new.ts, channel_last_value.last_good_ts),
             ts = GREATEST(channel_last_value.ts, new.ts)`,
          [last],
        );
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async updateSourceStatus(sourceType: 'gw' | 'sc', tag: string, status: SourceStatus, now: number): Promise<void> {
    const online = status.state === 'online';
    if (sourceType === 'gw') {
      await this.pool.query(
        `UPDATE gateways SET status = ?, last_seen_at = IF(? , ?, last_seen_at),
                clock_offset_ms = COALESCE(?, clock_offset_ms), buffer_fill_pct = COALESCE(?, buffer_fill_pct)
          WHERE tag = ?`,
        [status.state, online, toSqlDateTime(now), status.clockOffsetMs ?? null, status.bufferFillPct ?? null, tag],
      );
    } else {
      await this.pool.query(
        `UPDATE safety_systems SET status = ?, last_seen_at = IF(?, ?, last_seen_at) WHERE tag = ?`,
        [online ? 'healthy' : 'comm_lost', online, toSqlDateTime(now), tag],
      );
    }
  }
}
