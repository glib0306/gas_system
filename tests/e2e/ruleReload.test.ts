import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { MqttClient } from 'mqtt';
import { Quality, connectAsync, endAsync, publishAsync, topics, type ProcBatch } from '@igpms/shared';
import { startAlarmService, type AlarmMessage, type AlarmServiceHandle, type StoredRule } from '../../services/alarm/src/index.js';
import { MemoryAlarmStore, TopicRecorder, sleep, startBroker } from '../support/harness.js';

const SITE = 'T1';
const t = topics(SITE);
const high = (over: Partial<StoredRule> = {}): StoredRule => ({
  id: 1,
  version: 1,
  channelId: 10,
  zoneId: 5,
  type: 'HIGH',
  priority: 'HIGH',
  latching: false,
  onDelayMs: 0,
  offDelayMs: 0,
  setpoint: 20,
  deadband: 1,
  ...over,
});

let broker: Awaited<ReturnType<typeof startBroker>>;
let store: MemoryAlarmStore;
let alarms: AlarmServiceHandle;
let pub: MqttClient;
let rec: TopicRecorder<AlarmMessage>;
let ts = Date.parse('2026-12-01T00:00:00Z');

const sample = async (channelId: number, value: number) => {
  ts += 1000;
  const batch: ProcBatch = { source: 'test', sent: ts, tIng: ts, samples: [{ channelId, ts, value, quality: Quality.GOOD, flags: 0, recvTs: ts, source: 'live' }] };
  await publishAsync(pub, t.proc, JSON.stringify(batch), { qos: 1 });
};
const reached = (ruleId: number, to: string) => rec.waitFor((m) => m.events.some((e) => e.ruleId === ruleId && e.to === to));

beforeEach(async () => {
  broker = await startBroker();
  store = new MemoryAlarmStore([high()]);
  rec = await TopicRecorder.open<AlarmMessage>(broker.url, t.alarm);
  alarms = await startAlarmService({ site: SITE, mqttUrl: broker.url, store, tickMs: 50, ruleReloadMs: 0 });
  pub = await connectAsync(broker.url, { clientId: 'test-pub' });
});

afterEach(async () => {
  await endAsync(pub);
  await alarms.stop();
  await rec.close();
  await broker.close();
});

describe('alarm rule reload', () => {
  it('keeps an active alarm through a setpoint change and judges the next sample by the new setpoint', async () => {
    await sample(10, 25);
    await reached(1, 'UNACK_ACTIVE');
    store.rules = [high({ version: 2, setpoint: 30 })];
    const r = await alarms.reloadRules();
    expect(r).toEqual({ added: 0, changed: 1, removed: 0, kept: 0 });
    expect(alarms.point(1)?.state).toBe('UNACK_ACTIVE');
    expect(alarms.point(1)?.rule.setpoint).toBe(30);
    await sample(10, 25);
    await reached(1, 'UNACK_RTN');
  });

  it('reloads when the API publishes a config notice', async () => {
    store.rules = [high(), high({ id: 2, channelId: 11, setpoint: 5 })];
    await publishAsync(pub, t.config, JSON.stringify({ entity: 'alarm_rules' }), { qos: 1 });
    for (let i = 0; i < 50 && alarms.point(2) === undefined; i++) await sleep(20);
    expect(alarms.point(2)).toBeDefined();
    await sample(11, 6);
    await reached(2, 'UNACK_ACTIVE');
  });

  it('ignores notices for other entities and bad payloads', async () => {
    store.rules = [high(), high({ id: 3, channelId: 12 })];
    await publishAsync(pub, t.config, JSON.stringify({ entity: 'users' }), { qos: 1 });
    await publishAsync(pub, t.config, 'not json', { qos: 1 });
    await sleep(200);
    expect(alarms.point(3)).toBeUndefined();
  });

  it('keeps a removed rule until its alarm is back to normal', async () => {
    await sample(10, 25);
    await reached(1, 'UNACK_ACTIVE');
    store.rules = [];
    expect(await alarms.reloadRules()).toEqual({ added: 0, changed: 0, removed: 0, kept: 1 });
    expect(alarms.point(1)).toBeDefined();
    await sample(10, 10);
    await reached(1, 'UNACK_RTN');
    alarms.ack(1, 7);
    await reached(1, 'NORMAL');
    await alarms.drain();
    expect(await alarms.reloadRules()).toEqual({ added: 0, changed: 0, removed: 1, kept: 0 });
    expect(alarms.point(1)).toBeUndefined();
    // Samples for the removed rule's channel are now ignored.
    await sample(10, 99);
    await sleep(150);
    expect(rec.messages.filter((m) => m.body.events.some((e) => e.ruleId === 1 && e.to === 'UNACK_ACTIVE'))).toHaveLength(1);
  });

  it('survives a failed reload and applies the next one', async () => {
    const real = store.loadRules.bind(store);
    store.loadRules = async () => {
      throw new Error('database down');
    };
    await expect(alarms.reloadRules()).rejects.toThrow('database down');
    store.loadRules = real;
    store.rules = [high({ version: 3, priority: 'CRITICAL' })];
    expect((await alarms.reloadRules()).changed).toBe(1);
  });
});
