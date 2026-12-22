/**
 * Signs, checks and registers AI model packages (SDD 9.4).
 *
 *   node services/api/dist/tools/aiModel.js keygen --out <dir>
 *     A new Ed25519 key pair. Keep the private key on AI-1, readable only by the
 *     AI engineers. Copy the public key (.pub.pem) into each server's trust
 *     directory through a site change.
 *
 *   node services/api/dist/tools/aiModel.js sign --package <dir> --key <private.pem>
 *     Hashes the files the manifest lists into manifest.json and signs it.
 *
 *   node services/api/dist/tools/aiModel.js verify --package <dir> [--trust <dir>]
 *     Checks the signature, the manifest and every listed file. No database.
 *
 *   node services/api/dist/tools/aiModel.js register --package <dir> --reason "<text>" [--trust <dir>]
 *     Verifies the package and adds the model to ai_models, with the signed
 *     manifest, the signature and the key id, and an audit record. A model
 *     starts undeployed; holders of ai.deploy start its shadow run in the web
 *     client.
 *
 * Trust directory: --trust, else IGPMS_AI_TRUST_DIR, else /etc/igpms/ai-trust.
 * Database (register): IGPMS_DB_URL_FILE or IGPMS_DB_URL, and IGPMS_DB_CA_FILE.
 * The audit record names the device "ops:<host>", or IGPMS_OPS_ACTOR when set.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Env, createIgpmsPool, toSqlDateTime, writeAudit } from '@igpms/shared';
import { loadTrustedKeys, newKeyPair, signPackage, verifyPackage, type VerifiedPackage } from '../modelPackage.js';

export const DEFAULT_TRUST_DIR = '/etc/igpms/ai-trust';

export type AiModelArgs =
  | { cmd: 'keygen'; out: string }
  | { cmd: 'sign'; pkg: string; key: string }
  | { cmd: 'verify'; pkg: string; trust?: string }
  | { cmd: 'register'; pkg: string; trust?: string; reason: string };

const OPTIONS: Record<AiModelArgs['cmd'], { required: string[]; optional: string[] }> = {
  keygen: { required: ['out'], optional: [] },
  sign: { required: ['package', 'key'], optional: [] },
  verify: { required: ['package'], optional: ['trust'] },
  register: { required: ['package', 'reason'], optional: ['trust'] },
};

export function parseArgs(argv: string[]): AiModelArgs {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || !(cmd in OPTIONS)) throw new Error('first give a command: keygen, sign, verify or register');
  const spec = OPTIONS[cmd as AiModelArgs['cmd']];
  const out: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i] as string;
    const v = rest[i + 1];
    const name = k.slice(2);
    if (!k.startsWith('--') || ![...spec.required, ...spec.optional].includes(name)) throw new Error(`${cmd} does not take ${k}`);
    if (v === undefined || v.startsWith('--')) throw new Error(`${k} needs a value`);
    if (out[name] !== undefined) throw new Error(`${k} given twice`);
    out[name] = v;
  }
  for (const r of spec.required) if (out[r] === undefined) throw new Error(`${cmd} needs --${r}`);
  if (cmd === 'register' && (out.reason as string).trim().length < 5) throw new Error('--reason must be at least 5 characters');
  switch (cmd) {
    case 'keygen':
      return { cmd, out: out.out as string };
    case 'sign':
      return { cmd, pkg: out.package as string, key: out.key as string };
    case 'verify':
      return { cmd, pkg: out.package as string, ...(out.trust !== undefined && { trust: out.trust }) };
    default:
      return { cmd: 'register', pkg: out.package as string, reason: (out.reason as string).trim(), ...(out.trust !== undefined && { trust: out.trust }) };
  }
}

/** Writes a new key pair into dir; never overwrites. */
export function keygen(dir: string): { keyId: string; privatePath: string; publicPath: string } {
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  mkdirSync(dir, { recursive: true });
  const k = newKeyPair();
  const privatePath = join(dir, `igpms-ai-${k.keyId}.key.pem`);
  const publicPath = join(dir, `igpms-ai-${k.keyId}.pub.pem`);
  if (existsSync(privatePath) || existsSync(publicPath)) throw new Error(`a key ${k.keyId} already exists in ${dir}`);
  writeFileSync(privatePath, k.privatePem, { mode: 0o600, flag: 'wx' });
  writeFileSync(publicPath, k.publicPem, { mode: 0o644, flag: 'wx' });
  return { keyId: k.keyId, privatePath, publicPath };
}

export interface RegisterContext {
  now: number;
  /** Who ran the tool, for the audit log: "ops:<actor>". */
  actor: string;
}

