/**
 * Aggregation job entry point. Common settings plus optional
 * IGPMS_AGG_INTERVAL_MS (default 60000). Runs on the active server only.
 * It connects to MQTT only for its heartbeat.
 */
import { connectAsync, endAsync, Env, acquireActiveLock, commonConfig, instanceId, poolFromConfig, requestStop, runService, startHeartbeat } from '@igpms/shared';
import { startAggregator } from './runtime.js';

runService('agg', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  const intervalMs = env.int('IGPMS_AGG_INTERVAL_MS', 60_000, 5_000, 3_600_000);
  env.done();

  const pool = poolFromConfig(c);
  const lock = await acquireActiveLock(pool, `igpms_active_agg_${c.site}`, { log, onLost: () => requestStop('active lock lost') });
  const agg = startAggregator(pool, { intervalMs, logger: log });
  const client = await connectAsync(c.mqttUrl, { clientId: `igpms-agg-${c.site}-${instanceId().replace(/[^\w-]/g, '-')}`, ...c.mqttOptions });
  const stopBeat = startHeartbeat(client, c.site, 'agg');
  return {
    stop: async () => {
      stopBeat();
      await agg.stop();
      await endAsync(client);
      await lock.release();
      await pool.end();
    },
  };
});
