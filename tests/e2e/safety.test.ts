import { promises as fsp } from 'fs';

const { mkdtemp, rmdir } = fsp;
import { tmpdir } from 'os';
import { join } from 'path';
import { Quality, topics, type ProcBatch, type SourceStatus } from '@igpms/shared';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { startAlarmService, type AlarmMessage, type AlarmServiceHandle, type StoredRule } from '../../services/alarm/src/index.js';
import { startIngest, type IngestChannel, type IngestHandle } from '../../services/ingest/src/index.js';
import { ModbusSource, parseAddress, parseModbusEndpoint, startSafetyPoller, type SafetyPoint, type SafetyPollerHandle } from '../../services/safety-poller/src/index.js';
import { FakeModbusServer } from '../support/modbusServer.js';
import { MemoryAlarmStore, MemoryIngestStore, TopicRecorder, startBroker } from '../support/harness.js';

/**
 * Simulated F&G safety controller -> Modbus TCP (read only) -> safety poller
 * -> MQTT -> ingest -> alarm service. Covers HDD section 14 tests 5 and 6:
 * no write ever reaches the controller, and a lost link shows COMM_LOST.
 */

const SITE = 'S01';
const SC = 'S01-SC-001';
const PV = 301; // H2S ppm 0-50, input registers 0-1 as float
const ALM = 302; // controller's own high alarm, discrete input 0
const FLT = 303; // detector fault, discrete input 1
const INH = 304; // detector inhibit, discrete input 2

const points: SafetyPoint[] = [
  { channelId: PV, deviceId: 30, param: 'PV', address: parseAddress('ir:0:f32') },
  { channelId: ALM, deviceId: 30, param: 'ALM', address: parseAddress('di:0') },
  { channelId: FLT, deviceId: 30, param: 'FLT', address: parseAddress('di:1') },
  { channelId: INH, deviceId: 30, param: 'INH', address: parseAddress('di:2') },
];
const channels: IngestChannel[] = [
  { id: PV, sourceTag: SC, rangeMin: 0, rangeMax: 50, staleTimeoutMs: 5000, calibrationDue: null, enabled: true },
  ...[ALM, FLT, INH].map((id) => ({ id, sourceTag: SC, rangeMin: 0, rangeMax: 1, staleTimeoutMs: 5000, calibrationDue: null, enabled: true })),
];
const base = { version: 1, zoneId: 1, latching: false, onDelayMs: 0, offDelayMs: 0 } as const;
const rules: StoredRule[] = [
  // Advisory IGPMS rule on the safety-wired PV, and the controller's own alarm state.
  { ...base, id: 31, channelId: PV, type: 'HIGH', priority: 'HIGH', setpoint: 10, deadband: 1 },
  { ...base, id: 32, channelId: ALM, type: 'DISCRETE', priority: 'CRITICAL', discreteValue: 1 },
];

let broker: Awaited<ReturnType<typeof startBroker>>;
let fgc: FakeModbusServer;
let journalDir: string;
let ingest: IngestHandle;
let alarms: AlarmServiceHandle;
let poller: SafetyPollerHandle;
let proc: TopicRecorder<ProcBatch>;
let alarmRec: TopicRecorder<AlarmMessage>;
let status: TopicRecorder<SourceStatus>;

const sample = (id: number, pred: (s: ProcBatch['samples'][number]) => boolean) => (m: ProcBatch) => m.samples.some((s) => s.channelId === id && pred(s));

beforeEach(async () => {
  broker = await startBroker();
  fgc = new FakeModbusServer();
  await fgc.start();
  fgc.setFloat('input', 0, 2.5);
  journalDir = await mkdtemp(join(tmpdir(), 'igpms-sc-'));
  const t = topics(SITE);
  proc = await TopicRecorder.open<ProcBatch>(broker.url, t.proc);
  alarmRec = await TopicRecorder.open<AlarmMessage>(broker.url, t.alarm);
  status = await TopicRecorder.open<SourceStatus>(broker.url, t.scStatus(SC));
  ingest = await startIngest({ site: SITE, mqttUrl: broker.url, store: new MemoryIngestStore(channels), journalDir, buffer: { flushMs: 100 } });
  alarms = await startAlarmService({ site: SITE, mqttUrl: broker.url, store: new MemoryAlarmStore(rules), tickMs: 100 });
  poller = await startSafetyPoller({
    site: SITE,
    mqttUrl: broker.url,
    systemTag: SC,
    pollMs: 200,
    points,
    source: new ModbusSource({ ...parseModbusEndpoint(fgc.endpoint), timeoutMs: 300 }),
  });
  await proc.waitFor(sample(PV, (s) => s.quality === Quality.GOOD && s.value === 2.5), 5000);
});

