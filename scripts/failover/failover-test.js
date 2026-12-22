#!/usr/bin/env node
/*
 * Failover test for the "active one only" services (SDD 11.1a, 11.3).
 *
 *   node scripts/failover/failover-test.js --service ingest|alarm --db <mysql url> --mqtt <mqtt url> [--site S01]
 *
 * Starts two copies of the service (the second waits on the MySQL lock), runs
 * one simulated gateway of the load-test site (scripts/load/load-test.js --seed
 * first), kills the active copy without warning (like a crash or power loss),
 * and measures:
 *   takeover      kill -> the standby logs "active lock acquired"
 *   live gap      longest pause in processed batches (ingest) around the kill
 *   alarm         a value step made while no copy is active still raises its
 *                 alarm after the takeover (alarm)
 *   data          every sample the gateway sent is in readings_raw (ingest)
 * For the alarm test, one ingest copy runs alongside to feed it. Stop any other
 * ingest or alarm copies for the site first: they would hold the locks.
 * Pass limits: takeover <= 10 s, live gap <= 15 s, no samples lost, alarm raised.
 * The services must be built (npm run build). Settings other than these come
 * from the environment, as for the services themselves.
 */
'use strict';
const path = require('path');
const { spawn } = require('child_process');
const root = path.join(__dirname, '..', '..');
const { GatewaySimulator } = require(path.join(root, 'services/gateway-sim/dist/index.js'));
const { connectAsync, endAsync, subscribeAsync, topics } = require(path.join(root, 'packages/shared/dist/index.js'));
const mysql = require('mysql2/promise');