export interface Registered {
  modelId: number;
  pkg: VerifiedPackage;
}

/** Verifies the package and adds the model. Refuses a name and version already registered. */
export async function registerModel(pool: Pool, a: { pkg: string; trustDir: string; reason: string }, ctx: RegisterContext): Promise<Registered> {
  const today = new Date(ctx.now).toISOString().slice(0, 10);
  const pkg = verifyPackage(a.pkg, loadTrustedKeys(a.trustDir), today);
  const m = pkg.manifest;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[dup]] = await conn.query<RowDataPacket[]>('SELECT id, package_sha256 FROM ai_models WHERE name = ? AND version = ? FOR UPDATE', [m.name, m.version]);
    if (dup !== undefined) {
      throw new Error(
        dup.package_sha256 === pkg.packageSha256
          ? `${m.name} ${m.version} is already registered as model ${dup.id as number}`
          : `${m.name} ${m.version} is already registered (model ${dup.id as number}) from a different package; give the new package a new version`,
      );
    }
    const [ins] = await conn.query<ResultSetHeader>(
      `INSERT INTO ai_models (name, version, model_type, output_kind, package_sha256, signature_ok, signing_key_id, signature,
                              training_from, training_to, manifest, manifest_signed, metrics, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        m.name,
        m.version,
        m.modelType,
        m.outputKind,
        pkg.packageSha256,
        pkg.keyId,
        pkg.signature,
        m.training.from,
        m.training.to,
        JSON.stringify(m),
        pkg.manifestBytes,
        Object.keys(m.metrics).length === 0 ? null : JSON.stringify(m.metrics),
        toSqlDateTime(ctx.now),
      ],
    );
    await writeAudit(
      conn,
      {
        userId: null,
        deviceIdentity: `ops:${ctx.actor}`.slice(0, 128),
        action: 'ai_model.registered',
        entity: 'ai_model',
        entityId: String(ins.insertId),
        after: { name: m.name, version: m.version, modelType: m.modelType, outputKind: m.outputKind, packageSha256: pkg.packageSha256, signingKeyId: pkg.keyId, training: m.training },
        reason: a.reason,
      },
      ctx.now,
    );
    await conn.commit();
    return { modelId: ins.insertId, pkg };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

const describe = (p: VerifiedPackage) =>
  [
    `${p.manifest.name} ${p.manifest.version}: ${p.manifest.modelType}, reports ${p.manifest.outputKind}`,
    `trained on ${p.manifest.training.from} to ${p.manifest.training.to} with ${p.manifest.training.script}`,
    `signed with key ${p.keyId}; package SHA-256 ${p.packageSha256}`,
    p.manifest.files.length === 1 ? '1 listed file matches its hash' : `${p.manifest.files.length} listed files match their hashes`,
  ].join('\n');

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === 'keygen') {
    const k = keygen(args.out);
    process.stdout.write(
      [
        `Key ${k.keyId}`,
        `private: ${k.privatePath}  (keep on AI-1; never copy it to a server)`,
        `public:  ${k.publicPath}  (copy into each server's trust directory)`,
        '',
      ].join('\n'),
    );
    return;
  }
  if (args.cmd === 'sign') {
    const r = signPackage(args.pkg, readFileSync(args.key, 'utf8'), new Date().toISOString().slice(0, 10));
    process.stdout.write(`Signed ${r.manifest.name} ${r.manifest.version} with key ${r.keyId}; package SHA-256 ${r.packageSha256}\n`);
    return;
  }
  const env = new Env();
  const trustDir = args.trust ?? env.optional('IGPMS_AI_TRUST_DIR') ?? DEFAULT_TRUST_DIR;
  if (args.cmd === 'verify') {
    env.done();
    const p = verifyPackage(args.pkg, loadTrustedKeys(trustDir), new Date().toISOString().slice(0, 10));
    process.stdout.write(`Package OK\n${describe(p)}\n`);
    return;
  }
  const url = env.secret('IGPMS_DB_URL') ?? '';
  const ca = env.file('IGPMS_DB_CA_FILE', false);
  const actor = env.optional('IGPMS_OPS_ACTOR');
  env.done();
  const pool = createIgpmsPool(url, ca === undefined ? {} : { ssl: { ca: ca.toString('utf8'), rejectUnauthorized: true } });
  try {
    const r = await registerModel(pool, { pkg: args.pkg, trustDir, reason: args.reason }, { now: Date.now(), actor: actor ?? hostname() });
    process.stdout.write(`Registered model ${r.modelId}\n${describe(r.pkg)}\nStart its shadow run on the AI advisory page.\n`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`nothing changed: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
