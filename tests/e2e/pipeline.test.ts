import { promises as fsp } from 'fs';

const { mkdtemp, readdir, rmdir } = fsp;
import { tmpdir } from 'os';
import { join } from 'path';
import { Flag, Quality, topics, type ProcBatch } from '@igpms/shared';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { startAlarmService, type AlarmMessage, type AlarmServiceHandle, type StoredRule } from '../../services/alarm/src/index.js';
import { GatewaySimulator } from '../../services/gateway-sim/src/index.js';
import { startIngest, type IngestChannel, type IngestHandle } from '../../services/ingest/src/index.js';
import { MemoryAlarmStore, MemoryIngestStore, TopicRecorder, percentile, sleep, startBroker } from '../support/harness.js';

/**
 * Gateway simulator -> MQTT -> ingest -> proc -> alarm service -> alarm topic.
 * Covers SDD 2.2 and 2.3, and HDD section 14 tests 3, 6 and 7.
 */

const SITE = 'S01';
const GW = 'S01-A01-GW-001';
const CH4 = 101; // %LEL, 0-100
const H2S = 102; // ppm, 0-50

const channels: IngestChannel[] = [
  { id: CH4, sourceTag: GW, rangeMin: 0, rangeMax: 100, staleTimeoutMs: 5000, calibrationDue: null, enabled: true },
  { id: H2S, sourceTag: GW, rangeMin: 0, rangeMax: 50, staleTimeoutMs: 5000, calibrationDue: null, enabled: true },
];

const base = { version: 1, zoneId: 1, latching: false, onDelayMs: 0, offDelayMs: 0 } as const;
const rules: StoredRule[] = [
  { ...base, id: 1, channelId: CH4, type: 'HIGH', priority: 'HIGH', setpoint: 20, deadband: 2 },
  {
    ...base,
    id: 2,
    channelId: CH4,
    type: 'QUALITY',
    priority: 'MEDIUM',
    qualityMask: (1 << Quality.BAD) | (1 << Quality.STALE) | (1 << Quality.COMM_LOST),
  },
  { ...base, id: 3, channelId: H2S, type: 'HIGH', priority: 'CRITICAL', latching: true, setpoint: 10, deadband: 1 },
];

let broker: Awaited<ReturnType<typeof startBroker>>;
let journalDir: string;
let ingestStore: MemoryIngestStore;
let alarmStore: MemoryAlarmStore;
let ingest: IngestHandle;
let alarms: AlarmServiceHandle;
let sim: GatewaySimulator;
let alarmRec: TopicRecorder<AlarmMessage>;
let procRec: TopicRecorder<ProcBatch>;

const isEvent = (ruleId: number, to: string) => (m: AlarmMessage) => m.events.some((e) => e.ruleId === ruleId && e.to === to);
const procHas = (channelId: number, pred: (s: ProcBatch['samples'][number]) => boolean) => (m: ProcBatch) =>
  m.samples.some((s) => s.channelId === channelId && pred(s));

beforeEach(async () => {
  broker = await startBroker();
  journalDir = await mkdtemp(join(tmpdir(), 'igpms-e2e-'));
  ingestStore = new MemoryIngestStore(channels);
  alarmStore = new MemoryAlarmStore(rules);
  const t = topics(SITE);
  alarmRec = await TopicRecorder.open<AlarmMessage>(broker.url, t.alarm);
  procRec = await TopicRecorder.open<ProcBatch>(broker.url, t.proc);
  ingest = await startIngest({ site: SITE, mqttUrl: broker.url, store: ingestStore, journalDir, buffer: { flushMs: 100 } });
  alarms = await startAlarmService({ site: SITE, mqttUrl: broker.url, store: alarmStore, tickMs: 100 });
  sim = new GatewaySimulator({
    site: SITE,
    gateway: GW,
    mqttUrl: broker.url,
    scanMs: 1000,
    channels: [
      { id: CH4, rangeMin: 0, rangeMax: 100, value: 5 },
      { id: H2S, rangeMin: 0, rangeMax: 50, value: 1 },
    ],
  });
  await sim.start();
  await procRec.waitFor(procHas(CH4, (s) => s.quality === Quality.GOOD), 5000);
});

afterEach(async () => {
  await sim.stop().catch(() => {});
  await alarms.stop();
  await ingest.stop();
  await alarmRec.close();
  await procRec.close();
  await broker.close();
  await rmdir(journalDir, { recursive: true });
});

