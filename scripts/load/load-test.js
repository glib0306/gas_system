#!/usr/bin/env node
/*
 * Load test (SRS NFR-018, HRS sizing): simulated gateways publish at full
 * rate through the real broker, ingest and alarm service, and this script
 * measures what comes out.
 *
 *   node scripts/load/load-test.js --db <mysql url> --mqtt <mqtt url> [options]
 *
 *   --seed               empty the database's site data and create the test site first.
 *                        DESTRUCTIVE: also needs IGPMS_LOAD_DESTRUCTIVE=1. Never on a live site.
 *   --gateways N         default 100
 *   --channels N         per gateway, default 200 (100 x 200 = 20,000 tags)
 *   --rules-every N      one HIGH alarm rule on every Nth channel, default 10
 *   --minutes N          test length, default 5
 *   --alarm-every S      seconds between alarm steps, default 10
 *   --site S01
 *   --out file.json      write the summary as JSON
 *   --check-db N         after the run, wait up to N seconds for ingest to finish writing, then
 *                        check that readings_raw holds every sample seen on the live path
 *
 * Start ingest and the alarm service against the same broker and database
 * after seeding (they read channels and rules at start-up). Then run without
 * --seed. Measured:
 *   proc latency   gateway send time -> processed batch received here
 *   alarm latency  value step in the simulator -> alarm event received here;
 *                  includes the wait for the next 1 s scan, as in SDD 2.3
 *   ingest latency gateway send time -> ingest receive time (tIng in the processed batch)
 * Pass: alarm p95 <= 2000 ms (NFR-018), proc p95 <= 1000 ms, and every alarm step answered.
 * Built services are required: npm run build.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const root = path.join(__dirname, '..', '..');
const { GatewaySimulator } = require(path.join(root, 'services/gateway-sim/dist/index.js'));
const { connectAsync, endAsync, subscribeAsync, topics } = require(path.join(root, 'packages/shared/dist/index.js'));
const mysql = require('mysql2/promise');

function args(argv) {
  const o = { checkDb: 0, gateways: 100, channels: 200, rulesEvery: 10, minutes: 5, alarmEvery: 10, site: 'S01', seed: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    const num = () => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${k} needs a positive number`);
      i++;
      return n;
    };
    if (k === '--seed') o.seed = true;
    else if (k === '--db') (o.db = v), i++;
    else if (k === '--mqtt') (o.mqtt = v), i++;
    else if (k === '--site') (o.site = v), i++;
    else if (k === '--out') (o.out = v), i++;
    else if (k === '--gateways') o.gateways = num();
    else if (k === '--channels') o.channels = num();
    else if (k === '--rules-every') o.rulesEvery = num();
    else if (k === '--minutes') o.minutes = num();
    else if (k === '--alarm-every') o.alarmEvery = num();
    else if (k === '--check-db') o.checkDb = num();
    else throw new Error(`unknown option ${k}`);
  }
  if (!o.db || !o.mqtt) throw new Error('--db and --mqtt are required');
  return o;
}

const SETPOINT = 50;
const chId = (g, c, perGw) => 100000 + g * perGw + c;
const gwTag = (site, g) => `${site}-LT-GW-${String(g + 1).padStart(3, '0')}`;

async function seed(o) {
  if (process.env.IGPMS_LOAD_DESTRUCTIVE !== '1') throw new Error('--seed empties site data: set IGPMS_LOAD_DESTRUCTIVE=1 to confirm this is a test database');
  const pool = mysql.createPool({ uri: o.db, connectionLimit: 2, multipleStatements: false });
  const q = (sql, p) => pool.query(sql, p);
  const [[n]] = await q('SELECT COUNT(*) AS n FROM users');
  if (n.n > 20) throw new Error(`the database has ${n.n} users; this does not look like a test database`);
  await q('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of ['alarm_events', 'alarms', 'alarm_shelves', 'alarm_rules', 'channel_last_value', 'readings_raw', 'readings_event', 'readings_1m', 'readings_15m', 'channel_fault_bands', 'channels', 'devices', 'gateways', 'zones', 'floors', 'buildings', 'facilities', 'notifications'])
    await q(`DELETE FROM ${t}`);
  await q('SET FOREIGN_KEY_CHECKS = 1');
  await q(`INSERT INTO facilities (id, code, name, classification) VALUES (1, ?, 'Load test site', 'chemical_plant')`, [o.site]);
  const zones = 10;
  await q(`INSERT INTO zones (id, facility_id, code, name) VALUES ${Array.from({ length: zones }, (_, z) => `(${z + 1}, 1, 'Z${String(z + 1).padStart(2, '0')}', 'Load zone ${z + 1}')`).join(',')}`);
  let rules = 0;
  for (let g = 0; g < o.gateways; g++) {
    const zone = (g % zones) + 1;
    await q(`INSERT INTO gateways (id, tag, zone_id, cert_fingerprint) VALUES (?, ?, ?, SHA2(?, 256))`, [g + 1, gwTag(o.site, g), zone, gwTag(o.site, g)]);
    const devs = [];
    const chs = [];
    const rs = [];
    for (let c = 0; c < o.channels; c++) {
      const id = chId(g, c, o.channels);
      const tag = `${o.site}-LT-GD-${id}`;
      devs.push([id, tag, zone, g + 1]);
      chs.push([id, id, `${tag}.PV`, `AI${c + 1}`]);
      if ((g * o.channels + c) % o.rulesEvery === 0) rs.push([id, id]);
    }
    await q(`INSERT INTO devices (id, tag, device_type, zone_id, technology, gateway_id, status) VALUES ${devs.map(() => "(?, ?, 'GD', ?, 'electrochemical', ?, 'active')").join(',')}`, devs.flat());
    await q(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, source, source_address, scan_ms)
       VALUES ${chs.map(() => "(?, ?, 'PV', ?, 'concentration', 'CO', 'ppm', 0, 100, 'gateway', ?, 1000)").join(',')}`,
      chs.flat(),
    );
    if (rs.length > 0) {
      await q(
        `INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, latching, message, operator_action)
         VALUES ${rs.map(() => `(?, ?, 'HIGH', 'igpms', ${SETPOINT}, 5, 'HIGH', 0, 'Load test high', 'None: load test')`).join(',')}`,
        rs.flat(),
      );
      rules += rs.length;
    }
  }
  await pool.end();
  console.log(`seeded ${o.gateways} gateways, ${o.gateways * o.channels} channels, ${rules} alarm rules`);
}

/** Waits for ingest to catch up, then compares stored rows with the samples seen live. */
async function checkDb(o, started, expected) {
  const pool = mysql.createPool({ uri: o.db, connectionLimit: 1 });
  const since = new Date(started - 60_000).toISOString().slice(0, 23).replace('T', ' ');
  const count = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM readings_raw WHERE channel_id >= 100000 AND ts >= ?', [since]))[0][0].n);
  const t0 = Date.now();
  let n = await count();
  let last = -1;
  while (n < expected && Date.now() - t0 < o.checkDb * 1000) {
    if (n !== last) console.log(`waiting for ingest: ${n} of ${expected} rows stored`);
    last = n;
    await new Promise((r) => setTimeout(r, 5000));
    n = await count();
  }
  await pool.end();
  return { expected, stored: n, missing: Math.max(0, expected - n), drainSeconds: Math.round((Date.now() - t0) / 1000) };
}

