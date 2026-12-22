import { readFileSync } from 'fs';
import { hostname } from 'os';
import type { IClientOptions, MqttClient } from 'mqtt';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { jsonLogger, type Logger } from './log.js';
import { createIgpmsPool } from './pool.js';
import { topics } from './topics.js';

/**
 * Service start-up support: configuration from environment variables,
 * TLS options, the "active one only" lock (SDD 2.1), the sys heartbeat
 * (SDD 3.1) and clean shutdown on SIGTERM.
 */

/**
 * Reads configuration from the environment and collects every problem, so a
 * misconfigured service reports all of them at once. Secrets can be given as
 * NAME_FILE (a path) instead of NAME, which keeps them out of the process
 * environment.
 */
export class Env {
  private readonly problems: string[] = [];

  constructor(private readonly vars: NodeJS.ProcessEnv = process.env) {}

  private raw(name: string): string | undefined {
    const v = this.vars[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  }

  str(name: string, def?: string): string {
    const v = this.raw(name) ?? def;
    if (v === undefined) {
      this.problems.push(`${name} is required`);
      return '';
    }
    return v;
  }

  optional(name: string): string | undefined {
    return this.raw(name);
  }

  int(name: string, def: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    const v = this.raw(name);
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      this.problems.push(`${name} must be an integer from ${min} to ${max}`);
      return def;
    }
    return n;
  }

  bool(name: string, def = false): boolean {
    const v = this.raw(name);
    if (v === undefined) return def;
    if (['1', 'true', 'yes'].includes(v.toLowerCase())) return true;
    if (['0', 'false', 'no'].includes(v.toLowerCase())) return false;
    this.problems.push(`${name} must be true or false`);
    return def;
  }

