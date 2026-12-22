import { createServer, type AddressInfo } from 'net';
import aedes from 'aedes';
import { type MqttClient } from 'mqtt';
import { connectAsync, endAsync, subscribeAsync } from '@igpms/shared';
import type { ProcessedSample, SourceStatus } from '@igpms/shared';
import type { IngestChannel, IngestStore } from '../../services/ingest/src/index.js';
import type { AlarmSnapshot, AlarmStore, OpenAlarm, StoredRule, Transition } from '../../services/alarm/src/index.js';

/** In-process MQTT broker on a free localhost port. Stands in for Mosquitto in tests. */
export async function startBroker(): Promise<{ url: string; close(): Promise<void> }> {
  const broker = aedes();
  const server = createServer(broker.handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `mqtt://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve) => broker.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Collects JSON messages on a topic and waits for one that matches. */
export class TopicRecorder<T> {
  readonly messages: { at: number; body: T }[] = [];
  private waiters: { pred: (m: T) => boolean; resolve: (r: { at: number; body: T }) => void }[] = [];

  private constructor(readonly client: MqttClient) {}

  static async open<T>(url: string, topic: string): Promise<TopicRecorder<T>> {
    const client = await connectAsync(url, { clientId: `rec-${Math.random().toString(36).slice(2)}` });
    const rec = new TopicRecorder<T>(client);
    client.on('message', (_t: string, payload: Buffer) => {
      const m = { at: Date.now(), body: JSON.parse(payload.toString('utf8')) as T };
      rec.messages.push(m);
      rec.waiters = rec.waiters.filter((w) => {
        if (!w.pred(m.body)) return true;
        w.resolve(m);
        return false;
      });
    });
    await subscribeAsync(client, topic, { qos: 1 });
    return rec;
  }

  /** Resolves with the first message after `since` that matches. */
  waitFor(pred: (m: T) => boolean, timeoutMs = 5000, since = 0): Promise<{ at: number; body: T }> {
    const found = this.messages.find((m) => m.at >= since && pred(m.body));
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching message within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  close(): Promise<void> {
    return endAsync(this.client);
  }
}

export class MemoryIngestStore implements IngestStore {
  rows: ProcessedSample[] = [];
  statuses: { sourceType: string; tag: string; status: SourceStatus }[] = [];
  fail = false;

  constructor(private readonly channels: IngestChannel[]) {}

  async loadChannels(): Promise<IngestChannel[]> {
    return this.channels;
  }

  async write(samples: ProcessedSample[]): Promise<void> {
    if (this.fail) throw new Error('database down');
    this.rows.push(...samples);
  }

  async updateSourceStatus(sourceType: 'gw' | 'sc', tag: string, status: SourceStatus): Promise<void> {
    this.statuses.push({ sourceType, tag, status });
  }
}

export class MemoryAlarmStore implements AlarmStore {
  applied: { ruleId: number; alarmId: number; transitions: Transition[]; snapshot: AlarmSnapshot }[] = [];
  private nextId = 1;

  constructor(
    public rules: StoredRule[],
    private readonly open: OpenAlarm[] = [],
  ) {}

  async loadRules(): Promise<StoredRule[]> {
    return this.rules;
  }

  async loadOpenAlarms(): Promise<OpenAlarm[]> {
    return this.open;
  }

  async applyTransitions(rule: StoredRule, alarmId: number | null, transitions: Transition[], snapshot: AlarmSnapshot): Promise<number | null> {
    let id = alarmId;
    for (const t of transitions) {
      id ??= this.nextId++;
      this.applied.push({ ruleId: rule.id, alarmId: id, transitions: [t], snapshot });
      if (t.to === 'NORMAL') id = null;
    }
    return id;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}
