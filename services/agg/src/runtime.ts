import type { Pool } from 'mysql2/promise';
import { silentLogger } from '@igpms/shared';
import { Aggregator, type AggregatorOptions, type MaintenanceReport, type RunReport } from './job.js';

export interface AggServiceOptions extends AggregatorOptions {
  /** How often to build tiers and copy events. */
  intervalMs?: number;
  /** How often to maintain partitions. Also runs at start. */
  maintenanceMs?: number;
}

export interface AggServiceHandle {
  readonly aggregator: Aggregator;
  runOnce(): Promise<RunReport>;
  maintain(): Promise<MaintenanceReport>;
  stop(): Promise<void>;
}

/**
 * Runs the aggregation job on a timer (SDD 2.1). Runs never overlap; a run
 * that fails is logged and tried again at the next tick.
 */
export function startAggregator(pool: Pool, opts: AggServiceOptions = {}): AggServiceHandle {
  const log = opts.logger ?? silentLogger;
  const now = opts.now ?? Date.now;
  const agg = new Aggregator(pool, opts);
  const maintenanceMs = opts.maintenanceMs ?? 86_400_000;
  let lastMaintenance = -Infinity;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;

  const tick = () => {
    running = running.then(async () => {
      if (stopped) return;
      try {
        const r = await agg.runOnce();
        if (r.tiers.chunks > 0 || r.dirtyBuckets > 0) log.info('aggregation run', { ...r });
        if (now() - lastMaintenance >= maintenanceMs) {
          const m = await agg.maintain();
          if (m.skipped === undefined) lastMaintenance = now();
          log.info('partition maintenance', { ...m });
        }
      } catch (err) {
        log.error('aggregation run failed', { err: String(err) });
      }
    });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 60_000);

  return {
    aggregator: agg,
    runOnce: () => agg.runOnce(),
    maintain: () => agg.maintain(),
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
