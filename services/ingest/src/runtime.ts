import { type IClientOptions, type MqttClient } from 'mqtt';
import { connectAsync, endAsync, subscribeAsync } from '@igpms/shared';
import {
  parseIsoUtc,
  parseSourceStatus,
  parseSourceTopic,
  silentLogger,
  topics,
  type Logger,
  type ProcBatch,
  type ProcessedSample,
} from '@igpms/shared';
import type { IngestChannel, IngestStore } from './mysqlStore.js';
import { processBatch, type ChannelConfig } from './processBatch.js';
import { SequenceTracker } from './sequenceTracker.js';
import { StaleTracker } from './staleTracker.js';
import { WriteBuffer, type WriteBufferOptions } from './writeBuffer.js';

export interface IngestOptions {
  site: string;
  mqttUrl: string;
  mqttOptions?: IClientOptions;
  store: IngestStore;
  journalDir: string;
  sweepMs?: number;
  /** Overrides for the database write buffer (SDD 6.3). */
  buffer?: Omit<WriteBufferOptions, 'journalDir' | 'logger'>;
  now?: () => number;
  logger?: Logger;
}

export interface IngestStats {
  batches: number;
  samples: number;
  rejects: number;
  duplicates: number;
  badMessages: number;
}

export interface IngestHandle {
  readonly stats: IngestStats;
  readonly buffer: WriteBuffer;
  readonly client: MqttClient;
  stop(): Promise<void>;
}

/**
 * The ingest service (SDD 2.1, 4). Subscribes to gateway and safety poller
 * topics, validates and assigns quality, publishes live and synthetic samples
 * on the proc topic, and queues every sample for the database.
 */
export async function startIngest(opts: IngestOptions): Promise<IngestHandle> {
  const now = opts.now ?? Date.now;
  const log = opts.logger ?? silentLogger;
  const t = topics(opts.site);
  const channels: IngestChannel[] = await opts.store.loadChannels();
  const config = new Map<number, ChannelConfig>(channels.map((c) => [c.id, c]));
  const stale = new StaleTracker(
    channels.map((c) => ({ id: c.id, sourceId: c.sourceTag, staleTimeoutMs: c.staleTimeoutMs })),
    now(),
  );
  const sequences = new SequenceTracker();
  const buffer = new WriteBuffer(opts.store, { ...opts.buffer, journalDir: opts.journalDir, logger: log });
  const stats: IngestStats = { batches: 0, samples: 0, rejects: 0, duplicates: 0, badMessages: 0 };

  // A persistent session (clean: false) under a fixed client ID: while no copy
  // is connected, as during a failover, the broker queues the gateways' QoS 1
  // batches, and whichever copy connects next receives them (SDD 11.3).
  const client = await connectAsync(opts.mqttUrl, { clientId: `igpms-ingest-${opts.site}`, clean: false, ...opts.mqttOptions });

  const publishProc = (source: string, sent: number, samples: ProcessedSample[]) => {
    if (samples.length === 0) return;
    const msg: ProcBatch = { source, sent, tIng: now(), samples };
    client.publish(t.proc, JSON.stringify(msg), { qos: 0 });
  };

  client.on('message', (topic: string, payload: Buffer) => {
    const st = parseSourceTopic(opts.site, topic);
    if (st === undefined) return;
    let body: unknown;
    try {
      body = JSON.parse(payload.toString('utf8'));
    } catch {
      stats.badMessages++;
      log.warn('message is not JSON', { topic });
      return;
    }

    if (st.kind === 'status') {
      const status = parseSourceStatus(body);
      if (status === undefined) {
        stats.badMessages++;
        return;
      }
      const synth = stale.sourceStatus(st.source, status.state === 'online', now());
      publishProc('ingest', now(), synth);
      buffer.add(synth);
      opts.store.updateSourceStatus(st.sourceType, st.source, status, now()).catch((err) => log.error('status update failed', { error: String(err) }));
      if (status.state === 'offline') log.warn('source offline', { source: st.source, channels: synth.length });
      return;
    }

    const source = st.kind === 'backfill' ? 'backfill' : 'live';
    const result = processBatch(body, { channels: config, sequences, now: now(), source });
    stats.batches++;
    stats.samples += result.samples.length;
    for (const r of result.rejects) {
      if (r.reason === 'DUPLICATE_BATCH') stats.duplicates++;
      else stats.rejects++;
    }
    if (result.rejects.length > 0 && result.rejects[0]?.reason !== 'DUPLICATE_BATCH') {
      log.warn('samples rejected', { topic, rejects: result.rejects.slice(0, 5) });
    }
    if (source === 'live') {
      for (const s of result.samples) stale.observe(s);
      publishProc(st.source, parseIsoUtc((body as { sent?: unknown }).sent) ?? now(), result.samples);
    }
    buffer.add(result.samples);
  });

  await subscribeAsync(client, t.ingestSubscriptions, { qos: 1 });
  buffer.start();
  const sweep = setInterval(() => {
    const synth = stale.sweep(now());
    if (synth.length > 0) log.warn('channels stale', { count: synth.length });
    publishProc('ingest', now(), synth);
    buffer.add(synth);
  }, opts.sweepMs ?? 500);

  log.info('ingest started', { channels: channels.length });
  return {
    stats,
    buffer,
    client,
    async stop() {
      clearInterval(sweep);
      await endAsync(client);
      await buffer.stop();
    },
  };
}