const o = { site: 'S01', perGw: 200 };
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i].replace(/^--/, '');
  if (!['service', 'db', 'mqtt', 'site'].includes(k)) throw new Error(`unknown option ${process.argv[i]}`);
  o[k] = process.argv[i + 1];
}
if (!['ingest', 'alarm'].includes(o.service) || !o.db || !o.mqtt) {
  console.error('usage: failover-test.js --service ingest|alarm --db <mysql url> --mqtt <mqtt url> [--site S01]');
  process.exit(64);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t = topics(o.site);
const firstCh = 100000; // gateway 1 of the load-test site
const ruleCh = 100000; // channel 0 has a HIGH rule at 50 (load-test seed, every 10th channel)

function startCopy(name, journal, service = o.service) {
  const env = { ...process.env, IGPMS_SITE: o.site, IGPMS_MQTT_URL: o.mqtt, IGPMS_DB_URL: o.db, IGPMS_JOURNAL_DIR: journal };
  const child = spawn(process.execPath, [path.join(root, `services/${service}/dist/main.js`)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const copy = { name, child, lines: [], events: {} };
  let rest = '';
  child.stdout.on('data', (d) => {
    rest += d.toString('utf8');
    const parts = rest.split('\n');
    rest = parts.pop();
    for (const line of parts) {
      copy.lines.push(line);
      try {
        const m = JSON.parse(line);
        if (copy.events[m.msg] === undefined) copy.events[m.msg] = Date.now();
      } catch {
        /* not JSON */
      }
    }
  });
  child.stderr.on('data', (d) => copy.lines.push(d.toString('utf8').trim()));
  return copy;
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

(async () => {
  const fs = require('fs');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'igpms-failover-'));
  fs.mkdirSync(path.join(tmp, 'a'));
  fs.mkdirSync(path.join(tmp, 'b'));
  const result = { service: o.service };
  // The alarm service needs processed data: one ingest copy feeds it.
  let helper;
  if (o.service === 'alarm') {
    fs.mkdirSync(path.join(tmp, 'h'));
    helper = startCopy('ingest', path.join(tmp, 'h'), 'ingest');
    await waitFor(() => helper.events.started !== undefined, 20_000, 'the helper ingest to start');
  }
  const a = startCopy('A', path.join(tmp, 'a'));
  await waitFor(() => a.events['active lock acquired'] !== undefined, 20_000, 'copy A to become active');
  await waitFor(() => a.events.started !== undefined, 20_000, 'copy A to start');
  const b = startCopy('B', path.join(tmp, 'b'));
  await waitFor(() => b.events['standby: another instance is active'] !== undefined, 20_000, 'copy B to wait as standby');
  console.log('A active, B standby');

  const probe = await connectAsync(o.mqtt, { clientId: `igpms-failover-probe-${process.pid}` });
  const procTimes = [];
  const alarmsSeen = [];
  probe.on('message', (topic, payload) => {
    const m = JSON.parse(payload.toString('utf8'));
    if (topic === t.proc && m.samples.some((s) => s.channelId >= firstCh && s.channelId < firstCh + o.perGw)) procTimes.push(Date.now());
    if (topic === t.alarm) for (const e of m.events || []) alarmsSeen.push({ at: Date.now(), channelId: e.channelId, to: e.to });
  });
  await subscribeAsync(probe, { [t.proc]: { qos: 0 }, [t.alarm]: { qos: 1 } });

  const channels = Array.from({ length: o.perGw }, (_, c) => ({ id: firstCh + c, rangeMin: 0, rangeMax: 100, value: 5 }));
  const sim = new GatewaySimulator({ site: o.site, gateway: `${o.site}-LT-GW-001`, mqttUrl: o.mqtt, channels, scanMs: 1000, noise: 0.002 });
  const simStart = Date.now();
  await sim.start();
  await sleep(10_000);

  const killAt = Date.now();
  a.child.kill('SIGKILL');
  console.log('killed A');
  if (o.service === 'alarm') {
    await sleep(500);
    sim.setValue(ruleCh, 80); // while no copy is active
    result.stepAt = Date.now();
  }
  await waitFor(() => b.events['active lock acquired'] !== undefined, 30_000, 'copy B to take over');
  result.takeoverMs = b.events['active lock acquired'] - killAt;
  console.log(`B took over after ${result.takeoverMs} ms`);
  await sleep(15_000);
  if (o.service === 'alarm') sim.setValue(ruleCh, 5);
  await sim.stop();
  const simEnd = Date.now();
  await sleep(1000);

  const gaps = procTimes.slice(1).map((x, i) => x - procTimes[i]);
  result.liveGapMs = gaps.length ? Math.max(...gaps) : null;
  if (o.service === 'alarm') {
    const raised = alarmsSeen.find((e) => e.channelId === ruleCh && e.to === 'UNACK_ACTIVE' && e.at >= result.stepAt);
    result.alarmRaised = raised !== undefined;
    result.alarmAfterStepMs = raised ? raised.at - result.stepAt : null;
    delete result.stepAt;
  }
  if (o.service === 'ingest') {
    // B writes what it receives; give it time, then count against what the gateway sent.
    // GOOD rows only: ingest also writes its own online and offline markers.
    await sleep(5000);
    const pool = mysql.createPool({ uri: o.db, connectionLimit: 1 });
    const since = new Date(simStart - 2000).toISOString().slice(0, 23).replace('T', ' ');
    const until = new Date(simEnd + 2000).toISOString().slice(0, 23).replace('T', ' ');
    const [[r]] = await pool.query('SELECT COUNT(*) AS n FROM readings_raw WHERE channel_id >= ? AND channel_id < ? AND quality = 0 AND ts BETWEEN ? AND ?', [firstCh, firstCh + o.perGw, since, until]);
    await pool.end();
    result.samplesSent = sim.published * o.perGw;
    result.samplesStored = Number(r.n);
    result.samplesLost = Math.max(0, result.samplesSent - result.samplesStored);
  }
  await endAsync(probe);
  for (const c of [b, helper]) {
    if (c === undefined) continue;
    c.child.kill('SIGTERM');
    await new Promise((r) => c.child.once('exit', r));
  }
  fs.rmdirSync(tmp, { recursive: true });

  result.pass =
    result.takeoverMs <= 10_000 &&
    (result.liveGapMs === null || o.service !== 'ingest' || result.liveGapMs <= 15_000) &&
    (o.service !== 'ingest' || result.samplesLost === 0) &&
    (o.service !== 'alarm' || result.alarmRaised === true);
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) {
    console.log('--- copy B log (last 15 lines)');
    console.log(b.lines.slice(-15).join('\n'));
  }
  process.exit(result.pass ? 0 : 1);
})().catch((err) => {
  console.error(err.message);
  process.exit(2);
});
