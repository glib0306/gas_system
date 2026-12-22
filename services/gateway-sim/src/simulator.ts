import { type MqttClient } from 'mqtt';
import { connectAsync, endAsync, publishAsync } from '@igpms/shared';
import {
  NAMUR_NE43,
  convertCurrent,
  qualityName,
  topics,
  type FaultBand,
  type GatewayBatch,
  type GatewaySample,
  type QualityName,
  type SourceStatus,
} from '@igpms/shared';

export interface SimChannel {
  id: number;
  rangeMin: number;
  rangeMax: number;
  /** Starting value in engineering units. */
  value: number;
  bands?: readonly FaultBand[];
}

export interface GatewaySimulatorOptions {
  site: string;
  gateway: string;
  mqttUrl: string;
  channels: SimChannel[];
  scanMs?: number;
  /** Simulated clock error, reported to ingest and added to sample timestamps. */
  clockOffsetMs?: number;
  /** Random noise as a fraction of span, applied to GOOD values. */
  noise?: number;
  now?: () => number;
}

interface ChannelState {
  cfg: SimChannel;
  v: number | null;
  q: QualityName;
  mA: number | undefined;
}

/**
 * Simulated edge gateway (SDD 13). Publishes sample batches like the real
 * gateway agent: Last Will "offline" status, increasing sequence numbers,
 * fault and inhibit currents, and a local buffer sent on the backfill topic
 * after an outage.
 */
export class GatewaySimulator {
  private client: MqttClient | undefined;
  private timer: NodeJS.Timeout | undefined;
  private seq = 0;
  private readonly state = new Map<number, ChannelState>();
  private readonly offlineBuffer: GatewaySample[] = [];
  private readonly t;
  private readonly now: () => number;
  /** Number of batches published, live and backfill. */
  published = 0;

  constructor(private readonly opts: GatewaySimulatorOptions) {
    this.t = topics(opts.site);
    this.now = opts.now ?? Date.now;
    for (const cfg of opts.channels) this.state.set(cfg.id, { cfg, v: cfg.value, q: 'GOOD', mA: undefined });
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  async start(): Promise<void> {
    await this.connect();
    this.timer ??= setInterval(() => this.scanOnce(), this.opts.scanMs ?? 1000);
  }

  /** Sets an engineering value, as a digital (Modbus) input would report it. */
  setValue(channelId: number, value: number): void {
    const st = this.channel(channelId);
    st.v = value;
    st.q = 'GOOD';
    st.mA = undefined;
  }

  /** Sets a loop current. The fault bands decide the value and quality, as on the real gateway. */
  setCurrent(channelId: number, mA: number): void {
    const st = this.channel(channelId);
    const r = convertCurrent(mA, st.cfg.rangeMin, st.cfg.rangeMax, st.cfg.bands ?? NAMUR_NE43);
    st.v = r.value;
    st.q = qualityName(r.quality);
    st.mA = mA;
  }

  /** Reads every channel once and publishes, or buffers when disconnected. */
  scanOnce(): void {
    const ts = new Date(this.now() + (this.opts.clockOffsetMs ?? 0)).toISOString();
    const noise = this.opts.noise ?? 0;
    const samples: GatewaySample[] = [...this.state.values()].map((st) => {
      let v = st.v;
      if (v !== null && st.q === 'GOOD' && noise > 0) v += (Math.random() - 0.5) * noise * (st.cfg.rangeMax - st.cfg.rangeMin);
      const s: GatewaySample = { tag: st.cfg.id, ts, v, q: st.q };
      if (st.mA !== undefined) s.mA = st.mA;
      return s;
    });
    if (this.client?.connected) this.publishBatch(this.t.gwData(this.opts.gateway), samples);
    else this.offlineBuffer.push(...samples);
  }

  /** Stops scanning but stays connected, as a hung gateway application would. */
  pause(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Clean shutdown: publishes offline status, then disconnects. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.client?.connected) {
      await publishAsync(this.client, this.t.gwStatus(this.opts.gateway), JSON.stringify({ state: 'offline' } satisfies SourceStatus), {
        qos: 1,
        retain: true,
      });
    }
    await (this.client && endAsync(this.client));
    this.client = undefined;
  }

  /** Drops the network connection without a DISCONNECT packet, so the broker sends the Last Will. */
  crash(): void {
    // mqtt 4 does not declare the socket in its types, but every client has one.
    (this.client as unknown as { stream?: { destroy(): void } } | undefined)?.stream?.destroy();
    this.client?.end(true);
    this.client = undefined;
  }

  /** Reconnects after crash() and sends buffered samples on the backfill topic. */
  async reconnect(): Promise<void> {
    await this.connect();
    const chunk = 5000;
    while (this.offlineBuffer.length > 0) {
      this.publishBatch(this.t.gwBackfill(this.opts.gateway), this.offlineBuffer.splice(0, chunk));
    }
  }

  private async connect(): Promise<void> {
    const statusTopic = this.t.gwStatus(this.opts.gateway);
    this.client = await connectAsync(this.opts.mqttUrl, {
      clientId: `sim-${this.opts.gateway}`,
      reconnectPeriod: 0,
      will: { topic: statusTopic, payload: Buffer.from(JSON.stringify({ state: 'offline' })), qos: 1, retain: true },
    });
    const status: SourceStatus = { state: 'online', clockOffsetMs: this.opts.clockOffsetMs ?? 0, bufferFillPct: 0 };
    await publishAsync(this.client, statusTopic, JSON.stringify(status), { qos: 1, retain: true });
  }

  private publishBatch(topic: string, samples: GatewaySample[]): void {
    const batch: GatewayBatch = { gw: this.opts.gateway, seq: ++this.seq, sent: new Date(this.now()).toISOString(), samples };
    if (this.opts.clockOffsetMs !== undefined) batch.clockOffsetMs = this.opts.clockOffsetMs;
    this.client?.publish(topic, JSON.stringify(batch), { qos: 1 });
    this.published++;
  }

  private channel(id: number): ChannelState {
    const st = this.state.get(id);
    if (st === undefined) throw new Error(`simulator has no channel ${id}`);
    return st;
  }
}
