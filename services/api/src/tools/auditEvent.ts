/**
 * Writes one entry to the hash-chained audit log for an operations step done
 * outside the application, such as installing a release or running a
 * migration (SDD 11.4 step 5).
 *
 *   node services/api/dist/tools/auditEvent.js --action release.install \
 *     --entity release --entity-id 1.2.0 --reason "Change 2026-041" [--detail '{"host":"app1"}']
 *
 * Database: IGPMS_DB_URL_FILE or IGPMS_DB_URL, and IGPMS_DB_CA_FILE, as for
 * the services. The entry's device identity is "ops:<host>", or IGPMS_OPS_ACTOR
 * (for example the administrator's login on the server) when set.
 */
import { hostname } from 'os';
import { Env, createIgpmsPool, writeAudit } from '@igpms/shared';

export interface AuditEventArgs {
  action: string;
  entity?: string;
  entityId?: string;
  reason: string;
  detail?: unknown;
}

export function parseArgs(argv: string[]): AuditEventArgs {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === undefined || !/^--(action|entity|entity-id|reason|detail)$/.test(k) || v === undefined) throw new Error(`unexpected argument ${k ?? ''}`);
    out[k.slice(2)] = v;
  }
  const action = out.action;
  if (action === undefined || !/^[a-z][a-z0-9_.-]{2,63}$/.test(action)) throw new Error('--action is required: lower-case letters, digits, . _ -');
  const reason = out.reason;
  if (reason === undefined || reason.trim().length < 5) throw new Error('--reason is required, at least 5 characters');
  let detail: unknown;
  if (out.detail !== undefined) {
    try {
      detail = JSON.parse(out.detail);
    } catch {
      throw new Error('--detail must be JSON');
    }
  }
  return {
    action,
    reason: reason.trim(),
    ...(out.entity !== undefined && { entity: out.entity }),
    ...(out['entity-id'] !== undefined && { entityId: out['entity-id'] }),
    ...(detail !== undefined && { detail }),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const env = new Env();
  const url = env.secret('IGPMS_DB_URL') ?? '';
  const ca = env.file('IGPMS_DB_CA_FILE', false);
  const actor = env.optional('IGPMS_OPS_ACTOR');
  env.done();
  const pool = createIgpmsPool(url, ca === undefined ? {} : { ssl: { ca: ca.toString('utf8'), rejectUnauthorized: true } });
  try {
    const id = await writeAudit(
      pool,
      {
        userId: null,
        deviceIdentity: `ops:${actor ?? hostname()}`.slice(0, 128),
        action: args.action,
        entity: args.entity ?? null,
        entityId: args.entityId ?? null,
        after: args.detail ?? null,
        reason: args.reason,
      },
      Date.now(),
    );
    process.stdout.write(`audit entry ${id} written\n`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`audit entry not written: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
