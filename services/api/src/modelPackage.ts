import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { isAbsolute, join, normalize, sep } from 'path';

/*
 * Signed AI model packages (SDD 9.4).
 *
 * A package is a directory:
 *   manifest.json   what the model is (see Manifest), with the SHA-256 of every file it lists
 *   signature.json  {format, alg: "ed25519", keyId, signature}: an Ed25519 signature over
 *                   the exact bytes of manifest.json, so it also covers every listed file
 *   ...             the files the manifest lists, such as the training script or report
 *
 * Packages are signed on AI-1, where the private key stays. Servers hold only
 * public keys, in the trust directory. A key's id is the first 16 hex digits of
 * the SHA-256 of its public key (DER, SubjectPublicKeyInfo).
 *
 * The model types and parameter limits match what the AI service runs
 * (services/ai/igpms_ai/models.py), so a package that verifies is one the
 * service can use.
 */

export const MANIFEST_FILE = 'manifest.json';
export const SIGNATURE_FILE = 'signature.json';
const FORMAT = 1;

export type ModelType = 'robust_zscore' | 'exp_smoothing';
export type OutputKind = 'anomaly' | 'sensor_fault' | 'maintenance' | 'forecast';

/** What each implemented model type may report. */
export const MODEL_TYPES: Record<ModelType, OutputKind[]> = {
  robust_zscore: ['anomaly', 'sensor_fault'],
  exp_smoothing: ['forecast'],
};

export interface PackageFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface Manifest {
  format: 1;
  name: string;
  version: string;
  modelType: ModelType;
  outputKind: OutputKind;
  training: { from: string; to: string; script: string; data?: string };
  features: string[];
  params: Record<string, number | number[]>;
  metrics: Record<string, number>;
  files: PackageFile[];
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEX64 = /^[0-9a-f]{64}$/;

type Bad = (msg: string) => Error;
const bad: Bad = (msg) => new Error(`manifest: ${msg}`);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isInt = (v: unknown): v is number => isNum(v) && Number.isInteger(v);

function onlyKeys(o: Record<string, unknown>, keys: string[], where: string): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw bad(`unknown field ${where}${k}`);
}

function validDate(s: unknown, name: string): string {
  if (typeof s !== 'string' || !DATE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) {
    throw bad(`${name} must be a date as YYYY-MM-DD`);
  }
  return s;
}

/** A path inside the package directory, written with forward slashes. */
export function safePath(p: unknown): string {
  if (typeof p !== 'string' || p === '' || p.length > 200) throw bad('a file path must be 1 to 200 characters');
  if (p.includes('\\') || isAbsolute(p) || /^[A-Za-z]:/.test(p)) throw bad(`file path ${p} must be relative, with forward slashes`);
  const parts = p.split('/');
  if (parts.some((x) => x === '' || x === '.' || x === '..')) throw bad(`file path ${p} must stay inside the package`);
  if (p === MANIFEST_FILE || p === SIGNATURE_FILE) throw bad(`${p} cannot be listed as a package file`);
  return p;
}

const ZSCORE_PARAMS: Record<string, 'pos' | 'int' | 'frac' | 'nonneg'> = {
  baseline_days: 'pos',
  watch_z: 'pos',
  anomaly_z: 'pos',
  min_good_fraction: 'frac',
  recent_minutes: 'int',
  max_age_minutes: 'int',
  min_scale_fraction: 'nonneg',
  flatline_minutes: 'int',
};
const SMOOTHING_PARAMS = ['alpha', 'beta', 'history_minutes', 'horizons', 'min_points'];

/** The parameter checks of ZScoreParams and SmoothingParams.from_manifest, made strict. */
export function checkParams(type: ModelType, params: unknown): Record<string, number | number[]> {
  if (!isObj(params)) throw bad('params must be an object');
  if (type === 'robust_zscore') {
    onlyKeys(params, Object.keys(ZSCORE_PARAMS), 'params.');
    for (const [k, v] of Object.entries(params)) {
      const rule = ZSCORE_PARAMS[k];
      if (rule === 'int' ? !isInt(v) || v < 1 : !isNum(v) || (rule === 'nonneg' ? v < 0 || v >= 1 : v <= 0)) throw bad(`params.${k} is out of range`);
    }
    const watch = (params.watch_z as number | undefined) ?? 3;
    const anomaly = (params.anomaly_z as number | undefined) ?? 5;
    if (!(watch < anomaly)) throw bad('params need watch_z < anomaly_z');
    if (params.min_good_fraction !== undefined && (params.min_good_fraction as number) > 1) throw bad('params.min_good_fraction must be at most 1');
    return params as Record<string, number>;
  }
  onlyKeys(params, SMOOTHING_PARAMS, 'params.');
  const { alpha, beta, history_minutes: hist, horizons, min_points: minPoints } = params;
  if (alpha !== undefined && (!isNum(alpha) || alpha <= 0 || alpha > 1)) throw bad('params.alpha must be in (0, 1]');
  if (beta !== undefined && (!isNum(beta) || beta < 0 || beta > 1)) throw bad('params.beta must be in [0, 1]');
  if (hist !== undefined && (!isInt(hist) || hist < 1)) throw bad('params.history_minutes must be a whole number of minutes');
  if (minPoints !== undefined && (!isInt(minPoints) || minPoints < 1)) throw bad('params.min_points must be a whole number');
  if (horizons !== undefined && (!Array.isArray(horizons) || horizons.length === 0 || horizons.some((h) => !isInt(h) || h < 1 || h > 60))) {
    throw bad('params.horizons must be 1 to 60 minutes (SDD 9.2)');
  }
  return params as Record<string, number | number[]>;
}

