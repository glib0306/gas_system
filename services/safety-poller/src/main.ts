/**
 * Safety interface poller entry point. Common settings plus
 * IGPMS_SAFETY_SYSTEM, the safety_systems.tag to read. One process per
 * safety controller. Runs on the active server only.
 */
import { Env, acquireActiveLock, commonConfig, poolFromConfig, requestStop, runService, startHeartbeat } from '@igpms/shared';
import { loadSafetySystem } from './config.js';
import { parseModbusEndpoint } from './modbus.js';
import { ModbusSource, startSafetyPoller } from './runtime.js';

runService('safety-poller', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  const tag = env.str('IGPMS_SAFETY_SYSTEM');
  env.done();

  const pool = poolFromConfig(c);
  const lock = await acquireActiveLock(pool, `igpms_active_poller_${c.site}_${tag}`, { log, onLost: () => requestStop('active lock lost') });
  const sys = await loadSafetySystem(pool, tag);
  // The poller needs the database only for its configuration and the lock.
  if (sys.protocol !== 'modbus_tcp') throw new Error(`safety system ${tag} uses ${sys.protocol}, which this release does not support yet (SDD 4.5)`);
  const poller = await startSafetyPoller({
    site: c.site,
    mqttUrl: c.mqttUrl,
    mqttOptions: c.mqttOptions,
    systemTag: sys.tag,
    pollMs: sys.pollMs,
    points: sys.points,
    source: new ModbusSource(parseModbusEndpoint(sys.endpoint)),
    logger: log,
  });
  log.info('polling safety controller', { system: sys.tag, endpoint: sys.endpoint, points: sys.points.length, pollMs: sys.pollMs });
  const stopBeat = startHeartbeat(poller.client, c.site, 'safety-poller', () => ({ system: sys.tag, ...poller.stats() }));
  return {
    stop: async () => {
      stopBeat();
      await poller.stop();
      await lock.release();
      await pool.end();
    },
  };
});