function pct(values, p) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}
const stats = (v) => ({ n: v.length, p50: pct(v, 50), p95: pct(v, 95), p99: pct(v, 99), max: v.length ? Math.max(...v) : null });

async function run(o) {
  const t = topics(o.site);
  const sims = [];
  for (let g = 0; g < o.gateways; g++) {
    const channels = Array.from({ length: o.channels }, (_, c) => ({ id: chId(g, c, o.channels), rangeMin: 0, rangeMax: 100, value: 5 }));
    sims.push(new GatewaySimulator({ site: o.site, gateway: gwTag(o.site, g), mqttUrl: o.mqtt, channels, scanMs: 1000, noise: 0.002 }));
  }
  const ruleChannels = [];
  for (let g = 0; g < o.gateways; g++) for (let c = 0; c < o.channels; c++) if ((g * o.channels + c) % o.rulesEvery === 0) ruleChannels.push([g, chId(g, c, o.channels)]);

  const probe = await connectAsync(o.mqtt, { clientId: `igpms-load-probe-${process.pid}` });
  const procLat = [];
  const ingLat = [];
  const almLat = [];
  const pending = new Map(); // channelId -> step time
  let procBatches = 0;
  let procSamples = 0;
  let window = { batches: 0, samples: 0, lat: [] };
  probe.on('message', (topic, payload) => {
    const now = Date.now();
    let m;
    try {
      m = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    if (topic === t.proc) {
      procBatches++;
      procSamples += m.samples.length;
      window.batches++;
      window.samples += m.samples.length;
      if (typeof m.sent === 'number') {
        procLat.push(now - m.sent);
        window.lat.push(now - m.sent);
        if (typeof m.tIng === 'number') ingLat.push(m.tIng - m.sent);
      }
    } else if (topic === t.alarm) {
      for (const e of m.events || []) {
        const at = pending.get(e.channelId);
        if (at !== undefined && e.to === 'UNACK_ACTIVE') {
          almLat.push(now - at);
          pending.delete(e.channelId);
        }
      }
    }
  });
  await subscribeAsync(probe, { [t.proc]: { qos: 0 }, [t.alarm]: { qos: 1 } });

  console.log(`starting ${sims.length} gateways, ${sims.length * o.channels} channels`);
  for (const s of sims) await s.start();
  const started = Date.now();
  const end = started + o.minutes * 60_000;
  const steps = [];
  let stepNo = 0;
  const report = setInterval(() => {
    const secs = (Date.now() - started) / 1000;
    console.log(
      `${secs.toFixed(0).padStart(4)} s  ${(window.samples / 10).toFixed(0).padStart(6)} samples/s  ${(window.batches / 10).toFixed(1).padStart(5)} batches/s  ` +
        `proc p50 ${pct(window.lat, 50)} ms  p95 ${pct(window.lat, 95)} ms  alarms ${almLat.length}/${steps.length}`,
    );
    window = { batches: 0, samples: 0, lat: [] };
  }, 10_000);
  // Warm-up, then step one rule channel above its setpoint, and back down.
  await new Promise((r) => setTimeout(r, 15_000));
  while (Date.now() < end) {
    const [g, id] = ruleChannels[(stepNo * 7919) % ruleChannels.length];
    stepNo++;
    sims[g].setValue(id, SETPOINT + 20);
    pending.set(id, Date.now());
    steps.push(id);
    const back = id;
    setTimeout(() => sims[g].setValue(back, 5), 5000);
    await new Promise((r) => setTimeout(r, o.alarmEvery * 1000));
  }
  await new Promise((r) => setTimeout(r, 5000));
  clearInterval(report);
  for (const s of sims) await s.stop();
  await endAsync(probe);

  const secs = (Date.now() - started) / 1000;
  const summary = {
    gateways: o.gateways,
    channels: o.gateways * o.channels,
    seconds: Math.round(secs),
    samplesPerSecond: Math.round(procSamples / secs),
    batches: procBatches,
    procLatencyMs: stats(procLat),
    ingestLatencyMs: stats(ingLat),
    alarmLatencyMs: stats(almLat),
    alarmSteps: steps.length,
    alarmsMissed: pending.size,
  };
  if (o.checkDb > 0) summary.database = await checkDb(o, started, procSamples);
  summary.pass = summary.alarmLatencyMs.p95 !== null && summary.alarmLatencyMs.p95 <= 2000 && summary.procLatencyMs.p95 !== null && summary.procLatencyMs.p95 <= 1000 && summary.alarmsMissed === 0 && (summary.database === undefined || summary.database.missing === 0);
  console.log(JSON.stringify(summary, null, 2));
  if (o.out) fs.writeFileSync(o.out, `${JSON.stringify(summary, null, 2)}\n`);
  return summary.pass;
}

(async () => {
  const o = args(process.argv.slice(2));
  if (o.seed) {
    await seed(o);
    return;
  }
  const pass = await run(o);
  process.exit(pass ? 0 : 1);
})().catch((err) => {
  console.error(err.message);
  process.exit(2);
});
