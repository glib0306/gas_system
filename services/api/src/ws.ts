import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { WebSocketServer, type WebSocket } from 'ws';
import { qualityName, silentLogger, type Logger, type ProcBatch, type SourceStatus } from '@igpms/shared';
import { parseCookies, SESSION_COOKIE } from './app.js';
import type { AiBusMessage, AlarmBusMessage, BusEvents, Heartbeat, IncidentMessage, NotifyMessage } from './bus.js';
import { HealthTracker, HEARTBEAT_TIMEOUT_MS, isLiveTopic, maySubscribe, StateTracker, type LiveTopic, type ServiceState } from './liveEvents.js';
import { loadDueTasks } from './maintenance.js';
import { loadSafetySystems, loadVentilation } from './plant.js';
import { DEFAULT_POLICY, loadPermissions, loadSession, type SessionPolicy } from './sessions.js';

export const WS_PATH = '/api/v1/ws';

/** Close codes sent to the client. */
export const WsClose = { SESSION_ENDED: 4401, SHUTDOWN: 1001 } as const;

export interface WsBus {
  on<K extends keyof BusEvents>(event: K, fn: (...args: BusEvents[K]) => void): unknown;
  off<K extends keyof BusEvents>(event: K, fn: (...args: BusEvents[K]) => void): unknown;
}

export interface WsOptions {
  pool: Pool;
  bus: WsBus;
  /** Origins allowed to open a socket. By default the Origin host must equal the Host header. */
  allowedOrigins?: string[];
  telemetryMs?: number;
  sessionCheckMs?: number;
  /** Channel to zone map refresh. */
  channelRefreshMs?: number;
  /** Telemetry is skipped for a client whose send buffer is above this. Alarms are always sent. */
  maxBufferedBytes?: number;
  sessionPolicy?: SessionPolicy;
  now?: () => number;
  logger?: Logger;
  /** Ventilation and safety system poll while someone subscribes to plant. Default 5 s. */
  plantPollMs?: number;
  /** Due maintenance poll while someone subscribes to maintenance. Default 60 s. */
  maintenancePollMs?: number;
  /** Service heartbeat check. Default 5 s; a service is down after heartbeatTimeoutMs without one. */
  healthCheckMs?: number;
  heartbeatTimeoutMs?: number;
}

interface Client {
  ws: WebSocket;
  token: string;
  userId: number;
  username: string;
  /** Zones the user may see, or null for all. */
  allowedZones: Set<number> | null;
  telemetryZones: Set<number> | 'all' | null;
  alarms: boolean;
  /** Holds incident.manage, leak.confirm or alarm.view and asked for incidents. */
  incidents: boolean;
  mayIncidents: boolean;
  perms: Set<string>;
  /** sensors, plant, ai, maintenance, system (liveEvents.ts). */
  topics: Set<LiveTopic>;
  pending: Map<number, unknown>;
}

/** Rule details added to alarm events for clients. */
export interface RuleInfo {
  ruleType: string;
  setpoint: number | null;
  message: string;
  operatorAction: string;
  advisory: boolean;
  latching: boolean;
  channelTag: string | null;
  unit: string | null;
  zoneCode: string | null;
  zoneName: string | null;
}

/** Message type for an alarm transition (SDD 7.4). */
export function alarmEventType(from: string, to: string, cause: string): string {
  if (from === 'NORMAL' && to !== 'NORMAL') return 'alarm.created';
  if (cause === 'ack') return 'alarm.acknowledged';
  if (to === 'NORMAL') return 'alarm.resolved';
  return 'alarm.state_changed';
}

/**
 * WebSocket push for live values and alarms (SDD 7.3). Authenticated by the
 * session cookie during the upgrade. Telemetry is coalesced per client every
 * 250 ms, keeping the newest value per channel. Alarm events go out at once.
 */