/**
 * Checks a manifest. With hashed = false the files need only their paths
 * (the state before signing fills in sha256 and bytes).
 */
export function checkManifest(m: unknown, opts: { hashed: boolean; today?: string } = { hashed: true }): Manifest {
  if (!isObj(m)) throw bad('must be a JSON object');
  onlyKeys(m, ['format', 'name', 'version', 'modelType', 'outputKind', 'training', 'features', 'params', 'metrics', 'files'], '');
  if (m.format !== FORMAT) throw bad(`format must be ${FORMAT}`);
  if (typeof m.name !== 'string' || !NAME.test(m.name)) throw bad('name must be 1-64 lower-case letters, digits, dot, dash or underscore');
  if (typeof m.version !== 'string' || !VERSION.test(m.version)) throw bad('version must be 1-32 letters, digits, dot, dash or underscore');
  if (typeof m.modelType !== 'string' || !Object.keys(MODEL_TYPES).includes(m.modelType)) {
    throw bad(`modelType must be one the AI service runs: ${Object.keys(MODEL_TYPES).join(', ')}`);
  }
  const type = m.modelType as ModelType;
  if (typeof m.outputKind !== 'string' || !MODEL_TYPES[type].includes(m.outputKind as OutputKind)) {
    throw bad(`outputKind for ${type} must be ${MODEL_TYPES[type].join(' or ')}`);
  }
  if (!isObj(m.training)) throw bad('training must be an object with from, to and script');
  onlyKeys(m.training, ['from', 'to', 'script', 'data'], 'training.');
  const from = validDate(m.training.from, 'training.from');
  const to = validDate(m.training.to, 'training.to');
  if (from > to) throw bad('training.from must not be after training.to');
  if (opts.today !== undefined && to > opts.today) throw bad('training.to is in the future');
  if (typeof m.training.script !== 'string' || m.training.script.trim() === '' || m.training.script.length > 200) throw bad('training.script must name the training script');
  if (m.training.data !== undefined && (typeof m.training.data !== 'string' || m.training.data.length > 500)) throw bad('training.data must be text, at most 500 characters');
  if (!Array.isArray(m.features) || m.features.length === 0 || m.features.some((f) => typeof f !== 'string' || f === '' || f.length > 64)) {
    throw bad('features must list the model inputs');
  }
  const params = checkParams(type, m.params ?? {});
  const metrics = m.metrics ?? {};
  if (!isObj(metrics) || Object.values(metrics).some((v) => !isNum(v))) throw bad('metrics must map names to numbers');
  if (!Array.isArray(m.files ?? [])) throw bad('files must be a list');
  const seen = new Set<string>();
  const files = ((m.files ?? []) as unknown[]).map((f) => {
    if (!isObj(f)) throw bad('each file must be an object');
    onlyKeys(f, ['path', 'sha256', 'bytes'], 'files[].');
    const path = safePath(f.path);
    if (seen.has(path)) throw bad(`file ${path} is listed twice`);
    seen.add(path);
    if (opts.hashed || f.sha256 !== undefined || f.bytes !== undefined) {
      if (typeof f.sha256 !== 'string' || !HEX64.test(f.sha256)) throw bad(`file ${path} needs its sha256`);
      if (!isInt(f.bytes) || f.bytes < 0) throw bad(`file ${path} needs its size in bytes`);
    }
    return { path, sha256: f.sha256 as string, bytes: f.bytes as number };
  });
  return {
    format: FORMAT,
    name: m.name,
    version: m.version,
    modelType: type,
    outputKind: m.outputKind as OutputKind,
    training: { from, to, script: m.training.script, ...(m.training.data !== undefined && { data: m.training.data as string }) },
    features: m.features as string[],
    params,
    metrics: metrics as Record<string, number>,
    files,
  };
}

