/**
 * Notification service entry point. Common settings plus:
 *   IGPMS_NOTIFY_POLL_MS       default 2000
 *   IGPMS_NOTIFY_MAX_ATTEMPTS  default 5
 *   IGPMS_SMTP_URL             smtp://host[:port] or smtps://host[:port]; without it mail is not sent (and recorded as failed)
 *   IGPMS_SMTP_FROM            sender address, required with IGPMS_SMTP_URL
 *   IGPMS_SMTP_REQUIRE_TLS     default true: refuse a server without STARTTLS
 *   IGPMS_SMTP_CA_FILE         CA for the mail server certificate (optional)
 *   IGPMS_SMTP_USER, IGPMS_SMTP_PASSWORD (or _FILE)   optional login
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
import { startNotifier } from './runtime.js';
import { mqttPush, smtpSender } from './senders.js';
import { MysqlNotifyStore } from './store.js';

runService('notify', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  const pollMs = env.int('IGPMS_NOTIFY_POLL_MS', 2000, 500, 60_000);
  const maxAttempts = env.int('IGPMS_NOTIFY_MAX_ATTEMPTS', 5, 1, 20);
  const smtpUrl = env.optional('IGPMS_SMTP_URL');
  const from = smtpUrl === undefined ? undefined : env.str('IGPMS_SMTP_FROM');
  const requireTls = env.bool('IGPMS_SMTP_REQUIRE_TLS', true);
  const ca = env.file('IGPMS_SMTP_CA_FILE', false);
  const user = env.optional('IGPMS_SMTP_USER');
  const password = user === undefined ? undefined : env.secret('IGPMS_SMTP_PASSWORD', false);
  env.done();

  const smtp =
    smtpUrl === undefined
      ? undefined
      : smtpSender({ url: smtpUrl, from: from as string, requireTls, ...(ca !== undefined && { ca }), ...(user !== undefined && { user, password: password ?? '' }) });
  if (smtp === undefined) log.warn('IGPMS_SMTP_URL not set; mail notifications will be recorded as failed');

  const pool = poolFromConfig(c);
  const lock = await acquireActiveLock(pool, `igpms_active_notify_${c.site}`, { log, onLost: () => requestStop('active lock lost') });
  const client = await connectAsync(c.mqttUrl, { clientId: `igpms-notify-${c.site}-${instanceId().replace(/[^\w-]/g, '-')}`, ...c.mqttOptions });
  const notifier = startNotifier({
    store: new MysqlNotifyStore(pool),
    senders: { ...(smtp !== undefined && { mail: smtp.send }), push: mqttPush(client, c.site) },
    pollMs,
    maxAttempts,
    logger: log,
  });
  const stopBeat = startHeartbeat(client, c.site, 'notify', () => ({ ...notifier.totals(), mail: smtp !== undefined }));
  return {
    stop: async () => {
      stopBeat();
      await notifier.stop();
      smtp?.close();
      await endAsync(client);
      await lock.release();
      await pool.end();
    },
  };
});
