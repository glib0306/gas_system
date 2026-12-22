/**
 * Ingest service entry point. Settings: the common ones (see commonConfig
 * in @igpms/shared) plus IGPMS_JOURNAL_DIR, a local directory for the
 * database outage journal (SDD 6.3). Runs on the active server only.
 */
import { Env, acquireActiveLock, commonConfig, poolFromConfig, requestStop, runService, startHeartbeat } from '@igpms/shared';
import { MysqlIngestStore } from './mysqlStore.js';
import { startIngest } from './runtime.js';

runService('ingest', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  const journalDir = env.str('IGPMS_JOURNAL_DIR');
  env.done();

  const pool = poolFromConfig(c);
  const lock = await acquireActiveLock(pool, `igpms_active_ingest_${c.site}`, { log, onLost: () => requestStop('active lock lost') });
  const ingest = await startIngest({ site: c.site, mqttUrl: c.mqttUrl, mqttOptions: c.mqttOptions, store: new MysqlIngestStore(pool), journalDir, logger: log });
  const stopBeat = startHeartbeat(ingest.client, c.site, 'ingest', () => ({ ...ingest.stats, buffer: ingest.buffer.stats }));
  return {
    stop: async () => {
      stopBeat();
      await ingest.stop();
      await lock.release();
      await pool.end();
    },
  };
});
