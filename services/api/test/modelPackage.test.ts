import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { checkManifest, checkParams, loadTrustedKeys, newKeyPair, safePath, signPackage, verifyPackage } from '../src/modelPackage.js';
import { keygen, parseArgs } from '../src/tools/aiModel.js';

const MANIFEST = {
  format: 1,
  name: 'gas-anomaly',
  version: '1.3',
  modelType: 'robust_zscore',
  outputKind: 'anomaly',
  training: { from: '2026-09-01', to: '2026-11-30', script: 'train.py', data: 'S01 readings_1m export' },
  features: ['avg_1m', 'good_fraction'],
  params: { watch_z: 3.5, anomaly_z: 6, recent_minutes: 5 },
  metrics: { falseAlertsPer100ChWeek: 0.4 },
  files: [{ path: 'train.py' }, { path: 'report/summary.txt' }],
};

describe('AI model packages', () => {
  let root: string;
  let pkg: string;
  let trust: string;
  let keys: ReturnType<typeof newKeyPair>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'igpms-model-'));
    pkg = join(root, 'pkg');
    trust = join(root, 'trust');
    mkdirSync(join(pkg, 'report'), { recursive: true });
    mkdirSync(trust);
    writeFileSync(join(pkg, 'manifest.json'), JSON.stringify(MANIFEST));
    writeFileSync(join(pkg, 'train.py'), 'print("train")\n');
    writeFileSync(join(pkg, 'report', 'summary.txt'), 'false alerts 0.4 per 100 channels a week\n');
    keys = newKeyPair();
    writeFileSync(join(trust, 'site.pub.pem'), keys.publicPem);
  });
  afterEach(() => rmdirSync(root, { recursive: true }));

  it('signs a package and verifies it against the trusted key', () => {
    const s = signPackage(pkg, keys.privatePem, '2026-12-22');
    expect(s.keyId).toBe(keys.keyId);
    const v = verifyPackage(pkg, loadTrustedKeys(trust), '2026-12-22');
    expect(v.packageSha256).toBe(s.packageSha256);
    expect(v.keyId).toBe(keys.keyId);
    expect(v.manifest.files).toEqual([
      { path: 'train.py', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: 15 },
      { path: 'report/summary.txt', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: 41 },
    ]);
    // Signing again gives the same manifest bytes, so the package hash is stable.
    expect(signPackage(pkg, keys.privatePem).packageSha256).toBe(s.packageSha256);
  });

  it('refuses a changed manifest, a changed file, a missing file and an unknown key', () => {
    signPackage(pkg, keys.privatePem);
    const trusted = loadTrustedKeys(trust);
    const manifest = readFileSync(join(pkg, 'manifest.json'), 'utf8');

    writeFileSync(join(pkg, 'manifest.json'), manifest.replace('"anomaly_z": 6', '"anomaly_z": 9'));
    expect(() => verifyPackage(pkg, trusted)).toThrow(/signature does not match manifest.json/);
    writeFileSync(join(pkg, 'manifest.json'), manifest);

    writeFileSync(join(pkg, 'train.py'), 'print("other")\n');
    expect(() => verifyPackage(pkg, trusted)).toThrow(/file train.py does not match its hash/);
    rmdirSync(join(pkg, 'report'), { recursive: true });
    writeFileSync(join(pkg, 'train.py'), 'print("train")\n');
    expect(() => verifyPackage(pkg, trusted)).toThrow(/listed file report\/summary.txt is missing/);

    const other = newKeyPair();
    mkdirSync(join(root, 'trust2'));
    writeFileSync(join(root, 'trust2', 'other.pem'), other.publicPem);
    expect(() => verifyPackage(pkg, loadTrustedKeys(join(root, 'trust2')))).toThrow(new RegExp(`signed with key ${keys.keyId}, which is not in the trust directory`));
  });

  it('accepts only public Ed25519 keys in the trust directory', () => {
    writeFileSync(join(trust, 'oops.pem'), keys.privatePem);
    expect(() => loadTrustedKeys(trust)).toThrow(/oops.pem in the trust directory is a private key/);
    expect(() => loadTrustedKeys(join(root, 'none'))).toThrow(/does not exist/);
    mkdirSync(join(root, 'empty'));
    expect(() => loadTrustedKeys(join(root, 'empty'))).toThrow(/no trusted keys/);
  });

  it('checks the manifest against what the AI service can run', () => {
    const m = (over: Record<string, unknown>) => ({ ...MANIFEST, files: [], ...over });
    expect(checkManifest(m({}), { hashed: true }).name).toBe('gas-anomaly');
    expect(() => checkManifest(m({ modelType: 'isolation_forest' }))).toThrow(/modelType must be one the AI service runs: robust_zscore, exp_smoothing/);
    expect(() => checkManifest(m({ outputKind: 'forecast' }))).toThrow(/outputKind for robust_zscore must be anomaly or sensor_fault/);
    expect(() => checkManifest(m({ name: 'Gas Anomaly' }))).toThrow(/name must be/);
    expect(() => checkManifest(m({ training: { from: '2026-12-01', to: '2026-11-01', script: 'x' } }))).toThrow(/from must not be after/);
    expect(() => checkManifest(m({ training: { from: '2026-02-30', to: '2026-03-01', script: 'x' } }))).toThrow(/training.from must be a date/);
    expect(() => checkManifest(m({}), { hashed: true, today: '2026-11-15' })).toThrow(/training.to is in the future/);
    expect(() => checkManifest(m({ features: [] }))).toThrow(/features must list/);
    expect(() => checkManifest(m({ extra: 1 }))).toThrow(/unknown field extra/);
    expect(() => checkManifest(m({ files: [{ path: 'a.txt' }] }), { hashed: true })).toThrow(/file a.txt needs its sha256/);
    expect(() => checkManifest(m({ files: [{ path: 'a.txt' }, { path: 'a.txt' }] }), { hashed: false })).toThrow(/listed twice/);
  });

  it('keeps file paths inside the package', () => {
    expect(safePath('report/summary.txt')).toBe('report/summary.txt');
    for (const p of ['../secret', 'a/../../b', '/etc/passwd', 'C:/x', 'a\\b', 'a//b', './a', 'manifest.json', '']) expect(() => safePath(p)).toThrow();
  });

  it('applies the parameter limits of the Python models', () => {
    expect(checkParams('robust_zscore', {})).toEqual({});
    expect(() => checkParams('robust_zscore', { watch_z: 5, anomaly_z: 5 })).toThrow(/watch_z < anomaly_z/);
    expect(() => checkParams('robust_zscore', { watch_z: 6 })).toThrow(/watch_z < anomaly_z/); // default anomaly_z is 5
    expect(() => checkParams('robust_zscore', { min_good_fraction: 1.2 })).toThrow(/at most 1/);
    expect(() => checkParams('robust_zscore', { recent_minutes: 2.5 })).toThrow(/recent_minutes is out of range/);
    expect(() => checkParams('robust_zscore', { min_scale_fraction: 1 })).toThrow(/out of range/);
    expect(() => checkParams('robust_zscore', { alpha: 0.3 })).toThrow(/unknown field params.alpha/);
    expect(checkParams('exp_smoothing', { alpha: 1, beta: 0, horizons: [15, 30, 60] })).toEqual({ alpha: 1, beta: 0, horizons: [15, 30, 60] });
    expect(() => checkParams('exp_smoothing', { alpha: 0 })).toThrow(/alpha/);
    expect(() => checkParams('exp_smoothing', { horizons: [90] })).toThrow(/1 to 60 minutes/);
    expect(() => checkParams('exp_smoothing', { horizons: [] })).toThrow(/1 to 60 minutes/);
  });

  it('writes a key pair whose public half is trusted and whose private half signs', () => {
    const k = keygen(join(root, 'keys'));
    expect(readFileSync(k.privatePath, 'utf8')).toMatch(/BEGIN PRIVATE KEY/);
    mkdirSync(join(root, 'trust3'));
    writeFileSync(join(root, 'trust3', 'k.pem'), readFileSync(k.publicPath));
    const trusted = loadTrustedKeys(join(root, 'trust3'));
    expect([...trusted.keys()]).toEqual([k.keyId]);
    expect(signPackage(pkg, readFileSync(k.privatePath, 'utf8')).keyId).toBe(k.keyId);
    expect(verifyPackage(pkg, trusted).keyId).toBe(k.keyId);
    expect(keygen(join(root, 'keys')).keyId).not.toBe(k.keyId);
    writeFileSync(join(root, 'afile'), 'x');
    expect(() => keygen(join(root, 'afile'))).toThrow(/is not a directory/);
  });
});

