import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool, toSqlDateTime } from '@igpms/shared';
import { Bus, hashPassword, seal, startApi, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * AI dashboard endpoints (SRS 6.4, SDD 9) against real MySQL 8.4: models and
 * their performance, predictions with shadow results hidden from operators,
 * reviews, and forecasts ranked by how soon they reach an alarm setpoint.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'ai test password 1';
const MFA_KEY = randomBytes(32);
const SECRET = Buffer.from('12345678901234567890');
const MIN = 60_000;

(enabled ? describe : describe.skip)('AI dashboard API', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  const codes = new TotpCodes();
  let t0: number;

  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    const r = await c.login(username, PW);
    expect(r.status).toBe(200);
    if (r.body.mfaRequired === true) expect((await c.req('POST', '/auth/mfa', { code: await codes.next(username, SECRET) })).status).toBe(200);
    return c;
  };
  const predict = async (dep: number, minutesAgo: number, channel: number, outcome: string, extra: { score?: number; confidence?: number; forecast?: unknown; explanation?: unknown; shadow?: boolean } = {}) => {
    const [ins] = await pool.query<any>(
      'INSERT INTO ai_predictions (deployment_id, ts, channel_id, zone_id, outcome, score, confidence, horizon_min, forecast, explanation, shadow) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)',
      [
        dep,
        toSqlDateTime(t0 - minutesAgo * MIN),
        channel,
        outcome,
        extra.score ?? null,
        extra.confidence ?? null,
        extra.forecast === undefined ? null : 60,
        extra.forecast === undefined ? null : JSON.stringify(extra.forecast),
        JSON.stringify(extra.explanation ?? { rule: 'robust_zscore' }),
        extra.shadow ?? false,
      ],
    );
    return ins.insertId as number;
  };

  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
    pwHash = await hashPassword(PW, { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    codes.reset();
    t0 = Date.now();
    for (const [id, username, role, mfa] of [
      [1, 'op', 'operator', false],
      [2, 'mgr', 'safety_mgr', true],
      [3, 'maint', 'maint_eng', false],
      [4, 'ins', 'instr_eng', false],
      [5, 'aieng', 'ai_eng', true],
    ] as const) {
      await pool.query('INSERT INTO users (id, username, display_name, password_hash, mfa_required, mfa_secret_enc) VALUES (?, ?, ?, ?, ?, ?)', [
        id,
        username,
        username.toUpperCase(),
        pwHash,
        mfa,
        mfa ? seal(MFA_KEY, SECRET) : null,
      ]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?', [id, role]);
    }
    await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Site','chemical_plant')`);
    await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area')`);
    await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, technology, status) VALUES (1,'S01-A01-GD-001','GD',1,'infrared','active'), (2,'S01-A01-OX-001','GD',1,'electrochemical','active')`);
    await pool.query(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, lel_basis, source, source_address) VALUES
         (101,1,'PV','S01-A01-GD-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','gateway','AI1'),
         (102,2,'PV','S01-A01-OX-001.PV','concentration','O2','%vol',0,25,NULL,'gateway','AI2'),
         (103,1,'T','S01-A01-GD-001.T','environmental',NULL,'degC',-20,60,NULL,'gateway','AI3')`,
    );
    await pool.query(
      `INSERT INTO alarm_rules (channel_id, rule_type, source, setpoint, deadband, priority, message, operator_action, enabled) VALUES
         (101,'HIGH','igpms',20,2,'HIGH','CH4 high','Check area',1),
         (101,'HIGH_HIGH','igpms',40,2,'CRITICAL','CH4 high high','Evacuate',1),
         (101,'HIGH','igpms',10,2,'LOW','old rule','none',0),
         (102,'LOW','igpms',19.5,0.5,'HIGH','O2 low','Leave the area',1)`,
    );
    await pool.query(
      `INSERT INTO change_requests (id, entity, action, payload, reason, requested_by, status, decided_by, decided_at)
       VALUES (1, 'ai_model_deployments', 'create', '{}', 'Go active after 30 days of shadow', 4, 'applied', 2, NOW(3))`,
    );
    const manifest = JSON.stringify({ params: {} });
    await pool.query(
      `INSERT INTO ai_models (id, name, version, model_type, output_kind, package_sha256, signature_ok, manifest, metrics) VALUES
         (1, 'zscore', '1.0', 'robust_zscore', 'anomaly', REPEAT('a', 64), 1, ?, '{"falseAlertsPer100ChWeek": 0.4}'),
         (2, 'holt', '1.0', 'exp_smoothing', 'forecast', REPEAT('b', 64), 1, ?, NULL),
         (3, 'zscore', '2.0', 'robust_zscore', 'anomaly', REPEAT('c', 64), 1, ?, NULL),
         (4, 'zscore', '0.9', 'robust_zscore', 'anomaly', REPEAT('d', 64), 1, ?, NULL)`,
      [manifest, manifest, manifest, manifest],
    );
    const started = toSqlDateTime(t0 - 3 * 86_400_000);
    await pool.query(
      `INSERT INTO ai_model_deployments (id, model_id, stage, started_at, ended_at, confidence_threshold, scope, change_request_id) VALUES
         (1, 1, 'active', ?, NULL, 0.6, NULL, 1),
         (2, 2, 'active', ?, NULL, 0.5, '{"channels": [101, 102]}', 1),
         (3, 3, 'shadow', ?, NULL, 0.6, NULL, NULL),
         (4, 4, 'retired', '2026-01-01 00:00:00', '2026-02-01 00:00:00', 0.6, NULL, 1)`,
      [started, started, started],
    );
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('lists results worth a look, newest first, and keeps shadow results from operators', async () => {
    const anomaly = await predict(1, 5, 101, 'anomaly', { score: 6.2, confidence: 0.9, explanation: { rule: 'robust_zscore', z: 6.2, direction: 'up' } });
    const watch = await predict(1, 10, 101, 'watch', { score: 3.4, confidence: 0.8 });
    await predict(1, 2, 101, 'normal', { score: 0.3, confidence: 0.95 });
    await predict(1, 60 * 30, 101, 'anomaly', { score: 7 }); // older than a day
    const shadow = await predict(3, 1, 101, 'anomaly', { score: 9, shadow: true });

    const op = await as('op');
    const list = await op.req('GET', '/ai/predictions');
    expect(list.status).toBe(200);
    expect(list.body.predictions.map((p: any) => p.id)).toEqual([anomaly, watch]);
    expect(list.body.predictions[0]).toMatchObject({
      outcome: 'anomaly',
      score: 6.2,
      confidence: 0.9,
      shadow: false,
      model: { name: 'zscore', version: '1.0', kind: 'anomaly' },
      deployment: { id: 1, stage: 'active', confidenceThreshold: 0.6 },
      channel: { id: 101, tag: 'S01-A01-GD-001.PV', unit: '%LEL' },
      zone: { id: 1, code: 'A01' },
      explanation: { z: 6.2, direction: 'up' },
      reviews: 0,
      lastVerdict: null,
    });
    expect((await op.req('GET', '/ai/predictions?outcome=normal')).body.predictions).toHaveLength(1);
    expect((await op.req('GET', '/ai/predictions?outcome=bogus')).status).toBe(400);
    expect((await op.req('GET', '/ai/predictions?shadow=1')).status).toBe(403);
    expect((await op.req('GET', `/ai/predictions/${shadow}`)).status).toBe(404);

    // The approver, who judges whether a model may go active, sees shadow results.
    const mgr = await as('mgr');
    const sh = await mgr.req('GET', '/ai/predictions?shadow=1');
    expect(sh.body.predictions.map((p: any) => p.id)).toEqual([shadow]);
    expect((await mgr.req('GET', `/ai/predictions/${shadow}`)).body).toMatchObject({ shadow: true, deployment: { stage: 'shadow' } });

    // No ai.view, no AI dashboard.
    expect((await (await as('maint')).req('GET', '/ai/predictions')).status).toBe(403);
  });

  it('records reviews with a reason for false alerts, and audits them', async () => {
    const id = await predict(1, 5, 101, 'anomaly', { score: 6.2, confidence: 0.9 });
    const shadow = await predict(3, 5, 101, 'anomaly', { shadow: true });
    const op = await as('op');
    expect((await op.req('POST', `/ai/predictions/${id}/review`, { verdict: 'false_alert' })).body.error.message).toContain('say why');
    expect((await op.req('POST', `/ai/predictions/${id}/review`, { verdict: 'maybe' })).status).toBe(400);
    expect((await op.req('POST', `/ai/predictions/${id}/review`, { verdict: 'useful', extra: 1 })).status).toBe(400);
    const r1 = await op.req('POST', `/ai/predictions/${id}/review`, { verdict: 'false_alert', comment: 'Calibration gas on the sensor at the time' });
    expect(r1.status).toBe(201);
    const mgr = await as('mgr');
    const r2 = await mgr.req('POST', `/ai/predictions/${id}/review`, { verdict: 'useful' });
    expect(r2.body).toMatchObject({ reviews: 2, lastVerdict: 'useful' });
    expect(r2.body.reviewList).toEqual([
      expect.objectContaining({ verdict: 'false_alert', comment: 'Calibration gas on the sensor at the time', user: { username: 'op', displayName: 'OP' } }),
      expect.objectContaining({ verdict: 'useful', comment: null, user: { username: 'mgr', displayName: 'MGR' } }),
    ]);
    expect((await mgr.req('POST', `/ai/predictions/${shadow}/review`, { verdict: 'useful' })).body.error.code).toBe('SHADOW');
    expect((await op.req('POST', `/ai/predictions/${shadow}/review`, { verdict: 'useful' })).status).toBe(404);
    expect((await (await as('ins')).req('POST', `/ai/predictions/${id}/review`, { verdict: 'useful' })).status).toBe(403);
    const [audits] = await pool.query<RowDataPacket[]>("SELECT user_id, entity_id, reason, CAST(after_json AS CHAR) AS a FROM audit_log WHERE action = 'ai.review' ORDER BY id");
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ user_id: 1, entity_id: String(id), reason: 'Calibration gas on the sensor at the time' });
    expect(audits[0]?.a).toContain('false_alert');
    expect((await op.req('GET', '/ai/predictions?reviewed=no')).body.predictions).toHaveLength(0);
    expect((await op.req('GET', '/ai/predictions?reviewed=yes')).body.predictions).toHaveLength(1);
  });

  it('ranks forecasts by how soon they reach an alarm setpoint', async () => {
    const rising = [
      { minutes: 15, value: 14, band: 2 },
      { minutes: 30, value: 21, band: 3 },
      { minutes: 60, value: 35, band: 5 },
    ];
    await predict(2, 3, 101, 'normal', { forecast: [{ minutes: 15, value: 5, band: 1 }], explanation: { level: 4 } }); // older, replaced
    await predict(2, 1, 101, 'normal', { confidence: 0.8, forecast: rising, explanation: { level: 9.5, trendPerMin: 0.4 } });
    await predict(2, 1, 102, 'uncertain', { confidence: 0.3, forecast: [{ minutes: 15, value: 20.4 }, { minutes: 60, value: 19.2 }], explanation: { level: 20.9 } });
    await predict(2, 1, 103, 'normal', { forecast: [{ minutes: 60, value: 30 }] });
    await predict(2, 20, 103, 'normal', { forecast: [{ minutes: 60, value: 59 }] }); // stale
    await predict(3, 1, 103, 'normal', { forecast: [{ minutes: 15, value: 59 }], shadow: true }); // shadow

    const op = await as('op');
    const f = await op.req('GET', '/ai/forecasts');
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ total: 3, crossing: 2 });
    expect(f.body.forecasts.map((x: any) => [x.channel.id, x.crossing])).toEqual([
      [101, { rule: 'HIGH', setpoint: 20, minutes: 30 }],
      [102, { rule: 'LOW', setpoint: 19.5, minutes: 60 }],
      [103, null],
    ]);
    expect(f.body.forecasts[0]).toMatchObject({ level: 9.5, confidence: 0.8, model: 'holt 1.0', setpoints: { high: 20, low: null }, channel: { unit: '%LEL', rangeMax: 100 } });
    expect((await op.req('GET', '/ai/forecasts?limit=1')).body.forecasts).toHaveLength(1);
  });

  it('shows model status and performance per 100 channels a week, hiding shadow figures from operators', async () => {
    // Deployment 1 covers the 3 site channels. 3 alerts in 3 days, one of them reviewed as false.
    const a = await predict(1, 60, 101, 'anomaly');
    await predict(1, 120, 101, 'watch');
    await predict(1, 180, 103, 'sensor_fault');
    await predict(1, 30, 101, 'normal');
    await predict(1, 240, 102, 'insufficient_data');
    await predict(3, 30, 101, 'anomaly', { shadow: true });
    const op = await as('op');
    await op.req('POST', `/ai/predictions/${a}/review`, { verdict: 'false_alert', comment: 'Bump test' });

    const m = await op.req('GET', '/ai/models');
    expect(m.status).toBe(200);
    const byKey = Object.fromEntries(m.body.models.map((x: any) => [`${x.name} ${x.version}`, x]));
    expect(byKey['zscore 1.0']).toMatchObject({ status: 'active', kind: 'anomaly', metrics: { falseAlertsPer100ChWeek: 0.4 } });
    expect(byKey['zscore 2.0'].status).toBe('shadow');
    expect(byKey['zscore 0.9'].status).toBe('retired');
    expect(byKey['holt 1.0'].status).toBe('active');
    const perf = byKey['zscore 1.0'].deployments[0].performance;
    expect(perf).toMatchObject({ channels: 3, alerts: 3, outcomes: { anomaly: 1, watch: 1, sensor_fault: 1, insufficient_data: 1 }, reviews: { useful: 0, false_alert: 1, unclear: 0 } });
    // 3 alerts on 3 channels in 3 days = 100 per 100 channels per day = 233.33 a week.
    expect(perf.alertsPer100ChannelWeeks).toBeCloseTo(233.33, 1);
    expect(perf.falseAlertsPer100ChannelWeeks).toBeCloseTo(77.78, 1);
    expect(Date.parse(perf.lastPredictionAt)).toBeGreaterThan(t0 - 31 * MIN);
    expect(byKey['holt 1.0'].deployments[0].performance.channels).toBe(2);
    expect(byKey['zscore 2.0'].deployments[0].performance).toBeNull();
    expect(byKey['zscore 0.9'].deployments[0].performance).toBeNull(); // ended long ago

    const mgr = await as('mgr');
    const shadowPerf = (await mgr.req('GET', '/ai/models')).body.models.find((x: any) => x.version === '2.0').deployments[0].performance;
    expect(shadowPerf).toMatchObject({ alerts: 1, outcomes: { anomaly: 1 } });
  });

  const DAY = 86_400_000;
  const deployments = async () =>
    (await pool.query<RowDataPacket[]>('SELECT id, model_id, stage, ended_at IS NOT NULL AS ended, change_request_id, confidence_threshold, CAST(scope AS CHAR) AS scope FROM ai_model_deployments ORDER BY id'))[0].map((d) => ({
      id: d.id,
      model: d.model_id,
      stage: d.stage,
      ended: d.ended === 1,
      cr: d.change_request_id,
      threshold: d.confidence_threshold,
      scope: d.scope === null ? null : JSON.parse(d.scope),
    }));
  const auditActions = async () => (await pool.query<RowDataPacket[]>("SELECT action, entity_id FROM audit_log WHERE action LIKE 'ai_deployment.%' OR action = 'change.requested' ORDER BY id"))[0].map((a) => `${a.action} ${a.entity_id}`);

  it('starts and stops shadow runs directly, with an audit record', async () => {
    const eng = await as('aieng');
    const op = await as('op');
    const shadow = { modelId: 4, stage: 'shadow', confidenceThreshold: 0.7, scope: { zones: [1] }, reason: 'Try the older model on area A01' };
    expect((await op.req('POST', '/ai/deployments', shadow)).status).toBe(403);
    expect((await eng.req('POST', '/ai/deployments', { ...shadow, scope: { zones: [99] } })).body.error.message).toMatch(/zones not found: 99/);
    expect((await eng.req('POST', '/ai/deployments', { ...shadow, confidenceThreshold: 1.5 })).status).toBe(400);
    expect((await eng.req('POST', '/ai/deployments', { ...shadow, reason: 'x' })).status).toBe(400);
    const started = await eng.req('POST', '/ai/deployments', shadow);
    expect(started.status).toBe(201);
    const id = started.body.deploymentId as number;
    expect((await deployments()).find((d) => d.id === id)).toEqual({ id, model: 4, stage: 'shadow', ended: false, cr: null, threshold: 0.7, scope: { zones: [1] } });
    expect((await eng.req('POST', '/ai/deployments', shadow)).body.error.code).toBe('ALREADY_DEPLOYED');
    expect((await eng.req('POST', '/ai/deployments', { ...shadow, modelId: 1 })).body.error.code).toBe('ALREADY_DEPLOYED');

    expect((await eng.req('POST', `/ai/deployments/${id}/retire`, { reason: 'Seen enough of it' })).status).toBe(200);
    expect((await deployments()).find((d) => d.id === id)?.ended).toBe(true);
    expect((await eng.req('POST', `/ai/deployments/${id}/retire`, { reason: 'Seen enough of it' })).body.error.code).toBe('ENDED');
    expect(await auditActions()).toEqual([`ai_deployment.shadow_started ${id}`, `ai_deployment.shadow_stopped ${id}`]);
  });

  it('puts a model live only after 30 days in shadow and approval by a second person', async () => {
    const eng = await as('aieng');
    const mgr = await as('mgr');
    const golive = { modelId: 3, stage: 'active', confidenceThreshold: 0.65, replaces: 1, reason: 'Shadow results meet FR-011' };
    const early = await eng.req('POST', '/ai/deployments', golive);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/shadow mode for 3 days; 30 are needed/);
    expect((await eng.req('POST', '/ai/deployments', { ...golive, modelId: 4 })).body.error.message).toMatch(/not running in shadow mode/);
    expect((await eng.req('POST', '/ai/deployments', { ...golive, modelId: 1 })).body.error.message).toMatch(/already active/);

    await pool.query('UPDATE ai_model_deployments SET started_at = ? WHERE id = 3', [toSqlDateTime(t0 - 31 * DAY)]);
    expect((await eng.req('POST', '/ai/deployments', { ...golive, replaces: 4 })).body.error.message).toMatch(/deployment 4 is not an active deployment/);
    const asked = await eng.req('POST', '/ai/deployments', golive);
    expect(asked.status).toBe(202);
    const crId = asked.body.changeRequest.id as number;
    expect((await eng.req('POST', '/ai/deployments', golive)).body.error.code).toBe('ALREADY_REQUESTED');
    // Nothing changes until approval.
    expect((await deployments()).filter((d) => !d.ended).map((d) => `${d.id} ${d.stage}`)).toEqual(['1 active', '2 active', '3 shadow']);

    expect((await eng.req('POST', `/change-requests/${crId}/approve`, {})).status).toBe(403);
    const pending = await mgr.req('GET', '/change-requests?entity=ai_model_deployments');
    expect(pending.body.changeRequests.map((c: any) => c.id)).toEqual([crId]);
    expect(pending.body.changeRequests[0].payload).toEqual({ kind: 'activate', modelId: 3, confidenceThreshold: 0.65, scope: null, replaces: 1 });
    expect((await mgr.req('GET', '/change-requests?entity=alarm_rules')).body.changeRequests).toEqual([]);
    expect((await mgr.req('GET', '/change-requests?entity=users')).status).toBe(400);

    const ok = await mgr.req('POST', `/change-requests/${crId}/approve`, { note: 'Reviewed the shadow figures' });
    expect(ok.status).toBe(200);
    expect(ok.body.changeRequest.status).toBe('applied');
    const newId = ok.body.deploymentId as number;
    const after = await deployments();
    expect(after.find((d) => d.id === 1)).toMatchObject({ stage: 'retired', ended: true });
    expect(after.find((d) => d.id === 3)).toMatchObject({ stage: 'shadow', ended: true });
    expect(after.find((d) => d.id === newId)).toEqual({ id: newId, model: 3, stage: 'active', ended: false, cr: crId, threshold: 0.65, scope: null });
    const [[hist]] = await pool.query<RowDataPacket[]>('SELECT entity, entity_id, user_id FROM config_history WHERE change_request_id = ?', [crId]);
    expect(hist).toMatchObject({ entity: 'ai_model_deployments', entity_id: String(newId), user_id: 5 });
    expect(await auditActions()).toEqual([`change.requested ${crId}`, `ai_deployment.activate ${newId}`]);

    const models = (await mgr.req('GET', '/ai/models')).body.models;
    expect(Object.fromEntries(models.map((m: any) => [`${m.name} ${m.version}`, m.status]))).toMatchObject({ 'zscore 1.0': 'retired', 'zscore 2.0': 'active' });
  });

  it('retires an active model through a change request, and fails a request that events have overtaken', async () => {
    const eng = await as('aieng');
    const mgr = await as('mgr');
    const asked = await eng.req('POST', '/ai/deployments/2/retire', { reason: 'Forecasts drift after the plant change' });
    expect(asked.status).toBe(202);
    expect((await eng.req('POST', '/ai/deployments/2/retire', { reason: 'Forecasts drift after the plant change' })).body.error.code).toBe('ALREADY_REQUESTED');
    expect((await mgr.req('POST', `/change-requests/${asked.body.changeRequest.id}/approve`, {})).status).toBe(200);
    expect((await deployments()).find((d) => d.id === 2)).toMatchObject({ stage: 'retired', ended: true });

    const second = await eng.req('POST', '/ai/deployments/1/retire', { reason: 'Replaced by a newer model' });
    expect(second.status).toBe(202);
    await pool.query("UPDATE ai_model_deployments SET stage = 'retired', ended_at = NOW(3) WHERE id = 1");
    const late = await mgr.req('POST', `/change-requests/${second.body.changeRequest.id}/approve`, {});
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/no longer active; the request is marked failed/);
    const [[cr]] = await pool.query<RowDataPacket[]>('SELECT status, decision_note FROM change_requests WHERE id = ?', [second.body.changeRequest.id]);
    expect(cr).toEqual({ status: 'failed', decision_note: 'deployment 1 is no longer active' });
  });
});
