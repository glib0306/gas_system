/**
 * Import service entry point (SRS 7.3). Common settings plus:
 *   IGPMS_IMPORT_INBOX     folder with dock/<source>/ and access/<source>/ (required)
 *   IGPMS_IMPORT_ARCHIVE   where imported files go (required)
 *   IGPMS_IMPORT_REJECTED  where unreadable files go (required)
 *   IGPMS_IMPORT_SCAN_MS   default 30000
 *   IGPMS_IMPORT_SETTLE_MS a file must be unchanged this long before it is read, default 10000
 *   IGPMS_IMPORT_MAX_MB    default 50
 * Runs on the active server only.
 */
import {
  Env,
  acquireActiveLock,
  commonConfig,
  connectAsync,
  endAsync,
  instanceId,
  poolFromConfig,
  requestStop,
  runService,
  startHeartbeat,
} from '@igpms/shared';
import { startImporter } from './runtime.js';
import { MysqlImportStore } from './store.js';

runService('import', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  const inbox = env.str('IGPMS_IMPORT_INBOX');
  const archive = env.str('IGPMS_IMPORT_ARCHIVE');
  const rejected = env.str('IGPMS_IMPORT_REJECTED');
  const scanMs = env.int('IGPMS_IMPORT_SCAN_MS', 30_000, 1000, 3_600_000);
  const settleMs = env.int('IGPMS_IMPORT_SETTLE_MS', 10_000, 0, 600_000);
  const maxMb = env.int('IGPMS_IMPORT_MAX_MB', 50, 1, 1024);
  if (inbox !== '' && (inbox === archive || inbox === rejected)) env.problem('IGPMS_IMPORT_ARCHIVE and IGPMS_IMPORT_REJECTED must differ from IGPMS_IMPORT_INBOX');
  env.done();

  const pool = poolFromConfig(c);
  const lock = await acquireActiveLock(pool, `igpms_active_import_${c.site}`, { log, onLost: () => requestStop('active lock lost') });
  const client = await connectAsync(c.mqttUrl, { clientId: `igpms-import-${c.site}-${instanceId().replace(/[^\w-]/g, '-')}`, ...c.mqttOptions });
  const importer = startImporter({ store: new MysqlImportStore(pool), inbox, archive, rejected, scanMs, settleMs, maxBytes: maxMb * 1024 * 1024, logger: log });
  const stopBeat = startHeartbeat(client, c.site, 'import', () => ({ ...importer.totals() }));
  return {
    stop: async () => {
      stopBeat();
      await importer.stop();
      await endAsync(client);
      await lock.release();
      await pool.end();
    },
  };
});