describe('aiModel command line', () => {
  it('parses each command and refuses what does not belong', () => {
    expect(parseArgs(['keygen', '--out', 'k'])).toEqual({ cmd: 'keygen', out: 'k' });
    expect(parseArgs(['sign', '--package', 'p', '--key', 'k.pem'])).toEqual({ cmd: 'sign', pkg: 'p', key: 'k.pem' });
    expect(parseArgs(['verify', '--package', 'p'])).toEqual({ cmd: 'verify', pkg: 'p' });
    expect(parseArgs(['register', '--package', 'p', '--reason', ' Change 2026-114 ', '--trust', 't'])).toEqual({ cmd: 'register', pkg: 'p', reason: 'Change 2026-114', trust: 't' });
    expect(() => parseArgs([])).toThrow(/first give a command/);
    expect(() => parseArgs(['deploy'])).toThrow(/first give a command/);
    expect(() => parseArgs(['sign', '--package', 'p'])).toThrow(/sign needs --key/);
    expect(() => parseArgs(['verify', '--package', 'p', '--key', 'k'])).toThrow(/verify does not take --key/);
    expect(() => parseArgs(['register', '--package', 'p', '--reason', 'x'])).toThrow(/at least 5 characters/);
    expect(() => parseArgs(['keygen', '--out'])).toThrow(/--out needs a value/);
    expect(() => parseArgs(['keygen', '--out', 'a', '--out', 'b'])).toThrow(/given twice/);
  });
});
