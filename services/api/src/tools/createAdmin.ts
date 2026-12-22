/**
 * Creates the site's first Super Administrator, or recovers a Super
 * Administrator who has lost their authenticator or password. Run on an APP
 * server with the API's database account, the same way as auditEvent.js.
 *
 *   node services/api/dist/tools/createAdmin.js --username admin --display-name "Site Admin" \
 *     [--email admin@site.local] --reason "Site commissioning, change 2026-001"
 *
 *   node services/api/dist/tools/createAdmin.js --recover admin [--new-password] \
 *     --reason "Lost phone, ticket 412"
 *
 * The password is read from the terminal without echo (asked twice), or as the
 * first line of stdin when stdin is not a terminal. It is never taken from the
 * command line, where other users of the server could see it.
 *
 * The account always has MFA required. The tool prints a one-time setup code
 * that the administrator needs, with the password, to link an authenticator
 * at the first login (SDD 10.3).
 *
 * Creating refuses while any active Super Administrator exists: after that,
 * users are managed in the web client. Recovering is limited to users who hold
 * the Super Administrator role. It unlocks the account, unlinks the
 * authenticator, ends the user's sessions and issues a new setup code, and with
 * --new-password also sets a new password. Both are written to the audit log
 * with the device identity "ops:<host>", or IGPMS_OPS_ACTOR when set.
 *
 * Database: IGPMS_DB_URL_FILE or IGPMS_DB_URL, and IGPMS_DB_CA_FILE.
 */
import { hostname } from 'os';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { Env, createIgpmsPool, toSqlDateTime, writeAudit } from '@igpms/shared';
import { newSetupCode, SETUP_CODE_TTL_MS } from '../mfa.js';
import { ARGON2_DEFAULTS, hashPassword, passwordProblem, type Argon2Params } from '../passwords.js';
import { USERNAME } from '../users.js';

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const SUPER_ADMIN = 'super_admin';

export type CreateAdminArgs =
  | { mode: 'create'; username: string; displayName: string; email?: string; reason: string }
  | { mode: 'recover'; username: string; newPassword: boolean; reason: string };

export function parseArgs(argv: string[]): CreateAdminArgs {
  const out: Record<string, string> = {};
  let newPassword = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i] as string;
    if (k === '--new-password') {
      newPassword = true;
      continue;
    }
    const v = argv[i + 1];
    if (!/^--(username|display-name|email|reason|recover)$/.test(k) || v === undefined || v.startsWith('--')) throw new Error(`unexpected argument ${k}`);
    if (out[k.slice(2)] !== undefined) throw new Error(`${k} given twice`);
    out[k.slice(2)] = v;
    i++;
  }
  const reason = (out.reason ?? '').trim();
  if (reason.length < 5) throw new Error('--reason is required, at least 5 characters');
  if (out.recover !== undefined) {
    if (out.username !== undefined || out['display-name'] !== undefined || out.email !== undefined) throw new Error('--recover takes only --new-password and --reason');
    return { mode: 'recover', username: out.recover, newPassword, reason };
  }
  if (newPassword) throw new Error('--new-password only goes with --recover');
  const username = out.username;
  if (username === undefined || !USERNAME.test(username)) {
    throw new Error('--username is required: 3-64 lower-case letters, digits, dot, dash or underscore, starting with a letter or digit');
  }
  const displayName = (out['display-name'] ?? '').trim();
  if (displayName.length < 1 || displayName.length > 128) throw new Error('--display-name is required, at most 128 characters');
  if (out.email !== undefined && !EMAIL.test(out.email)) throw new Error('--email is not valid');
  return { mode: 'create', username, displayName, reason, ...(out.email !== undefined && { email: out.email }) };
}

export interface ToolContext {
  now: number;
  /** Who ran the tool, for the audit log: "ops:<actor>". */
  actor: string;
  /** Lighter hashing for tests. */
  argon2?: Argon2Params;
}

export interface SetupIssued {
  userId: number;
  username: string;
  setupCode: string;
  expires: number;
}