export const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export function keyIdOf(key: KeyObject): string {
  return sha256Hex(key.export({ type: 'spki', format: 'der' }) as Buffer).slice(0, 16);
}

/** A new signing key pair as PEM text. */
export function newKeyPair(): { keyId: string; privatePem: string; publicPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId: keyIdOf(publicKey),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
  };
}

/** Public keys in the trust directory (*.pem), by key id. */
export function loadTrustedKeys(dir: string): Map<string, KeyObject> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`trust directory ${dir} does not exist`);
  const keys = new Map<string, KeyObject>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.pem')).sort()) {
    const pem = readFileSync(join(dir, f), 'utf8');
    if (pem.includes('PRIVATE KEY')) throw new Error(`${f} in the trust directory is a private key; only public keys belong there`);
    let key: KeyObject;
    try {
      key = createPublicKey(pem);
    } catch {
      throw new Error(`${f} in the trust directory is not a public key`);
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${f} in the trust directory is not an Ed25519 key`);
    keys.set(keyIdOf(key), key);
  }
  if (keys.size === 0) throw new Error(`no trusted keys (*.pem) in ${dir}`);
  return keys;
}

function packageFile(dir: string, rel: string): string {
  const full = normalize(join(dir, ...rel.split('/')));
  if (!full.startsWith(normalize(dir) + sep)) throw bad(`file path ${rel} must stay inside the package`);
  return full;
}

/**
 * Hashes the listed files into manifest.json, writes it back and signs it.
 * Returns the key id and the package hash (SHA-256 of the signed manifest).
 */
export function signPackage(dir: string, privatePem: string, today?: string): { keyId: string; packageSha256: string; manifest: Manifest } {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the signing key is not an Ed25519 key');
  const raw = readJson(join(dir, MANIFEST_FILE), MANIFEST_FILE);
  const draft = checkManifest(raw, { hashed: false, ...(today !== undefined && { today }) });
  const files = draft.files.map((f) => {
    const full = packageFile(dir, f.path);
    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`listed file ${f.path} is missing`);
    const b = readFileSync(full);
    return { path: f.path, sha256: sha256Hex(b), bytes: b.length };
  });
  const manifest: Manifest = { ...draft, files };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const signature = sign(null, bytes, key);
  const keyId = keyIdOf(createPublicKey(key));
  writeFileSync(join(dir, MANIFEST_FILE), bytes);
  writeFileSync(join(dir, SIGNATURE_FILE), `${JSON.stringify({ format: FORMAT, alg: 'ed25519', keyId, signature: signature.toString('base64') }, null, 2)}\n`);
  return { keyId, packageSha256: sha256Hex(bytes), manifest };
}

function readJson(path: string, name: string): unknown {
  if (!existsSync(path)) throw new Error(`${name} is missing`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

export interface VerifiedPackage {
  manifest: Manifest;
  manifestBytes: Buffer;
  packageSha256: string;
  keyId: string;
  signature: Buffer;
}

/** Checks the signature against the trusted keys, then the manifest and every listed file. */
export function verifyPackage(dir: string, trusted: Map<string, KeyObject>, today?: string): VerifiedPackage {
  const manifestPath = join(dir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) throw new Error(`${MANIFEST_FILE} is missing`);
  const manifestBytes = readFileSync(manifestPath);
  const sig = readJson(join(dir, SIGNATURE_FILE), SIGNATURE_FILE);
  if (!isObj(sig) || sig.format !== FORMAT || sig.alg !== 'ed25519' || typeof sig.keyId !== 'string' || typeof sig.signature !== 'string') {
    throw new Error(`${SIGNATURE_FILE} must hold format 1, alg ed25519, keyId and signature`);
  }
  const key = trusted.get(sig.keyId);
  if (key === undefined) throw new Error(`the package is signed with key ${sig.keyId}, which is not in the trust directory`);
  const signature = Buffer.from(sig.signature, 'base64');
  if (signature.length !== 64 || !verify(null, manifestBytes, key, signature)) throw new Error('the signature does not match manifest.json: the package was changed after signing, or signed with another key');
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new Error(`${MANIFEST_FILE} is not valid JSON`);
  }
  const manifest = checkManifest(parsed, { hashed: true, ...(today !== undefined && { today }) });
  for (const f of manifest.files) {
    const full = packageFile(dir, f.path);
    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`listed file ${f.path} is missing`);
    const b = readFileSync(full);
    if (b.length !== f.bytes || sha256Hex(b) !== f.sha256) throw new Error(`file ${f.path} does not match its hash in the manifest`);
  }
  return { manifest, manifestBytes, packageSha256: sha256Hex(manifestBytes), keyId: sig.keyId, signature };
}
