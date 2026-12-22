/**
 * Alarm service entry point. Common settings only (see commonConfig in
 * @igpms/shared). Runs on the active server only.
 */
import { Env, acquireActiveLock, commonConfig, poolFromConfig, requestStop, runService, startHeartbeat } from '@igpms/shared';
import { startAlarmService } from './runtime.js';
import { MysqlAlarmStore } from './store.js';

runService('alarm', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  env.done();

  const pool = poolFromConfig(c);
  const lock = await acquireActiveLock(pool, `igpms_active_alarm_${c.site}`, { log, onLost: () => requestStop('active lock lost') });
  const alarms = await startAlarmService({ site: c.site, mqttUrl: c.mqttUrl, mqttOptions: c.mqttOptions, store: new MysqlAlarmStore(pool), logger: log });
  const stopBeat = startHeartbeat(alarms.client, c.site, 'alarm');
  return {
    stop: async () => {
      stopBeat();
      await alarms.stop();
      await lock.release();
      await pool.end();
    },
  };
});