async function inTransaction<T>(pool: Pool, fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

export async function createFirstAdmin(
  pool: Pool,
  a: { username: string; displayName: string; email?: string; password: string; reason: string },
  ctx: ToolContext,
): Promise<SetupIssued> {
  const problem = passwordProblem(a.password);
  if (problem !== undefined) throw new Error(problem);
  const hash = await hashPassword(a.password, ctx.argon2 ?? ARGON2_DEFAULTS);
  const setup = newSetupCode();
  const expires = ctx.now + SETUP_CODE_TTL_MS;
  return inTransaction(pool, async (conn) => {
    // Locking the role row makes two runs at once wait for each other.
    const [[role]] = await conn.query<RowDataPacket[]>('SELECT id FROM roles WHERE code = ? FOR UPDATE', [SUPER_ADMIN]);
    if (role === undefined) throw new Error('the super_admin role is missing; run the database migrations first');
    const [[existing]] = await conn.query<RowDataPacket[]>(
      `SELECT u.username FROM users u JOIN user_roles ur ON ur.user_id = u.id
        WHERE ur.role_id = ? AND u.status = 'active' ORDER BY u.id LIMIT 1`,
      [role.id],
    );
    if (existing !== undefined) {
      throw new Error(`an active Super Administrator (${existing.username as string}) already exists. Manage users in the web client, or use --recover`);
    }
    const [[dup]] = await conn.query<RowDataPacket[]>('SELECT id FROM users WHERE username = ?', [a.username]);
    if (dup !== undefined) throw new Error(`the username ${a.username} is already used`);
    const t = toSqlDateTime(ctx.now);
    const [ins] = await conn.query<ResultSetHeader>(
      `INSERT INTO users (username, display_name, email, password_hash, mfa_required, mfa_setup_hash, mfa_setup_expires, password_changed_at, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [a.username, a.displayName, a.email ?? null, hash, setup.hash, toSqlDateTime(expires), t, t],
    );
    await conn.query('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, NULL, ?)', [ins.insertId, role.id, t]);
    await writeAudit(
      conn,
      {
        userId: null,
        deviceIdentity: `ops:${ctx.actor}`.slice(0, 128),
        action: 'user.created',
        entity: 'user',
        entityId: String(ins.insertId),
        after: { username: a.username, displayName: a.displayName, email: a.email ?? null, status: 'active', mfaRequired: true, roles: [SUPER_ADMIN], mfaSetupIssued: true },
        reason: a.reason,
      },
      ctx.now,
    );
    return { userId: ins.insertId, username: a.username, setupCode: setup.code, expires };
  });
}

export async function recoverAdmin(pool: Pool, a: { username: string; password?: string; reason: string }, ctx: ToolContext): Promise<SetupIssued> {
  if (a.password !== undefined) {
    const problem = passwordProblem(a.password);
    if (problem !== undefined) throw new Error(problem);
  }
  const hash = a.password === undefined ? undefined : await hashPassword(a.password, ctx.argon2 ?? ARGON2_DEFAULTS);
  const setup = newSetupCode();
  const expires = ctx.now + SETUP_CODE_TTL_MS;
  return inTransaction(pool, async (conn) => {
    const [[u]] = await conn.query<RowDataPacket[]>(
      `SELECT u.id, u.status, u.mfa_secret_enc IS NOT NULL AS enrolled, u.locked_until,
              EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.code = ?) AS is_super
         FROM users u WHERE u.username = ? FOR UPDATE`,
      [SUPER_ADMIN, a.username],
    );
    if (u === undefined) throw new Error(`no user ${a.username}`);
    if (u.is_super !== 1) throw new Error(`${a.username} is not a Super Administrator; another administrator can reset this user in the web client`);
    if (u.status === 'disabled') throw new Error(`${a.username} is disabled`);
    const t = toSqlDateTime(ctx.now);
    await conn.query(
      `UPDATE users SET mfa_required = 1, mfa_secret_enc = NULL, mfa_last_step = NULL, mfa_setup_hash = ?, mfa_setup_expires = ?, status = 'active',
              failed_logins = 0, locked_until = NULL ${hash === undefined ? '' : ', password_hash = ?, password_changed_at = ?'}
        WHERE id = ?`,
      [setup.hash, toSqlDateTime(expires), ...(hash === undefined ? [] : [hash, t]), u.id],
    );
    await conn.query('DELETE FROM sessions WHERE user_id = ?', [u.id]);
    await writeAudit(
      conn,
      {
        userId: null,
        deviceIdentity: `ops:${ctx.actor}`.slice(0, 128),
        action: 'user.recovered',
        entity: 'user',
        entityId: String(u.id),
        before: { mfaEnrolled: u.enrolled === 1, status: u.status as string, locked: u.locked_until !== null },
        after: { mfaReset: true, mfaSetupIssued: true, unlocked: true, passwordChanged: hash !== undefined },
        reason: a.reason,
      },
      ctx.now,
    );
    return { userId: u.id as number, username: a.username, setupCode: setup.code, expires };
  });
}

/** Reads a line from the terminal without echo. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    let s = '';
    const finish = () => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      process.stderr.write('\n');
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          finish();
          resolve(s);
          return;
        }
        if (ch === '\u0003' || ch === '\u0004') {
          finish();
          reject(new Error('cancelled'));
          return;
        }
        s = ch === '\u007f' || ch === '\b' ? s.slice(0, -1) : s + ch;
      }
    };
    input.on('data', onData);
  });
}

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) {
    const first = await readHidden('New password (at least 12 characters): ');
    const second = await readHidden('Same password again: ');
    if (first !== second) throw new Error('the two passwords differ');
    return first;
  }
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const line = Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? '';
  if (line === '') throw new Error('no password on stdin');
  return line;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const env = new Env();
  const url = env.secret('IGPMS_DB_URL') ?? '';
  const ca = env.file('IGPMS_DB_CA_FILE', false);
  const actor = env.optional('IGPMS_OPS_ACTOR');
  env.done();
  const password = args.mode === 'create' || args.newPassword ? await readPassword() : undefined;
  const pool = createIgpmsPool(url, ca === undefined ? {} : { ssl: { ca: ca.toString('utf8'), rejectUnauthorized: true } });
  try {
    const ctx = { now: Date.now(), actor: actor ?? hostname() };
    const r =
      args.mode === 'create'
        ? await createFirstAdmin(pool, { username: args.username, displayName: args.displayName, password: password as string, reason: args.reason, ...(args.email !== undefined && { email: args.email }) }, ctx)
        : await recoverAdmin(pool, { username: args.username, reason: args.reason, ...(password !== undefined && { password }) }, ctx);
    process.stdout.write(
      [
        `${args.mode === 'create' ? 'Created' : 'Recovered'} Super Administrator ${r.username} (user ${r.userId}).`,
        `MFA setup code: ${r.setupCode}`,
        `It works once, until ${new Date(r.expires).toISOString()}. At the first login, give the password, then this code,`,
        'then scan the QR code with an authenticator app. The API needs IGPMS_MFA_KEY_FILE set for this step.',
        '',
      ].join('\n'),
    );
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