describe('end-to-end pipeline', () => {
  it('shows a gas alarm on the alarm topic within 2 seconds (SRS NFR-018)', async () => {
    const latencies: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      sim.setValue(CH4, 35);
      const raised = await alarmRec.waitFor(isEvent(1, 'UNACK_ACTIVE'), 5000, t0);
      latencies.push(raised.at - t0);
      alarms.ack(1, 9);
      const t1 = Date.now();
      sim.setValue(CH4, 5);
      await alarmRec.waitFor(isEvent(1, 'NORMAL'), 5000, t1);
    }
    const p95 = percentile(latencies, 95);
    console.log(`alarm display delay (ms): ${latencies.join(', ')}; p95 ${p95}`);
    expect(p95).toBeLessThan(2000);
  });

  it('carries the timing fields for latency measurement (SDD 2.3)', async () => {
    const t0 = Date.now();
    sim.setValue(H2S, 20);
    const m = await alarmRec.waitFor(isEvent(3, 'UNACK_ACTIVE'), 5000, t0);
    expect(m.body.sent).not.toBeNull();
    expect(m.body.tIng).toBeGreaterThanOrEqual(m.body.sent as number);
    expect(m.body.tAlm).toBeGreaterThanOrEqual(m.body.tIng as number);
    expect(m.body.events[0]).toMatchObject({ ruleId: 3, channelId: H2S, zoneId: 1, priority: 'CRITICAL' });
  });

  it('treats a 2 mA fault current as BAD, raises the quality alarm, and keeps the gas alarm active', async () => {
    const t0 = Date.now();
    sim.setValue(CH4, 35);
    await alarmRec.waitFor(isEvent(1, 'UNACK_ACTIVE'), 5000, t0);

    const t1 = Date.now();
    sim.setCurrent(CH4, 2.0);
    const proc = await procRec.waitFor(procHas(CH4, (s) => s.quality === Quality.BAD), 5000, t1);
    expect(proc.body.samples.find((s) => s.channelId === CH4)?.value).toBeNull();
    await alarmRec.waitFor(isEvent(2, 'UNACK_ACTIVE'), 5000, t1);

    await sleep(1500);
    expect(alarms.point(1)?.state).toBe('UNACK_ACTIVE');
    expect(alarmRec.messages.some((m) => m.at >= t1 && isEvent(1, 'UNACK_RTN')(m.body))).toBe(false);
  });

  it('marks channels COMM_LOST through the Last Will when a gateway drops, then backfills', async () => {
    const t0 = Date.now();
    sim.crash();
    const lost = await procRec.waitFor(procHas(CH4, (s) => s.quality === Quality.COMM_LOST), 5000, t0);
    expect(lost.body.samples.map((s) => s.channelId).sort()).toEqual([CH4, H2S]);
    await alarmRec.waitFor(isEvent(2, 'UNACK_ACTIVE'), 5000, t0);

    sim.scanOnce();
    sim.scanOnce();
    const t1 = Date.now();
    await sim.reconnect();
    await procRec.waitFor(procHas(CH4, (s) => s.quality === Quality.GOOD), 5000, t1);
    await sleep(300);

    const backfilled = ingestStore.rows.filter((r) => (r.flags & Flag.BACKFILLED) !== 0);
    expect(backfilled).toHaveLength(4);
    // Backfill goes to the database only, never to the live proc topic.
    expect(procRec.messages.some((m) => m.body.samples.some((s) => s.source === 'backfill'))).toBe(false);
  });

  it('marks channels STALE when a connected gateway stops sending', async () => {
    sim.pause();
    const t0 = Date.now();
    const stale = await procRec.waitFor(procHas(CH4, (s) => s.quality === Quality.STALE), 8000, t0);
    // Stale timeout is 5 s, the sweep runs every 500 ms.
    expect(stale.at - t0).toBeLessThan(5000 + 1000 + 1000);
    await alarmRec.waitFor(isEvent(2, 'UNACK_ACTIVE'), 5000, t0);
  });

  it('reports a cleanly stopped gateway as COMM_LOST and records it offline', async () => {
    const t0 = Date.now();
    await sim.stop();
    await procRec.waitFor(procHas(CH4, (s) => s.quality === Quality.COMM_LOST), 5000, t0);
    expect(ingestStore.statuses[ingestStore.statuses.length - 1]).toMatchObject({ sourceType: 'gw', tag: GW, status: { state: 'offline' } });
  });

  it('loses no rows during a database outage', async () => {
    await ingest.stop();
    ingest = await startIngest({
      site: SITE,
      mqttUrl: broker.url,
      store: ingestStore,
      journalDir,
      buffer: { flushMs: 100, maxMemory: 2, maxBatch: 2 },
    });
    const tRestart = Date.now();
    ingestStore.fail = true;
    await sleep(3500);
    expect(ingest.buffer.stats.journaled).toBeGreaterThan(0);
    expect((await readdir(journalDir)).length).toBeGreaterThan(0);

    ingestStore.fail = false;
    await sleep(1000);
    sim.pause();
    await sleep(500);
    expect(await readdir(journalDir)).toEqual([]);
    expect(ingest.buffer.stats.replayed).toBe(ingest.buffer.stats.journaled);

    // Every live sample published since the restart is in the store.
    const stored = new Set(ingestStore.rows.map((r) => `${r.channelId}@${r.ts}`));
    const published = procRec.messages
      .filter((m) => m.at >= tRestart && m.body.source === GW)
      .flatMap((m) => m.body.samples.map((s) => `${s.channelId}@${s.ts}`));
    expect(published.length).toBeGreaterThanOrEqual(6);
    expect(published.filter((k) => !stored.has(k))).toEqual([]);
  });

  it('stores every alarm transition', async () => {
    const t0 = Date.now();
    sim.setValue(H2S, 20);
    await alarmRec.waitFor(isEvent(3, 'UNACK_ACTIVE'), 5000, t0);
    alarms.ack(3, 9);
    const t1 = Date.now();
    sim.setValue(H2S, 1);
    await alarmRec.waitFor(isEvent(3, 'LATCHED'), 5000, t1);
    alarms.reset(3, 9);
    await alarms.drain();
    const path = alarmStore.applied.filter((a) => a.ruleId === 3).map((a) => a.transitions[0]?.to);
    expect(path).toEqual(['UNACK_ACTIVE', 'ACK_ACTIVE', 'LATCHED', 'NORMAL']);
  });
});