  /** Contents of the file named by NAME (a path). */
  file(name: string, required = true): Buffer | undefined {
    const path = this.raw(name);
    if (path === undefined) {
      if (required) this.problems.push(`${name} is required`);
      return undefined;
    }
    try {
      return readFileSync(path);
    } catch (err) {
      this.problems.push(`${name}: cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
      return undefined;
    }
  }

  /** A secret from NAME_FILE (preferred) or NAME. */
  secret(name: string, required = true): string | undefined {
    if (this.raw(`${name}_FILE`) !== undefined) return this.file(`${name}_FILE`)?.toString('utf8').trim();
    const v = this.raw(name);
    if (v === undefined && required) this.problems.push(`${name}_FILE or ${name} is required`);
    return v;
  }

  problem(message: string): void {
    this.problems.push(message);
  }

  /** Throws one error listing every problem found so far. */
  done(): void {
    if (this.problems.length > 0) throw new ConfigError(this.problems);
  }
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`configuration problems:\n  ${problems.join('\n  ')}`);
    this.name = 'ConfigError';
  }
}

export interface CommonConfig {
  site: string;
  mqttUrl: string;
  mqttOptions: IClientOptions;
  dbUrl: string;
  dbCa: Buffer | undefined;
}

/**
 * Settings every server service shares:
 *   IGPMS_SITE                site code, for example S01
 *   IGPMS_MQTT_URL            default mqtts://127.0.0.1:8883
 *   IGPMS_MQTT_CA_FILE, IGPMS_MQTT_CERT_FILE, IGPMS_MQTT_KEY_FILE
 *                             site CA and this service's client certificate (SDD 3.3);
 *                             required for mqtts
 *   IGPMS_DB_URL_FILE or IGPMS_DB_URL   mysql://user:password@host:3306/igpms_db
 *   IGPMS_DB_CA_FILE          CA for MySQL TLS (optional)
 */
export function commonConfig(env: Env, opts: { db?: boolean } = {}): CommonConfig {
  const site = env.str('IGPMS_SITE');
  const mqttUrl = env.str('IGPMS_MQTT_URL', 'mqtts://127.0.0.1:8883');
  const tls = mqttUrl.startsWith('mqtts:');
  const mqttOptions: IClientOptions = {};
  if (tls) {
    const ca = env.file('IGPMS_MQTT_CA_FILE');
    const cert = env.file('IGPMS_MQTT_CERT_FILE');
    const key = env.file('IGPMS_MQTT_KEY_FILE');
    Object.assign(mqttOptions, { ca, cert, key, rejectUnauthorized: true });
  }
  const dbUrl = opts.db === false ? '' : (env.secret('IGPMS_DB_URL') ?? '');
  const dbCa = env.file('IGPMS_DB_CA_FILE', false);
  if (site !== '' && !/^[A-Za-z0-9_-]{1,16}$/.test(site)) env.problem('IGPMS_SITE must be 1-16 letters, digits, _ or -');
  return { site, mqttUrl, mqttOptions, dbUrl, dbCa };
}

export function poolFromConfig(c: CommonConfig): Pool {
  return createIgpmsPool(c.dbUrl, c.dbCa === undefined ? {} : { ssl: { ca: c.dbCa.toString('utf8'), rejectUnauthorized: true } });
}

export const instanceId = () => `${hostname()}:${process.pid}`;

/**
 * Publishes a heartbeat on the sys topic every 5 seconds (SDD 3.1), with
 * whatever status the service reports.
 */
export function startHeartbeat(client: MqttClient, site: string, service: string, status: () => Record<string, unknown> = () => ({}), everyMs = 5000): () => void {
  const topic = topics(site).sys;
  const beat = () => {
    if (!client.connected) return;
    client.publish(topic, JSON.stringify({ service, instance: instanceId(), ts: new Date().toISOString(), ...status() }), { qos: 1 });
  };
  beat();
  const timer = setInterval(beat, everyMs);
  return () => clearInterval(timer);
}

export interface ActiveLock {
  release(): Promise<void>;
}

/**
 * Waits until this instance holds the named MySQL lock, for services that
 * run on the active server only (SDD 2.1, 11.3). The lock lives as long as
 * its connection. If the connection drops (database restart, network), the
 * service keeps running, because alarms must not depend on the database,
 * and tries to take the lock again. If another instance has taken it
 * meanwhile, onLost is called and the service should stop.
 */
export async function acquireActiveLock(
  pool: Pool,
  name: string,
  opts: { log?: Logger; retryMs?: number; checkMs?: number; onLost: () => void },
): Promise<ActiveLock> {
  const log = opts.log;
  const retryMs = opts.retryMs ?? 5000;
  const checkMs = opts.checkMs ?? 2000;
  let conn: PoolConnection | undefined;
  let released = false;

  /** 1: got it; 0: someone else holds it; undefined: database unreachable. */
  const tryTake = async (): Promise<0 | 1 | undefined> => {
    try {
      const c = await pool.getConnection();
      const [[r]] = await c.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS ok', [name]);
      if (r?.ok === 1) {
        conn = c;
        return 1;
      }
      c.release();
      return 0;
    } catch {
      return undefined;
    }
  };

  let logged = false;
  for (;;) {
    const r = await tryTake();
    if (r === 1) break;
    if (!logged) {
      log?.info(r === 0 ? 'standby: another instance is active' : 'database unreachable, waiting for the active lock', { lock: name });
      logged = true;
    }
    await new Promise((res) => setTimeout(res, retryMs));
  }
  log?.info('active lock acquired', { lock: name });

  let checking = false;
  const timer = setInterval(() => {
    if (checking || released) return;
    checking = true;
    void (async () => {
      try {
        if (conn !== undefined) {
          const [[r]] = await conn.query<RowDataPacket[]>('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine', [name]);
          if (r?.mine === 1) return;
          throw new Error('lock not held by this connection');
        }
      } catch {
        conn?.destroy();
        conn = undefined;
      }
      // The lock connection is gone. Take the lock again if nobody else has.
      const r = await tryTake();
      if (r === 1) log?.warn('active lock re-acquired after connection loss', { lock: name });
      else if (r === 0) {
        released = true;
        clearInterval(timer);
        log?.error('active lock taken by another instance; stopping', { lock: name });
        opts.onLost();
      }
    })().finally(() => {
      checking = false;
    });
  }, checkMs);

  return {
    release: async () => {
      released = true;
      clearInterval(timer);
      if (conn !== undefined) {
        await conn.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => {});
        conn.release();
        conn = undefined;
      }
    },
  };
}

/**
 * Runs a service: logs start-up, stops cleanly on SIGTERM or SIGINT, and
 * exits non-zero on a start-up failure or an unexpected error, so systemd
 * restarts it. stop() gets 10 seconds before the process is ended anyway.
 */
let stopCurrent: ((code: number, why: string) => void) | undefined;

export function runService(service: string, start: (log: Logger) => Promise<{ stop(): Promise<void> }>): void {
  const log = jsonLogger(service);
  let stopping = false;
  let handle: { stop(): Promise<void> } | undefined;

  const shutdown = (code: number, why: string) => {
    if (stopping) return;
    stopping = true;
    log.info('stopping', { why });
    const force = setTimeout(() => {
      log.error('stop timed out');
      process.exit(1);
    }, 10_000);
    force.unref();
    (handle?.stop() ?? Promise.resolve())
      .catch((err: unknown) => log.error('error while stopping', { err: String(err) }))
      .finally(() => process.exit(code));
  };

  stopCurrent = shutdown;
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('unhandledRejection', (err) => {
    log.error('unhandled rejection', { err: String((err as Error)?.stack ?? err) });
    shutdown(1, 'unhandled rejection');
  });
  process.on('uncaughtException', (err) => {
    log.error('uncaught exception', { err: String(err.stack ?? err) });
    shutdown(1, 'uncaught exception');
  });

  log.info('starting', { instance: instanceId(), node: process.version });
  start(log)
    .then((h) => {
      handle = h;
      log.info('started');
      if (stopping) void h.stop();
    })
    .catch((err: unknown) => {
      log.error('start-up failed', { err: err instanceof ConfigError ? err.message : String((err as Error)?.stack ?? err) });
      process.exit(1);
    });
}

/** Lets a running service ask to be stopped (for example when its active lock is lost). */
export function requestStop(why: string, code = 1): void {
  if (stopCurrent !== undefined) stopCurrent(code, why);
  else process.exit(code);
}
