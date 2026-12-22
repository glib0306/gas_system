import { randomBytes, verify } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool, verifyAuditChain } from '@igpms/shared';
import { Bus, hashPassword, loadTrustedKeys, newKeyPair, seal, signPackage, startApi, type ApiServer } from '../../services/api/src/index.js';
import { registerModel } from '../../services/api/src/tools/aiModel.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * The model package tool (aiModel.js register) against real MySQL 8.4, and the
 * registered model then put into a shadow run through the API. DESTRUCTIVE:
 * empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'model test password 1';
const MFA_KEY = randomBytes(32);
const SECRET = Buffer.from('12345678901234567890');

const MANIFEST = {
  format: 1,
  name: 'gas-forecast',
  version: '2.0',
  modelType: 'exp_smoothing',
  outputKind: 'forecast',
  training: { from: '2026-09-01', to: '2026-11-30', script: 'train_holt.py' },
  features: ['avg_1m'],
  params: { alpha: 0.4, beta: 0.1, horizons: [15, 30, 60] },
  metrics: { rmse: 0.31 },
  files: [{ path: 'train_holt.py' }],
};

(enabled ? describe : describe.skip)('AI model package tool', () => {
  let pool: Pool;
  let unlock: (() => Promise<void>) | undefined;
  let root: string;
  let pkg: string;
  let trust: string;
  let keys: ReturnType<typeof newKeyPair>;
  let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
  let bus: Bus | undefined;
  let api: ApiServer | undefined;
  const ctx = () => ({ now: Date.now(), actor: 'aieng@ai1' });
  const register = (reason = 'Forecast model 2.0 for shadow trial, change 2026-120') => registerModel(pool, { pkg, trustDir: trust, reason }, ctx());
  const models = async () => (await pool.query<RowDataPacket[]>('SELECT id, name, version FROM ai_models ORDER BY id'))[0].map((r) => `${r.name} ${r.version}`);

  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    root = mkdtempSync(join(tmpdir(), 'igpms-model-it-'));
    pkg = join(root, 'pkg');
    trust = join(root, 'trust');
    mkdirSync(pkg);
    mkdirSync(trust);
    writeFileSync(join(pkg, 'manifest.json'), JSON.stringify(MANIFEST));
    writeFileSync(join(pkg, 'train_holt.py'), 'fit(alpha=0.4, beta=0.1)\n');
    keys = newKeyPair();
    writeFileSync(join(trust, 'ai1.pub.pem'), keys.publicPem);
    signPackage(pkg, keys.privatePem);
  });
  afterEach(async () => {
    rmdirSync(root, { recursive: true });
    await api?.close();
    await bus?.close();
    await broker?.close();
    api = undefined;
    bus = undefined;
    broker = undefined;
  });

  it('registers a signed package with its signed manifest, and audits it', async () => {
    const r = await register();
    const [[row]] = await pool.query<RowDataPacket[]>(
      `SELECT name, version, model_type, output_kind, package_sha256, signature_ok, signing_key_id, signature, manifest_signed,
              DATE_FORMAT(training_from, '%Y-%m-%d') AS tf, DATE_FORMAT(training_to, '%Y-%m-%d') AS tt,
              CAST(manifest->'$.params' AS CHAR) AS params, CAST(metrics AS CHAR) AS metrics
         FROM ai_models WHERE id = ?`,
      [r.modelId],
    );
    expect(row).toMatchObject({
      name: 'gas-forecast',
      version: '2.0',
      model_type: 'exp_smoothing',
      output_kind: 'forecast',
      package_sha256: r.pkg.packageSha256,
      signature_ok: 1,
      signing_key_id: keys.keyId,
      tf: '2026-09-01',
      tt: '2026-11-30',
    });
    // What the AI service reads, and the bytes that let anyone check the record again later.
    expect(JSON.parse(row?.params as string)).toEqual({ alpha: 0.4, beta: 0.1, horizons: [15, 30, 60] });
    expect(JSON.parse(row?.metrics as string)).toEqual({ rmse: 0.31 });
    expect(Buffer.compare(row?.manifest_signed as Buffer, readFileSync(join(pkg, 'manifest.json')))).toBe(0);
    const key = loadTrustedKeys(trust).get(keys.keyId);
    expect(verify(null, row?.manifest_signed as Buffer, key as never, row?.signature as Buffer)).toBe(true);

    const [audits] = await pool.query<RowDataPacket[]>("SELECT user_id, device_identity, entity_id, reason FROM audit_log WHERE action = 'ai_model.registered'");
    expect(audits).toEqual([{ user_id: null, device_identity: 'ops:aieng@ai1', entity_id: String(r.modelId), reason: 'Forecast model 2.0 for shadow trial, change 2026-120' }]);
    expect((await verifyAuditChain(pool)).ok).toBe(true);
  });

  it('refuses a version already registered, and leaves nothing behind when a package fails', async () => {
    const first = await register();
    await expect(register()).rejects.toThrow(`gas-forecast 2.0 is already registered as model ${first.modelId}`);

    // Same version, different content: a new package needs a new version.
    writeFileSync(join(pkg, 'manifest.json'), JSON.stringify({ ...MANIFEST, params: { alpha: 0.5 } }));
    signPackage(pkg, keys.privatePem);
    await expect(register()).rejects.toThrow(/already registered \(model \d+\) from a different package; give the new package a new version/);

    // Changed after signing.
    writeFileSync(join(pkg, 'manifest.json'), JSON.stringify({ ...MANIFEST, version: '2.1' }));
    signPackage(pkg, keys.privatePem);
    writeFileSync(join(pkg, 'train_holt.py'), 'fit(alpha=0.9)\n');
    await expect(register()).rejects.toThrow(/train_holt.py does not match its hash/);

    // Signed with a key the site does not trust.
    writeFileSync(join(pkg, 'train_holt.py'), 'fit(alpha=0.4, beta=0.1)\n');
    signPackage(pkg, newKeyPair().privatePem);
    await expect(register()).rejects.toThrow(/not in the trust directory/);

    expect(await models()).toEqual(['gas-forecast 2.0']);
    const [[n]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ai_model.registered'");
    expect(n?.n).toBe(1);
  });

  it('gives a model that an AI engineer can put into a shadow run', async () => {
    const r = await register();
    const hash = await hashPassword(PW, { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
    await pool.query("INSERT INTO users (id, username, display_name, password_hash, mfa_required, mfa_secret_enc) VALUES (1, 'aieng', 'AI Engineer', ?, 1, ?)", [hash, seal(MFA_KEY, SECRET)]);
    await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT 1, id FROM roles WHERE code = 'ai_eng'");
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
    const c = new ApiClient(api.url);
    expect((await c.login('aieng', PW)).body.mfaRequired).toBe(true);
    expect((await c.req('POST', '/auth/mfa', { code: await new TotpCodes().next('aieng', SECRET) })).status).toBe(200);

    const listed = (await c.req('GET', '/ai/models')).body.models;
    expect(listed).toEqual([expect.objectContaining({ id: r.modelId, name: 'gas-forecast', version: '2.0', kind: 'forecast', status: 'not deployed', signingKeyId: keys.keyId })]);
    const shadow = await c.req('POST', '/ai/deployments', { modelId: r.modelId, stage: 'shadow', confidenceThreshold: 0.5, reason: 'Shadow trial of forecast 2.0' });
    expect(shadow.status).toBe(201);
  });
});
