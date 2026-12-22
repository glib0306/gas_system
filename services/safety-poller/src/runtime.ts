import { type IClientOptions, type MqttClient } from 'mqtt';
import { connectAsync, endAsync, publishAsync } from '@igpms/shared';
import { silentLogger, topics, type GatewayBatch, type Logger, type SourceStatus } from '@igpms/shared';
import { ModbusTcpClient, type ModbusClientOptions } from './modbus.js';
import { decode, planReads, pointQualities, requestFor, type PointReading, type ReadRequest, type SafetyPoint } from './points.js';

/** A read-only connection to a safety controller. Modbus TCP now; OPC UA once the controller is chosen (HDD 17, item 1). */
export interface SafetySource {
  readonly connected: boolean;
  connect(): Promise<void>;
  close(): void;
  /** Reads every point. A failed read marks its points not ok; a lost connection throws. */
  read(points: readonly SafetyPoint[]): Promise<Map<number, PointReading>>;
}

export class ModbusSource implements SafetySource {
  private readonly client: ModbusTcpClient;
  private plan: { key: string; reads: ReadRequest[] } | undefined;

  constructor(opts: ModbusClientOptions) {
    this.client = new ModbusTcpClient(opts);
  }

  get connected(): boolean {
    return this.client.connected;
  }

  connect(): Promise<void> {
    return this.client.connect();
  }

  close(): void {
    this.client.close();
  }

  async read(points: readonly SafetyPoint[]): Promise<Map<number, PointReading>> {
    const key = points.map((p) => p.channelId).join(',');
    if (this.plan?.key !== key) this.plan = { key, reads: planReads(points.map((p) => p.address)) };
    const results = new Map<ReadRequest, (number | boolean)[] | undefined>();
    for (const r of this.plan.reads) {
      try {
        const data =
          r.fc === 1
            ? await this.client.readCoils(r.start, r.count)
            : r.fc === 2
              ? await this.client.readDiscreteInputs(r.start, r.count)
              : r.fc === 3
                ? await this.client.readHoldingRegisters(r.start, r.count)
                : await this.client.readInputRegisters(r.start, r.count);
        results.set(r, data);
      } catch (err) {
        // A Modbus exception (for example a wrong address) fails only this read.
        if ((err as { code?: string }).code === 'EXCEPTION') results.set(r, undefined);
        else throw err;
      }
    }
    const out = new Map<number, PointReading>();
    for (const p of points) {
      const req = requestFor(p.address, this.plan.reads) as ReadRequest;
      const data = results.get(req);
      out.set(p.channelId, data === undefined ? { value: null, ok: false } : { value: decode(p.address, req, data), ok: true });
    }
    return out;
  }
}

export interface SafetyPollerOptions {
  site: string;
  mqttUrl: string;
  mqttOptions?: IClientOptions;
  /** safety_systems.tag, used in the topic and as the batch's source. */
  systemTag: string;
  pollMs?: number;
  points: readonly SafetyPoint[];
  source: SafetySource;
  /** With no good poll for this long, the controller is reported offline. */
  offlineAfterMs?: number;
  now?: () => number;
  logger?: Logger;
}

export interface SafetyPollerStats {
  polls: number;
  failures: number;
  online: boolean;
  lastGoodPoll: number | null;
}

export interface SafetyPollerHandle {
  readonly client: MqttClient;
  stats(): SafetyPollerStats;
  stop(): Promise<void>;
}

/**
 * Safety interface poller (SDD 2.1, HDD 4.2). Reads the safety controller
 * every pollMs and publishes on sc/<tag>/data, in the gateway batch format,
 * so ingest treats both sources the same way. When the link fails it
 * publishes offline status, and ingest marks every channel of the controller
 * COMM_LOST (HDD 4.3). The broker publishes the same status if the poller
 * itself stops (Last Will).
 */
export async function startSafetyPoller(opts: SafetyPollerOptions): Promise<SafetyPollerHandle> {
  const now = opts.now ?? Date.now;
  const log = opts.logger ?? silentLogger;
  const pollMs = opts.pollMs ?? 500;
  const offlineAfter = opts.offlineAfterMs ?? Math.max(1000, 2 * pollMs);
  const t = topics(opts.site);
  const dataTopic = t.scData(opts.systemTag);
  const statusTopic = t.scStatus(opts.systemTag);
  const offline: SourceStatus = { state: 'offline' };

  const client = await connectAsync(opts.mqttUrl, {
    clientId: `igpms-poller-${opts.systemTag}`,
    will: { topic: statusTopic, payload: Buffer.from(JSON.stringify(offline)), qos: 1, retain: true },
    ...opts.mqttOptions,
  });

  let seq = 0;
  let online: boolean | undefined;
  const stats: SafetyPollerStats = { polls: 0, failures: 0, online: false, lastGoodPoll: null };
  const startedAt = now();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const setOnline = (state: boolean) => {
    if (online === state) return;
    online = state;
    stats.online = state;
    const status: SourceStatus = { state: state ? 'online' : 'offline' };
    client.publish(statusTopic, JSON.stringify(status), { qos: 1, retain: true });
    if (state) log.info('safety controller online', { system: opts.systemTag });
    else log.error('safety controller link lost', { system: opts.systemTag });
  };

  const pollOnce = async () => {
    stats.polls++;
    const start = now();
    try {
      if (!opts.source.connected) await opts.source.connect();
      const readings = await opts.source.read(opts.points);
      const ts = new Date(now()).toISOString();
      const q = pointQualities(opts.points, readings);
      const batch: GatewayBatch = {
        gw: opts.systemTag,
        seq: seq++,
        sent: ts,
        samples: opts.points.map((p) => {
          const r = q.get(p.channelId) as { v: number | null; q: GatewayBatch['samples'][number]['q']; state?: string };
          return { tag: p.channelId, ts, v: r.v, q: r.q, ...(r.state !== undefined && { state: r.state }) };
        }),
      };
      client.publish(dataTopic, JSON.stringify(batch), { qos: 1 });
      stats.lastGoodPoll = start;
      setOnline(true);
    } catch (err) {
      stats.failures++;
      opts.source.close();
      log.warn('safety controller poll failed', { system: opts.systemTag, err: String(err) });
      // Brief glitches are not reported. Ingest's stale timeout covers the gap.
      if (start - (stats.lastGoodPoll ?? startedAt) >= offlineAfter) setOnline(false);
    }
  };

  const schedule = () => {
    if (stopped) return;
    const started = now();
    running = pollOnce().finally(() => {
      if (stopped) return;
      timer = setTimeout(schedule, Math.max(0, pollMs - (now() - started)));
    });
  };
  schedule();

  return {
    client,
    stats: () => ({ ...stats }),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await running;
      opts.source.close();
      // A planned stop also means no data: tell ingest, then disconnect.
      await publishAsync(client, statusTopic, JSON.stringify(offline), { qos: 1, retain: true });
      await endAsync(client);
    },
  };
}