export function attachWebSocket(server: Server, opts: WsOptions): { close(): void; clients(): number; services(): ServiceState[] } {
  const { pool, bus } = opts;
  const now = opts.now ?? Date.now;
  const log = opts.logger ?? silentLogger;
  const policy = opts.sessionPolicy ?? DEFAULT_POLICY;
  const maxBuffered = opts.maxBufferedBytes ?? 1_000_000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const clients = new Set<Client>();
  let channelZone = new Map<number, number>();
  let ruleInfo = new Map<number, RuleInfo>();

  const refreshChannels = async () => {
    try {
      const [rows] = await pool.query<RowDataPacket[]>('SELECT c.id, d.zone_id FROM channels c JOIN devices d ON d.id = c.device_id');
      channelZone = new Map(rows.map((r) => [r.id as number, r.zone_id as number]));
      const [rules] = await pool.query<RowDataPacket[]>(
        `SELECT r.id, r.rule_type, r.setpoint, r.message, r.operator_action, r.advisory, r.latching, c.tag, c.unit, z.code, z.name
           FROM alarm_rules r LEFT JOIN channels c ON c.id = r.channel_id
           LEFT JOIN devices d ON d.id = c.device_id LEFT JOIN zones z ON z.id = d.zone_id`,
      );
      ruleInfo = new Map(
        rules.map((r) => [
          r.id as number,
          {
            ruleType: r.rule_type as string,
            setpoint: r.setpoint as number | null,
            message: r.message as string,
            operatorAction: r.operator_action as string,
            advisory: r.advisory === 1,
            latching: r.latching === 1,
            channelTag: r.tag as string | null,
            unit: r.unit as string | null,
            zoneCode: r.code as string | null,
            zoneName: r.name as string | null,
          },
        ]),
      );
    } catch (err) {
      log.warn('channel map refresh failed', { err: String(err) });
    }
  };
  void refreshChannels();

  const originOk = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (origin === undefined) return true; // Not a browser. Browsers always send Origin on WebSocket.
    if (opts.allowedOrigins !== undefined) return opts.allowedOrigins.includes(origin);
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  const reject = (socket: Duplex, status: number, text: string) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== WS_PATH) return; // Leave other paths to other handlers.
    void (async () => {
      try {
        if (!originOk(req)) return reject(socket, 403, 'Forbidden');
        const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        const session = token === undefined ? undefined : await loadSession(pool, token, now(), policy);
        if (session === undefined || (session.mfaRequired && !session.mfaPassed)) return reject(socket, 401, 'Unauthorized');
        const perms = await loadPermissions(pool, session.userId);
        const mayIncidents = ['incident.manage', 'leak.confirm', 'alarm.view', 'monitor.view'].some((p) => perms.has(p));
        const all = perms.has('monitor.view') || perms.has('alarm.view');
        const own = perms.has('monitor.view_own') || perms.has('alarm.view_own');
        if (!all && !own) return reject(socket, 403, 'Forbidden');
        let allowedZones: Set<number> | null = null;
        if (!all) {
          const [rows] = await pool.query<RowDataPacket[]>('SELECT id FROM zones WHERE responsible_user_id = ?', [session.userId]);
          allowedZones = new Set(rows.map((r) => r.id as number));
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          const c: Client = { ws, token: token as string, userId: session.userId, username: session.username, allowedZones, telemetryZones: null, alarms: false, incidents: false, mayIncidents, perms, topics: new Set(), pending: new Map() };
          clients.add(c);
          ws.on('message', (data) => onClientMessage(c, data.toString()));
          ws.on('close', () => clients.delete(c));
          ws.on('error', () => clients.delete(c));
          send(c, { type: 'hello', userId: session.userId, time: new Date(now()).toISOString() });
        });
      } catch (err) {
        log.error('websocket upgrade failed', { err: String(err) });
        reject(socket, 500, 'Internal Server Error');
      }
    })();
  };
  server.on('upgrade', onUpgrade);

  const send = (c: Client, msg: unknown) => {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  };

  function onClientMessage(c: Client, text: string): void {
    let msg: { op?: unknown; channels?: unknown };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return send(c, { type: 'error', code: 'BAD_MESSAGE' });
    }
    if ((msg.op !== 'subscribe' && msg.op !== 'unsubscribe') || !Array.isArray(msg.channels)) return send(c, { type: 'error', code: 'BAD_MESSAGE' });
    const on = msg.op === 'subscribe';
    for (const ch of msg.channels) {
      if (ch === 'alarms') c.alarms = on;
      else if (ch === 'incidents') {
        if (!c.mayIncidents) return send(c, { type: 'error', code: 'FORBIDDEN', channel: ch });
        c.incidents = on;
      }
      else if (isLiveTopic(ch)) {
        if (!maySubscribe(ch, c.perms)) return send(c, { type: 'error', code: 'FORBIDDEN', channel: ch });
        if (on) c.topics.add(ch);
        else c.topics.delete(ch);
      } else if (ch === 'telemetry') c.telemetryZones = on ? 'all' : null;
      else if (typeof ch === 'string' && /^zone:\d+$/.test(ch)) {
        const z = Number(ch.slice(5));
        if (on) {
          if (c.telemetryZones === 'all') continue;
          c.telemetryZones ??= new Set();
          c.telemetryZones.add(z);
        } else if (c.telemetryZones instanceof Set) c.telemetryZones.delete(z);
      } else return send(c, { type: 'error', code: 'UNKNOWN_CHANNEL', channel: ch });
    }
    send(c, { type: 'subscribed', alarms: c.alarms, incidents: c.incidents, topics: [...c.topics].sort(), telemetry: c.telemetryZones instanceof Set ? [...c.telemetryZones] : c.telemetryZones });
  }

  const zoneVisible = (c: Client, zone: number | null | undefined) => c.allowedZones === null || (zone != null && c.allowedZones.has(zone));

  /** Sends an event to clients subscribed to the topic that may see one of its zones. null zone: site-wide. */
  const publishLive = (topic: LiveTopic, zoneId: number | null, msg: Record<string, unknown>) => {
    for (const c of clients) if (c.topics.has(topic) && (zoneId === null || zoneVisible(c, zoneId))) send(c, msg);
  };

  const qualities = new StateTracker<string>();
  const onProc = (batch: ProcBatch) => {
    if (!Array.isArray(batch.samples)) return;
    for (const s of batch.samples) {
      const change = qualities.set(String(s.channelId), qualityName(s.quality));
      if (change === undefined) continue;
      const zoneId = channelZone.get(s.channelId) ?? null;
      if (zoneId === null) continue;
      publishLive('sensors', zoneId, { type: 'sensor.status_changed', channelId: s.channelId, zoneId, from: change.from, to: change.to, ts: new Date(s.ts).toISOString() });
    }
    for (const c of clients) {
      if (c.telemetryZones === null) continue;
      for (const s of batch.samples) {
        const zone = channelZone.get(s.channelId);
        if (zone === undefined || !zoneVisible(c, zone)) continue;
        if (c.telemetryZones !== 'all' && !c.telemetryZones.has(zone)) continue;
        c.pending.set(s.channelId, { channelId: s.channelId, zoneId: zone, ts: new Date(s.ts).toISOString(), value: s.value, quality: qualityName(s.quality), flags: s.flags });
      }
    }
  };

  const onAlarm = (msg: AlarmBusMessage) => {
    if (!Array.isArray(msg.events)) return;
    for (const c of clients) {
      if (!c.alarms) continue;
      for (const e of msg.events) {
        if (!zoneVisible(c, e.zoneId)) continue;
        // Rule text and names come with the event, so a client can show a new
        // alarm before the alarm service has stored it (alarmId may be null).
        send(c, { type: alarmEventType(e.from, e.to, e.cause), alarm: { ...ruleInfo.get(e.ruleId), ...e, ts: new Date(e.ts).toISOString() } });
      }
    }
  };
  // Push notifications go to every open session of the user they are for,
  // whatever the session subscribed to.
  const onNotify = (username: string, n: NotifyMessage) => {
    for (const c of clients) if (c.username === username) send(c, { type: 'notification', notification: n });
  };
  const onIncident = (msg: IncidentMessage) => {
    if (msg?.incident === undefined || (msg.type !== 'incident.created' && msg.type !== 'incident.updated')) return;
    for (const c of clients) if (c.incidents) send(c, { type: msg.type, incident: msg.incident });
  };
  // Gateway and safety poller links. The channels behind a lost link go stale
  // on their own; this event says why, in one message.
  const links = new StateTracker<'online' | 'offline'>();
  const onSourceStatus = (kind: 'gw' | 'sc', tag: string, st: SourceStatus) => {
    const change = links.set(`${kind}:${tag}`, st.state);
    if (change === undefined) return;
    void (async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        kind === 'gw'
          ? 'SELECT g.id AS source_id, c.id, d.zone_id FROM gateways g LEFT JOIN devices d ON d.gateway_id = g.id LEFT JOIN channels c ON c.device_id = d.id WHERE g.tag = ?'
          : 'SELECT s.id AS source_id, c.id, d.zone_id FROM safety_systems s LEFT JOIN devices d ON d.safety_system_id = s.id LEFT JOIN channels c ON c.device_id = d.id WHERE s.tag = ?',
        [tag],
      );
      if (rows.length === 0) return; // Not a configured source.
      const channels = rows.filter((r) => r.id !== null).map((r) => ({ channelId: r.id as number, zoneId: r.zone_id as number }));
      const type = st.state === 'offline' ? 'sensor.communication_lost' : 'sensor.communication_restored';
      const base = { type, sourceType: kind === 'gw' ? 'gateway' : 'safety_system', sourceId: rows[0]?.source_id as number, tag, ts: new Date(now()).toISOString() };
      for (const c of clients) {
        if (!c.topics.has('sensors')) continue;
        const visible = channels.filter((x) => zoneVisible(c, x.zoneId));
        if (c.allowedZones !== null && visible.length === 0) continue;
        send(c, { ...base, channelIds: visible.map((x) => x.channelId), zoneIds: [...new Set(visible.map((x) => x.zoneId))] });
      }
    })().catch((err) => log.warn('link event failed', { err: String(err) }));
  };

  // Active AI findings (watch, anomaly, sensor fault). The AI service never publishes shadow results.
  const onAi = (msg: AiBusMessage) => {
    for (const p of msg.predictions) {
      publishLive('ai', p.zoneId ?? null, { type: 'ai.anomaly_detected', advisory: true, prediction: { ...p, ts: msg.ts } });
    }
  };

  const health = new HealthTracker(opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS);
  const onSys = (h: Heartbeat) => {
    const change = health.beat(h.service, typeof h.instance === 'string' ? h.instance : null, now());
    if (change !== undefined) publishLive('system', null, { type: 'system.health_changed', ...change });
  };
  const healthTimer = setInterval(() => {
    for (const change of health.check(now())) publishLive('system', null, { type: 'system.health_changed', ...change });
  }, opts.healthCheckMs ?? 5000);

  // Plant and maintenance states come from the database, so they are polled,
  // and only while someone listens. With no listener the trackers reset, and
  // the first poll after that only primes them.
  const listening = (t: LiveTopic) => [...clients].some((c) => c.topics.has(t));
  const vents = new StateTracker<string>();
  const safety = new StateTracker<string>();
  let plantBusy = false;
  const pollPlant = async () => {
    if (!listening('plant')) {
      vents.reset();
      safety.reset();
      return;
    }
    if (plantBusy) return;
    plantBusy = true;
    try {
      const t = now();
      const [vs, ss] = await Promise.all([loadVentilation(pool, t), loadSafetySystems(pool, t)]);
      for (const ch of vents.sync(vs.map((v) => [String(v.id), v.status]))) {
        const v = vs.find((x) => String(x.id) === ch.key);
        if (v !== undefined) publishLive('plant', v.zone.id, { type: 'ventilation.status_changed', from: ch.from, to: ch.to, ventilation: v });
      }
      const linkState = (x: { status: string; stale: boolean }) => (x.stale ? 'stale' : x.status);
      for (const ch of safety.sync(ss.map((x) => [String(x.id), linkState(x)]))) {
        const x = ss.find((y) => String(y.id) === ch.key);
        if (x !== undefined) publishLive('plant', null, { type: 'safety_system.status_changed', from: ch.from, to: ch.to, safetySystem: x });
      }
    } catch (err) {
      log.warn('plant poll failed', { err: String(err) });
    } finally {
      plantBusy = false;
    }
  };
  const plantTimer = setInterval(() => void pollPlant(), opts.plantPollMs ?? 5000);

  const due = new StateTracker<'due' | 'overdue'>();
  let dueBusy = false;
  const pollDue = async () => {
    if (!listening('maintenance')) {
      due.reset();
      return;
    }
    if (dueBusy) return;
    dueBusy = true;
    try {
      const today = new Date(now()).toISOString().slice(0, 10);
      const tasks = await loadDueTasks(pool, today);
      for (const ch of due.sync(tasks.map((x) => [String(x.id), x.overdue ? 'overdue' : 'due']))) {
        const task = tasks.find((x) => String(x.id) === ch.key);
        if (task !== undefined) publishLive('maintenance', task.zoneId, { type: 'maintenance.due', task });
      }
    } catch (err) {
      log.warn('maintenance poll failed', { err: String(err) });
    } finally {
      dueBusy = false;
    }
  };
  const dueTimer = setInterval(() => void pollDue(), opts.maintenancePollMs ?? 60_000);

  bus.on('proc', onProc);
  bus.on('sourceStatus', onSourceStatus);
  bus.on('ai', onAi);
  bus.on('sys', onSys);
  bus.on('alarm', onAlarm);
  bus.on('notify', onNotify);
  bus.on('incident', onIncident);

  const flushTimer = setInterval(() => {
    for (const c of clients) {
      if (c.pending.size === 0) continue;
      const samples = [...c.pending.values()];
      c.pending.clear();
      // A slow client misses some telemetry but never alarms; the next
      // flush carries the newest values anyway.
      if (c.ws.bufferedAmount > maxBuffered) continue;
      send(c, { type: 'telemetry.updated', samples });
    }
  }, opts.telemetryMs ?? 250);

  const sessionTimer = setInterval(() => {
    for (const c of clients) {
      loadSession(pool, c.token, now(), policy, false)
        .then((s) => {
          if (s === undefined) c.ws.close(WsClose.SESSION_ENDED, 'session ended');
        })
        .catch(() => {});
    }
  }, opts.sessionCheckMs ?? 60_000);

  const refreshTimer = setInterval(() => void refreshChannels(), opts.channelRefreshMs ?? 60_000);

  return {
    clients: () => clients.size,
    services: () => health.list(),
    close() {
      clearInterval(flushTimer);
      clearInterval(healthTimer);
      clearInterval(plantTimer);
      clearInterval(dueTimer);
      bus.off('sourceStatus', onSourceStatus);
      bus.off('ai', onAi);
      bus.off('sys', onSys);
      clearInterval(sessionTimer);
      clearInterval(refreshTimer);
      bus.off('proc', onProc);
      bus.off('alarm', onAlarm);
      bus.off('notify', onNotify);
      bus.off('incident', onIncident);
      server.off('upgrade', onUpgrade);
      for (const c of clients) c.ws.close(WsClose.SHUTDOWN, 'server shutting down');
      wss.close();
    },
  };
}