afterEach(async () => {
  await poller.stop();
  await alarms.stop();
  await ingest.stop();
  await proc.close();
  await alarmRec.close();
  await status.close();
  await fgc.stop();
  await broker.close();
  await rmdir(journalDir, { recursive: true });
});

describe('safety controller interface', () => {
  it('reports the controller online and passes values through as GOOD', async () => {
    await status.waitFor((s) => s.state === 'online', 2000);
    const m = (await proc.waitFor((b) => b.source === SC, 2000)).body;
    expect(m.samples.map((s) => [s.channelId, s.value, s.quality])).toEqual([
      [PV, 2.5, Quality.GOOD],
      [ALM, 0, Quality.GOOD],
      [FLT, 0, Quality.GOOD],
      [INH, 0, Quality.GOOD],
    ]);
  });

  it('raises the advisory IGPMS alarm and shows the controller alarm, within 2 seconds', async () => {
    const t0 = Date.now();
    fgc.setFloat('input', 0, 25);
    fgc.discrete.set(0, true);
    const m = (await alarmRec.waitFor((a) => a.events.some((e) => e.ruleId === 31 && e.to === 'UNACK_ACTIVE'), 3000)).body;
    await alarmRec.waitFor((a) => a.events.some((e) => e.ruleId === 32 && e.to === 'UNACK_ACTIVE'), 3000);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(m.events[0]?.value).toBe(25);
  });

  it('shows an inhibited detector as INHIBITED and a faulted one as BAD', async () => {
    fgc.discrete.set(2, true);
    await proc.waitFor(sample(PV, (s) => s.quality === Quality.INHIBITED && s.value === 2.5), 2000);
    fgc.discrete.set(1, true);
    await proc.waitFor(sample(PV, (s) => s.quality === Quality.BAD && s.value === null), 2000);
    const cleared = Date.now();
    fgc.discrete.set(1, false);
    fgc.discrete.set(2, false);
    await proc.waitFor(sample(PV, (s) => s.quality === Quality.GOOD), 2000, cleared);
  });

  it('marks every controller tag COMM_LOST when the link is lost, and recovers', async () => {
    await status.waitFor((s) => s.state === 'online', 2000);
    const port = fgc.port;
    const t0 = Date.now();
    await fgc.stop();
    await status.waitFor((s) => s.state === 'offline', 3000, t0);
    for (const id of [PV, ALM, FLT, INH]) await proc.waitFor(sample(id, (s) => s.quality === Quality.COMM_LOST), 3000, t0);
    // HDD test 6 asks for COMM_LOST within the stale timeout (5 s).
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(poller.stats().online).toBe(false);

    fgc = new FakeModbusServer();
    fgc.setFloat('input', 0, 3);
    const back = Date.now();
    await fgc.start(port);
    await status.waitFor((s) => s.state === 'online', 5000, back);
    await proc.waitFor(sample(PV, (s) => s.quality === Quality.GOOD && s.value === 3), 5000, back);
  }, 20_000);

  it('never sends the controller anything but reads', async () => {
    fgc.discrete.set(0, true);
    await proc.waitFor(sample(ALM, (s) => s.value === 1), 2000);
    expect(fgc.requests).toBeGreaterThan(0);
    expect(fgc.rejected).toEqual([]);
  });

  it('reports the controller offline when the poller stops', async () => {
    await status.waitFor((s) => s.state === 'online', 2000);
    const t0 = Date.now();
    await poller.stop();
    await status.waitFor((s) => s.state === 'offline', 2000, t0);
    await proc.waitFor(sample(PV, (s) => s.quality === Quality.COMM_LOST), 2000, t0);
    // afterEach stops it again; a second stop must be harmless.
  });
});
