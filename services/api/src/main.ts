/**
 * API service entry point. Runs on both application servers. Settings:
 * the common ones (see commonConfig in @igpms/shared) plus
 *   IGPMS_HTTP_HOST           default 0.0.0.0
 *   IGPMS_HTTP_PORT           default 8443
 *   IGPMS_TLS_CERT_FILE, IGPMS_TLS_KEY_FILE   server certificate from the site CA
 *   IGPMS_ALLOW_PLAIN_HTTP    1 to run without TLS (development only)
 *   IGPMS_MFA_KEY_FILE        32-byte key for stored TOTP secrets, raw or base64
 *   IGPMS_ALLOWED_ORIGINS     comma-separated WebSocket origins (default: same host)
 *   IGPMS_WEB_ROOT            built web client to serve at / (services/web/out)
 */
import { Env, commonConfig, poolFromConfig, runService, startHeartbeat } from '@igpms/shared';
import { Bus } from './bus.js';
import { startApi } from './server.js';

function mfaKey(buf: Buffer | undefined): Buffer | undefined {
  if (buf === undefined) return undefined;
  if (buf.length === 32) return buf;
  const b = Buffer.from(buf.toString('utf8').trim(), 'base64');
  if (b.length === 32) return b;
  throw new Error('IGPMS_MFA_KEY_FILE must hold 32 bytes, raw or base64');
}

runService('api', async (log) => {
  const env = new Env();
  const c = commonConfig(env);
  const host = env.str('IGPMS_HTTP_HOST', '0.0.0.0');
  const port = env.int('IGPMS_HTTP_PORT', 8443, 1, 65535);
  const plain = env.bool('IGPMS_ALLOW_PLAIN_HTTP');
  const cert = env.file('IGPMS_TLS_CERT_FILE', !plain);
  const key = env.file('IGPMS_TLS_KEY_FILE', !plain);
  const mfa = env.file('IGPMS_MFA_KEY_FILE', false);
  // Gateways fetch /gateways/{id}/config with a client certificate from the site CA. Browsers send none.
  const gatewayCa = env.file('IGPMS_GATEWAY_CA_FILE', false);
  const origins = env.optional('IGPMS_ALLOWED_ORIGINS');
  const webRoot = env.optional('IGPMS_WEB_ROOT');
  const planDir = env.optional('IGPMS_PLAN_DIR');
  env.done();
  if (plain) log.warn('running without TLS; development only');
  if (mfa === undefined) log.warn('IGPMS_MFA_KEY_FILE not set; users with MFA cannot log in');

  const pool = poolFromConfig(c);
  const bus = await Bus.connect(c.mqttUrl, c.site, c.mqttOptions);
  const key32 = mfaKey(mfa);
  const api = await startApi({
    pool,
    bus,
    host,
    port,
    logger: log,
    ...(!plain && { tls: { cert, key, ...(gatewayCa !== undefined && { ca: gatewayCa, requestCert: true, rejectUnauthorized: false }) } }),
    ...(key32 !== undefined && { mfaKey: key32 }),
    mfaIssuer: `IGPMS ${c.site}`,
    ...(webRoot !== undefined && { webRoot }),
    ...(planDir !== undefined && { planDir }),
    ...(origins !== undefined && { allowedOrigins: origins.split(',').map((o) => o.trim()) }),
  });
  const stopBeat = startHeartbeat(bus.client, c.site, 'api', () => ({ url: api.url }));
  return {
    stop: async () => {
      stopBeat();
      await api.close();
      await bus.close();
      await pool.end();
    },
  };
});
