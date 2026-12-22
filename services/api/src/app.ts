import { timingSafeEqual } from 'crypto';
import { randomUUID } from '@igpms/shared';
import { existsSync } from 'fs';
import { join } from 'path';
import express, { type NextFunction, type Request, type Response } from 'express';
// Express 4 does not pass a rejected promise from an async handler to the error
// handler; this patch makes it do so, as Express 5 does on its own.
import 'express-async-errors';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  Quality,
  aggregateSelectSql,
  fromSqlDateTime,
  qualityName,
  silentLogger,
  toSqlDateTime,
  verifyAuditChain,
  writeAudit,
  type AlarmCommandReply,
  type Logger,
  type QualityCode,
} from '@igpms/shared';
import type { AlarmCommandRequest, IncidentMessage } from './bus.js';
import { ApiError, badRequest, errorHandler } from './errors.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createSession, deleteSession, DEFAULT_POLICY, loadPermissions, loadSession, markMfaPassed, mfaGate, type Session, type SessionPolicy } from './sessions.js';
import { base32Encode, open, seal, totpStep } from './totp.js';
import { hashSetupCode, newTotpSecret, otpauthUri } from './mfa.js';
import { auth, intParam, str, type AuthContext, type RouteKit } from './routeKit.js';
import { configRouter } from './config.js';
import { reportsRouter } from './reports.js';
import { usersRouter } from './users.js';
import { notificationsRouter } from './notifications.js';
import { importsRouter } from './imports.js';
import { aiRouter } from './ai.js';
import { aiDeployRouter } from './aiDeploy.js';
import { incidentsRouter } from './incidents.js';
import { proceduresRouter } from './procedures.js';
import { plantRouter } from './plant.js';
import { sitesRouter } from './sites.js';
import { maintenanceRouter } from './maintenance.js';
import { personnelRouter } from './personnel.js';
import { systemRouter } from './system.js';
import { reportTypesRouter } from './reportTypes.js';
import type { ServiceState } from './liveEvents.js';

export type { AuthContext } from './routeKit.js';

export const SESSION_COOKIE = 'igpms_sid';
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MS = 15 * 60_000;

/** What the API needs from the message bus. Bus implements it. */
export interface AlarmCommandSender {
  readonly connected: boolean;
  sendAlarmCommand(cmd: AlarmCommandRequest, timeoutMs?: number): Promise<AlarmCommandReply>;
}

export interface ApiDeps {
  pool: Pool;
  bus: AlarmCommandSender;
  /** 32-byte AES key for users.mfa_secret_enc. Without it, MFA logins fail closed. */
  mfaKey?: Buffer;
  /** Name authenticator apps show for this system, such as "IGPMS S01". Default IGPMS. */
  mfaIssuer?: string;
  /** Set the Secure cookie flag. True unless testing over plain HTTP. */
  secureCookies?: boolean;
  sessionPolicy?: SessionPolicy;
  now?: () => number;
  logger?: Logger;
  /** Folder with the built web client (services/web/out). Served at / when set. */
  webRoot?: string;
  /** Folder with the floor plan images named in floors.plan_image_path. */
  planDir?: string;
  /** Tells the services that configuration changed. Bus implements it. Without it, they see changes at their next periodic reload. */
  config?: ConfigNotifier;
  /** Services seen on the heartbeat topic since start (ws.ts). */
  serviceHealth?: () => ServiceState[];
}

export interface ConfigNotifier {
  publishConfig(entity: string): void;
  publishIncident?(msg: IncidentMessage): void;
}

/**
 * Content security policy for the web client. Scripts only from this server;
 * MUI's emotion styles need inline style elements.
 */
export const WEB_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const clientIp = (req: { socket: { remoteAddress?: string | undefined } }) => (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Accepts epoch ms or an ISO 8601 string with a zone. */
export function parseTime(v: unknown, name: string): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  if (typeof v === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  throw badRequest(`${name} must be epoch ms or ISO 8601 with a time zone`);
}



/**
 * Which zones a user may see for a pair of permissions: all, or only zones
 * where they are the responsible person (the *_own permissions).
 */
export type Scope = { all: true } | { all: false; userId: number };

function scopeFor(a: AuthContext, all: string, own: string): Scope {
  if (a.permissions.has(all)) return { all: true };
  if (a.permissions.has(own)) return { all: false, userId: a.session.userId };
  throw new ApiError(403, 'FORBIDDEN', `requires ${all} or ${own}`);
}

/**
 * History tier (SRS FR-008, D-03 retention). Raw rows exist for 30 days and
 * are only read for spans of up to 6 hours; 1-minute rows for a year and spans
 * up to 7 days; 15-minute rows otherwise.
 */
export type Tier = 'raw' | '1m' | '15m';
export function selectTier(from: number, to: number, now: number): Tier {
  const span = to - from;
  if (span <= 6 * 3_600_000 && from >= now - 30 * 86_400_000) return 'raw';
  if (span <= 7 * 86_400_000 && from >= now - 365 * 86_400_000) return '1m';
  return '15m';
}

const ALARM_ERROR_STATUS: Record<string, number> = {
  ALARM_SERVICE_TIMEOUT: 503,
  BAD_SHELVE_EXPIRY: 400,
  REASON_REQUIRED: 400,
};

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function createApp(deps: ApiDeps): express.Express {
  const { pool, bus } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? silentLogger;
  const policy = deps.sessionPolicy ?? DEFAULT_POLICY;
  const secure = deps.secureCookies ?? true;
  const mfaIssuer = deps.mfaIssuer ?? 'IGPMS';

  // A fixed hash to verify against when the username is unknown, so the
  // response time does not reveal which usernames exist.
  let dummyHash: Promise<string> | undefined;
  const dummy = () => (dummyHash ??= hashPassword('not-a-real-password-0000'));

  // Per-address limit on failed logins, on top of the per-account lockout.
  const ipFailures = new Map<string, { count: number; resetAt: number }>();
  const IP_LIMIT = 30;
  const IP_WINDOW_MS = 10 * 60_000;

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  // Express 4 parses query strings with qs by default, so ?a[b]=1 becomes an
  // object. The simple parser keeps every value a string or string[], as in Express 5.
  app.set('query parser', 'simple');

  app.use((req, res, next) => {
    const given = req.get('x-request-id');
    res.locals.requestId = given !== undefined && /^[\w-]{1,64}$/.test(given) ? given : randomUUID();
    res.set('X-Request-Id', res.locals.requestId as string);
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const setCookie = (res: Response, token: string, maxAgeMs: number) =>
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure, path: '/', maxAge: maxAgeMs });

  // Loads the session. With fullOnly, a session still waiting for its MFA code is refused.
  const authenticate =
    (fullOnly = true) =>
    async (req: Request, res: Response, next: NextFunction) => {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      const session = token === undefined ? undefined : await loadSession(pool, token, now(), policy);
      if (session === undefined) throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
      const mfaPending = session.mfaRequired && !session.mfaPassed;
      if (fullOnly && mfaPending) throw new ApiError(401, 'MFA_REQUIRED', 'MFA code required');
      // CSRF (SDD 10.2): state-changing requests must echo the session's token in a header.
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !safeEqual(req.get('x-csrf-token') ?? '', session.csrfToken)) {
        throw new ApiError(403, 'CSRF', 'missing or wrong X-CSRF-Token');
      }
      // Administrator powers and change approval need a session that passed MFA (SDD 10.3).
      const gate = mfaPending ? { granted: new Set<string>(), withheld: new Set<string>() } : mfaGate(await loadPermissions(pool, session.userId), session.mfaPassed);
      res.locals.auth = { session, permissions: gate.granted, withheld: gate.withheld } satisfies AuthContext;
      next();
    };

  const requirePerm =
    (...perms: string[]) =>
    (_req: Request, res: Response, next: NextFunction) => {
      const a = auth(res);
      if (perms.some((p) => a.permissions.has(p))) return next();
      if (perms.some((p) => a.withheld.has(p))) {
        throw new ApiError(403, 'MFA_NEEDED', `${perms.filter((p) => a.withheld.has(p)).join(' and ')} works only after a login with MFA; ask an administrator to turn on MFA for your account`);
      }
      throw new ApiError(403, 'FORBIDDEN', `requires ${perms.join(' or ')}`);
    };

  const audit = (req: Request, res: Response, entry: Omit<Parameters<typeof writeAudit>[1], 'deviceIdentity' | 'requestId'>, db: Parameters<typeof writeAudit>[0] = pool) =>
    writeAudit(db, { ...entry, deviceIdentity: clientIp(req), requestId: res.locals.requestId as string }, now());

  const loginEvent = (userId: number | null, username: string, success: boolean, reason: string | null, ip: string) =>
    pool.query('INSERT INTO login_events (ts, user_id, username_attempted, success, reason, client_ip) VALUES (?, ?, ?, ?, ?, ?)', [
      toSqlDateTime(now()),
      userId,
      username.slice(0, 64),
      success,
      reason,
      ip,
    ]);

  const userView = (s: { userId: number; username: string; displayName: string }) => ({ id: s.userId, username: s.username, displayName: s.displayName });

  const r = express.Router();

  // ---------------------------------------------------------------- health

  r.get('/system/health', async (_req, res) => {
    let db = false;
    try {
      await pool.query({ sql: 'SELECT 1', timeout: 2000 });
      db = true;
    } catch {
      db = false;
    }
    const ok = db && bus.connected;
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', db, bus: bus.connected, time: new Date(now()).toISOString() });
  });

  // Each service's heartbeat state, as the WebSocket system.health_changed events report it.
  r.get('/system/services', authenticate(), requirePerm('system.admin', 'monitor.view'), (_req, res) => {
    res.json({ time: new Date(now()).toISOString(), services: deps.serviceHealth?.() ?? [] });
  });

  // ---------------------------------------------------------------- auth

  r.post('/auth/login', async (req, res) => {
    const username = str(req.body, 'username', { max: 64 }) as string;
    const password = str(req.body, 'password', { max: 1024 }) as string;
    const ip = clientIp(req);
    const t = now();

    const ipf = ipFailures.get(ip);
    if (ipf !== undefined && ipf.resetAt > t && ipf.count >= IP_LIMIT) throw new ApiError(429, 'TOO_MANY_ATTEMPTS', 'too many failed logins from this address');
    const failIp = () => {
      const cur = ipFailures.get(ip);
      if (cur === undefined || cur.resetAt <= t) ipFailures.set(ip, { count: 1, resetAt: t + IP_WINDOW_MS });
      else cur.count++;
    };

    const [[user]] = await pool.query<RowDataPacket[]>(
      'SELECT id, username, display_name, password_hash, mfa_required, mfa_secret_enc IS NOT NULL AS mfa_enrolled, status, failed_logins, locked_until FROM users WHERE username = ?',
      [username],
    );
    if (user === undefined) {
      await verifyPassword(password, await dummy());
      failIp();
      await loginEvent(null, username, false, 'unknown_user', ip);
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'wrong username or password');
    }
    const userId = user.id as number;
    const lockedUntil = user.locked_until === null ? 0 : fromSqlDateTime(user.locked_until as string);
    if (user.status === 'locked' || lockedUntil > t) {
      await loginEvent(userId, username, false, 'locked', ip);
      throw new ApiError(423, 'ACCOUNT_LOCKED', 'account is locked');
    }
    const passwordOk = await verifyPassword(password, user.password_hash as string);
    if (!passwordOk || user.status !== 'active') {
      failIp();
      if (passwordOk) {
        await loginEvent(userId, username, false, 'disabled', ip);
      } else {
        const failures = (user.failed_logins as number) + 1;
        const lock = failures >= MAX_FAILED_LOGINS;
        await pool.query('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', [lock ? 0 : failures, lock ? toSqlDateTime(t + LOCKOUT_MS) : null, userId]);
        await loginEvent(userId, username, false, 'bad_password', ip);
        if (lock) await audit(req, res, { userId: null, action: 'user.locked', entity: 'user', entityId: String(userId), reason: `${MAX_FAILED_LOGINS} failed logins` });
      }
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'wrong username or password');
    }

    await pool.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', [userId]);
    const mfaRequired = user.mfa_required === 1;
    const s = await createSession(pool, userId, ip, req.get('user-agent'), t, policy);
    await loginEvent(userId, username, true, mfaRequired ? 'mfa_pending' : null, ip);
    setCookie(res, s.token, policy.idleMs);
    const gate = mfaRequired ? { granted: new Set<string>(), withheld: new Set<string>() } : mfaGate(await loadPermissions(pool, userId), false);
    res.json({
      user: { id: userId, username: user.username as string, displayName: user.display_name as string },
      csrfToken: s.csrfToken,
      mfaRequired,
      // No authenticator linked yet: the client asks for the setup code instead of an authenticator code.
      mfaSetupRequired: mfaRequired && user.mfa_enrolled !== 1,
      permissions: [...gate.granted].sort(),
      permissionsNeedingMfa: [...gate.withheld].sort(),
    });
  });

  // A wrong second factor (authenticator code or setup code) counts like a wrong
  // password: five in a row lock the account and end the session.
  const secondFactorFailed = async (req: Request, res: Response, session: Session, failedLogins: number, reason: string, lockReason: string) => {
    const failures = failedLogins + 1;
    const lock = failures >= MAX_FAILED_LOGINS;
    await pool.query('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', [lock ? 0 : failures, lock ? toSqlDateTime(now() + LOCKOUT_MS) : null, session.userId]);
    await loginEvent(session.userId, session.username, false, reason, clientIp(req));
    if (lock) {
      await deleteSession(pool, session.idHash);
      await audit(req, res, { userId: null, action: 'user.locked', entity: 'user', entityId: String(session.userId), reason: `${MAX_FAILED_LOGINS} ${lockReason}` });
    }
  };

  const fullLogin = async (session: Session) => ({
    user: userView(session),
    csrfToken: session.csrfToken,
    mfaRequired: false,
    mfaSetupRequired: false,
    permissions: [...(await loadPermissions(pool, session.userId))].sort(),
    permissionsNeedingMfa: [] as string[],
  });

  r.post('/auth/mfa', authenticate(false), async (req, res) => {
    const { session } = auth(res);
    const code = str(req.body, 'code', { max: 6, min: 6 }) as string;
    if (!session.mfaRequired || session.mfaPassed) throw new ApiError(409, 'MFA_NOT_PENDING', 'no MFA step is pending');
    const [[u]] = await pool.query<RowDataPacket[]>('SELECT mfa_secret_enc, failed_logins FROM users WHERE id = ?', [session.userId]);
    if (u?.mfa_secret_enc === null || u === undefined) throw new ApiError(409, 'MFA_NOT_ENROLLED', 'no MFA secret is enrolled for this user');
    if (deps.mfaKey === undefined) throw new ApiError(503, 'MFA_UNAVAILABLE', 'MFA key is not configured');
    let step: number | null = null;
    try {
      step = totpStep(open(deps.mfaKey, u.mfa_secret_enc as Buffer), code, now());
    } catch {
      step = null;
    }
    if (step === null) {
      await secondFactorFailed(req, res, session, u.failed_logins as number, 'bad_mfa', 'failed MFA codes');
      throw new ApiError(401, 'INVALID_MFA', 'wrong code');
    }
    // A code is good once: only a later time step than the last accepted one
    // passes (RFC 6238 section 5.2). Checked and recorded in one statement, so
    // two requests with the same code cannot both pass. A reused code was right,
    // so it reveals nothing and does not count towards the lockout.
    const [used] = await pool.query<ResultSetHeader>(
      'UPDATE users SET mfa_last_step = ?, failed_logins = 0 WHERE id = ? AND (mfa_last_step IS NULL OR mfa_last_step < ?)',
      [step, session.userId, step],
    );
    if (used.affectedRows !== 1) {
      await loginEvent(session.userId, session.username, false, 'reused_mfa', clientIp(req));
      throw new ApiError(401, 'MFA_CODE_USED', 'this code has already been used; wait for the authenticator to show a new one');
    }
    await markMfaPassed(pool, session.idHash);
    await loginEvent(session.userId, session.username, true, 'mfa', clientIp(req));
    res.json(await fullLogin(session));
  });

  // MFA enrolment (SDD 10.3). A user who must use MFA but has no authenticator
  // linked gives the one-time setup code from an administrator, adds the secret
  // to an authenticator app and proves it with a code. Until then the secret
  // waits in the session, sealed together with the hash of the setup code it
  // was issued against, so a code the administrator has since replaced or
  // withdrawn cannot finish the enrolment.
  const enrolKey = (session: Session): Buffer => {
    if (!session.mfaRequired || session.mfaPassed) throw new ApiError(409, 'MFA_NOT_PENDING', 'no MFA step is pending');
    if (session.mfaEnrolled) throw new ApiError(409, 'MFA_ALREADY_ENROLLED', 'an authenticator is already linked; an administrator must reset MFA before another can be linked');
    if (deps.mfaKey === undefined) throw new ApiError(503, 'MFA_UNAVAILABLE', 'MFA key is not configured');
    return deps.mfaKey;
  };

  r.post('/auth/mfa/enrol/start', authenticate(false), async (req, res) => {
    const { session } = auth(res);
    const setupCode = str(req.body, 'setupCode', { max: 32 }) as string;
    const key = enrolKey(session);
    const [[u]] = await pool.query<RowDataPacket[]>('SELECT mfa_setup_hash, mfa_setup_expires, failed_logins FROM users WHERE id = ?', [session.userId]);
    if (u === undefined) throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
    const stored = u.mfa_setup_hash as Buffer | null;
    if (stored === null || u.mfa_setup_expires === null || fromSqlDateTime(u.mfa_setup_expires as string) <= now()) {
      throw new ApiError(409, 'MFA_SETUP_CODE_MISSING', 'there is no valid setup code for this account; ask an administrator for a new one');
    }
    const given = hashSetupCode(setupCode);
    if (!timingSafeEqual(stored, given)) {
      await secondFactorFailed(req, res, session, u.failed_logins as number, 'bad_mfa_setup_code', 'failed MFA setup codes');
      throw new ApiError(401, 'INVALID_SETUP_CODE', 'wrong setup code');
    }
    const secret = newTotpSecret();
    await pool.query('UPDATE sessions SET mfa_enrol_enc = ? WHERE id_hash = ?', [seal(key, Buffer.concat([given, secret])), session.idHash]);
    res.json({ secret: base32Encode(secret), uri: otpauthUri(mfaIssuer, session.username, secret), issuer: mfaIssuer, account: session.username });
  });

  r.post('/auth/mfa/enrol/confirm', authenticate(false), async (req, res) => {
    const { session } = auth(res);
    const code = str(req.body, 'code', { max: 6, min: 6 }) as string;
    const key = enrolKey(session);
    const [[row]] = await pool.query<RowDataPacket[]>(
      'SELECT s.mfa_enrol_enc, u.failed_logins FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?',
      [session.idHash],
    );
    if (row === undefined || row.mfa_enrol_enc === null) throw new ApiError(409, 'MFA_ENROL_NOT_STARTED', 'enter the setup code first');
    let pending: Buffer | undefined;
    try {
      pending = open(key, row.mfa_enrol_enc as Buffer);
    } catch {
      pending = undefined;
    }
    const setupHash = pending?.subarray(0, 32);
    const secret = pending?.subarray(32);
    const step = secret === undefined || secret.length !== 20 ? null : totpStep(secret, code, now());
    if (setupHash === undefined || secret === undefined || step === null) {
      await secondFactorFailed(req, res, session, row.failed_logins as number, 'bad_mfa', 'failed MFA codes');
      throw new ApiError(401, 'INVALID_MFA', 'wrong code');
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [upd] = await conn.query<ResultSetHeader>(
        // The confirming code's step is recorded, so it cannot log in again.
        `UPDATE users SET mfa_secret_enc = ?, mfa_last_step = ?, mfa_setup_hash = NULL, mfa_setup_expires = NULL, failed_logins = 0
          WHERE id = ? AND mfa_secret_enc IS NULL AND mfa_setup_hash = ? AND mfa_setup_expires > ?`,
        [seal(key, secret), step, session.userId, setupHash, toSqlDateTime(now())],
      );
      if (upd.affectedRows !== 1) {
        throw new ApiError(409, 'MFA_SETUP_CODE_MISSING', 'the setup code has expired or been replaced, or another login has linked an authenticator; log in again');
      }
      await conn.query('UPDATE sessions SET mfa_enrol_enc = NULL, mfa_passed = 1 WHERE id_hash = ?', [session.idHash]);
      await audit(req, res, { userId: session.userId, action: 'user.mfa_enrolled', entity: 'user', entityId: String(session.userId), reason: 'Linked an authenticator with a setup code' }, conn);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    await loginEvent(session.userId, session.username, true, 'mfa_enrolled', clientIp(req));
    res.json(await fullLogin(session));
  });

  r.post('/auth/logout', authenticate(false), async (_req, res) => {
    await deleteSession(pool, auth(res).session.idHash);
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure, path: '/' });
    res.status(204).end();
  });

  r.get('/auth/me', authenticate(false), (_req, res) => {
    const { session, permissions, withheld } = auth(res);
    res.json({
      user: userView(session),
      csrfToken: session.csrfToken,
      mfaRequired: session.mfaRequired && !session.mfaPassed,
      mfaSetupRequired: session.mfaRequired && !session.mfaPassed && !session.mfaEnrolled,
      permissions: [...permissions].sort(),
      /** Held but unusable in this session: the account has no MFA. */
      permissionsNeedingMfa: [...withheld].sort(),
      expiresAt: new Date(session.expiresAt).toISOString(),
    });
  });

  // ---------------------------------------------------------------- alarms

  const ALARM_SELECT = `
    SELECT a.id, a.rule_id, a.channel_id, a.zone_id, a.priority, a.state, a.raised_at, a.raised_value, a.acked_at, a.acked_by,
           a.cleared_at, a.closed_at, a.state_changed_at, a.shelved_until,
           r.rule_type, r.setpoint, r.message, r.operator_action, r.advisory, r.latching,
           c.tag AS channel_tag, c.unit, z.code AS zone_code, z.name AS zone_name
      FROM alarms a
      JOIN alarm_rules r ON r.id = a.rule_id
      LEFT JOIN channels c ON c.id = a.channel_id
      LEFT JOIN zones z ON z.id = a.zone_id`;

  const iso = (v: unknown) => (v === null ? null : new Date(fromSqlDateTime(v as string)).toISOString());
  const alarmView = (a: RowDataPacket) => ({
    id: Number(a.id),
    ruleId: a.rule_id as number,
    channelId: a.channel_id as number | null,
    channelTag: a.channel_tag as string | null,
    zoneId: a.zone_id as number | null,
    zoneCode: a.zone_code as string | null,
    zoneName: a.zone_name as string | null,
    priority: a.priority as string,
    state: a.state as string,
    ruleType: a.rule_type as string,
    setpoint: a.setpoint as number | null,
    unit: a.unit as string | null,
    advisory: a.advisory === 1,
    latching: a.latching === 1,
    message: a.message as string,
    operatorAction: a.operator_action as string,
    raisedAt: iso(a.raised_at),
    raisedValue: a.raised_value as number | null,
    ackedAt: iso(a.acked_at),
    ackedBy: a.acked_by as number | null,
    clearedAt: iso(a.cleared_at),
    closedAt: iso(a.closed_at),
    stateChangedAt: iso(a.state_changed_at),
    shelvedUntil: iso(a.shelved_until),
  });

  const zoneFilter = (scope: Scope, col: string): [string, unknown[]] =>
    scope.all ? ['', []] : [` AND ${col} IN (SELECT id FROM zones WHERE responsible_user_id = ?)`, [scope.userId]];

  r.get('/alarms', authenticate(), async (req, res) => {
    const scope = scopeFor(auth(res), 'alarm.view', 'alarm.view_own');
    const state = (req.query.state as string | undefined) ?? 'open';
    if (!['open', 'closed', 'all'].includes(state)) throw badRequest('state must be open, closed or all');
    const limit = intParam(req.query.limit, 'limit', { max: 1000, def: 200 });
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (state === 'open') where.push('a.closed_at IS NULL');
    if (state === 'closed') where.push('a.closed_at IS NOT NULL');
    if (req.query.zoneId !== undefined) {
      where.push('a.zone_id = ?');
      params.push(intParam(req.query.zoneId, 'zoneId'));
    }
    if (req.query.channelId !== undefined) {
      where.push('a.channel_id = ?');
      params.push(intParam(req.query.channelId, 'channelId'));
    }
    if (req.query.priority !== undefined) {
      const list = String(req.query.priority).split(',');
      if (list.some((p) => !['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(p))) throw badRequest('priority must be CRITICAL, HIGH, MEDIUM or LOW, comma-separated');
      where.push(`a.priority IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    }
    // Time filters apply to the time the alarm was raised.
    const from = req.query.from === undefined ? undefined : parseTime(req.query.from, 'from');
    const to = req.query.to === undefined ? undefined : parseTime(req.query.to, 'to');
    if (from !== undefined && to !== undefined && from >= to) throw badRequest('from must be before to');
    if (from !== undefined) {
      where.push('a.raised_at >= ?');
      params.push(toSqlDateTime(from));
    }
    if (to !== undefined) {
      where.push('a.raised_at < ?');
      params.push(toSqlDateTime(to));
    }
    const order = (req.query.order as string | undefined) ?? 'operator';
    if (!['operator', 'recent'].includes(order)) throw badRequest('order must be operator or recent');
    const [zf, zp] = zoneFilter(scope, 'a.zone_id');
    // Operator order: unacknowledged first, then by priority, then newest (SRS FR-011 alarm list).
    // Recent order, for history: newest first.
    const orderBy =
      order === 'recent'
        ? 'a.raised_at DESC, a.id DESC'
        : "(a.state IN ('UNACK_ACTIVE','UNACK_RTN')) DESC, FIELD(a.priority,'CRITICAL','HIGH','MEDIUM','LOW'), a.raised_at DESC";
    const [rows] = await pool.query<RowDataPacket[]>(`${ALARM_SELECT} WHERE ${where.join(' AND ')}${zf} ORDER BY ${orderBy} LIMIT ?`, [
      ...params,
      ...zp,
      limit + 1,
    ]);
    res.json({ alarms: rows.slice(0, limit).map(alarmView), truncated: rows.length > limit });
  });

  const loadAlarm = async (id: number, scope: Scope): Promise<RowDataPacket> => {
    const [zf, zp] = zoneFilter(scope, 'a.zone_id');
    const [[row]] = await pool.query<RowDataPacket[]>(`${ALARM_SELECT} WHERE a.id = ?${zf}`, [id, ...zp]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', `alarm ${id} not found`);
    return row;
  };

  r.get('/alarms/:id', authenticate(), async (req, res) => {
    const row = await loadAlarm(intParam(req.params.id, 'id'), scopeFor(auth(res), 'alarm.view', 'alarm.view_own'));
    const [events] = await pool.query<RowDataPacket[]>(
      `SELECT e.id, e.ts, e.from_state, e.to_state, e.user_id, u.display_name, e.value, e.comment
         FROM alarm_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.alarm_id = ? ORDER BY e.ts, e.id`,
      [row.id],
    );
    res.json({
      alarm: alarmView(row),
      events: events.map((e) => ({
        id: Number(e.id),
        ts: iso(e.ts),
        from: e.from_state as string | null,
        to: e.to_state as string,
        userId: e.user_id as number | null,
        userName: e.display_name as string | null,
        value: e.value as number | null,
        comment: e.comment as string | null,
      })),
    });
  });

  /**
   * Operator actions. The alarm service owns alarm state, so the API sends it
   * the command and waits for the result. The API then records what it owns
   * (shelve records) and the audit record in one transaction.
   */
  const alarmAction = (op: 'ack' | 'reset' | 'shelve' | 'unshelve', perm: string) => [
    authenticate(),
    requirePerm(perm),
    async (req: Request, res: Response) => {
      const { session } = auth(res);
      const row = await loadAlarm(intParam(req.params.id, 'id'), { all: true });
      const alarmId = Number(row.id);
      if (row.closed_at !== null) throw new ApiError(409, 'ALARM_CLOSED', `alarm ${alarmId} is closed`);

      let cmd: AlarmCommandRequest;
      let reason: string | undefined;
      let until: number | undefined;
      if (op === 'ack') {
        reason = str(req.body, 'comment', { max: 2000, optional: true });
        cmd = reason === undefined ? { op, ruleId: row.rule_id as number, userId: session.userId } : { op, ruleId: row.rule_id as number, userId: session.userId, comment: reason };
      } else if (op === 'shelve') {
        reason = str(req.body, 'reason', { min: 5, max: 2000 }) as string;
        until = parseTime((req.body as Record<string, unknown>).until, 'until');
        // alarm_shelves requires 1 minute to 12 hours (ck_as_expiry).
        if (until - now() < 60_000) throw new ApiError(400, 'BAD_SHELVE_EXPIRY', 'shelve for at least 1 minute');
        cmd = { op, ruleId: row.rule_id as number, userId: session.userId, until, reason };
      } else {
        cmd = { op, ruleId: row.rule_id as number, userId: session.userId };
      }

      const reply = await bus.sendAlarmCommand(cmd);
      if (!reply.ok) {
        const code = reply.error?.code ?? 'ALARM_ACTION_FAILED';
        throw new ApiError(ALARM_ERROR_STATUS[code] ?? 409, code, reply.error?.message ?? 'alarm action failed');
      }

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        if (op === 'shelve') {
          await conn.query('INSERT INTO alarm_shelves (alarm_id, shelved_by, shelved_at, expires_at, reason) VALUES (?, ?, ?, ?, ?)', [
            alarmId,
            session.userId,
            toSqlDateTime(now()),
            toSqlDateTime(until as number),
            reason,
          ]);
        } else if (op === 'unshelve') {
          await conn.query('UPDATE alarm_shelves SET unshelved_at = ?, unshelved_by = ? WHERE alarm_id = ? AND unshelved_at IS NULL', [
            toSqlDateTime(now()),
            session.userId,
            alarmId,
          ]);
        }
        await audit(
          req,
          res,
          {
            userId: session.userId,
            action: `alarm.${op}`,
            entity: 'alarm',
            entityId: String(alarmId),
            before: { state: row.state as string },
            after: until === undefined ? { state: reply.state } : { state: reply.state, until: new Date(until).toISOString() },
            reason: reason ?? null,
            relatedAlarmId: alarmId,
          },
          conn,
        );
        await conn.commit();
      } catch (err) {
        await conn.rollback().catch(() => {});
        // The state change already happened in the alarm service, and its
        // alarm_events row names the user, but the audit record is missing.
        log.error('alarm action applied but audit write failed', { alarmId, op, userId: session.userId, err: String(err) });
        throw err;
      } finally {
        conn.release();
      }
      res.json({ alarmId, state: reply.state });
    },
  ];

  r.post('/alarms/:id/ack', ...alarmAction('ack', 'alarm.ack'));
  r.post('/alarms/:id/reset', ...alarmAction('reset', 'alarm.reset'));
  r.post('/alarms/:id/shelve', ...alarmAction('shelve', 'alarm.shelve'));
  r.post('/alarms/:id/unshelve', ...alarmAction('unshelve', 'alarm.shelve'));

  // Comments do not change state, so the API writes them directly. Closed alarms can take comments too.
  r.post('/alarms/:id/comment', authenticate(), requirePerm('alarm.ack'), async (req, res) => {
    const { session } = auth(res);
    const comment = str(req.body, 'comment', { max: 2000 }) as string;
    const row = await loadAlarm(intParam(req.params.id, 'id'), { all: true });
    const alarmId = Number(row.id);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('INSERT INTO alarm_events (alarm_id, ts, from_state, to_state, user_id, comment) VALUES (?, ?, ?, ?, ?, ?)', [
        alarmId,
        toSqlDateTime(now()),
        row.state,
        row.state,
        session.userId,
        comment,
      ]);
      await audit(req, res, { userId: session.userId, action: 'alarm.comment', entity: 'alarm', entityId: String(alarmId), reason: comment, relatedAlarmId: alarmId }, conn);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    res.status(201).json({ alarmId });
  });

  // ---------------------------------------------------------------- zones

  r.get('/zones', authenticate(), async (req, res, next) => {
    // The administration view of this resource is in sites.ts.
    if (req.query.view === 'admin') return next();
    const scope = scopeFor(auth(res), 'monitor.view', 'monitor.view_own');
    const [zf, zp] = zoneFilter(scope, 'z.id');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT z.id, z.code, z.name, z.hazard_class, f.code AS facility_code, f.name AS facility_name
         FROM zones z JOIN facilities f ON f.id = z.facility_id WHERE 1 = 1${zf} ORDER BY f.code, z.code`,
      zp,
    );
    res.json({
      zones: rows.map((z) => ({
        id: z.id as number,
        code: z.code as string,
        name: z.name as string,
        hazardClass: z.hazard_class as string | null,
        facilityCode: z.facility_code as string,
        facilityName: z.facility_name as string,
      })),
    });
  });

  // ---------------------------------------------------------------- floors (SDD 12.3)

  const FLOOR_SELECT = `
    SELECT fl.id, fl.code, fl.name, fl.level_index, fl.plan_image_path, fl.plan_width_px, fl.plan_height_px,
           b.code AS building_code, b.name AS building_name, f.code AS facility_code, f.name AS facility_name
      FROM floors fl JOIN buildings b ON b.id = fl.building_id JOIN facilities f ON f.id = b.facility_id`;
  const floorView = (f: RowDataPacket) => ({
    id: f.id as number,
    code: f.code as string,
    name: f.name as string,
    levelIndex: f.level_index as number,
    buildingCode: f.building_code as string,
    buildingName: f.building_name as string,
    facilityCode: f.facility_code as string,
    facilityName: f.facility_name as string,
    plan: f.plan_image_path === null ? null : { width: f.plan_width_px as number, height: f.plan_height_px as number },
  });
  // A floor is visible when the user may see at least one zone on it.
  const visibleFloor = (scope: Scope): [string, unknown[]] =>
    scope.all ? ['', []] : [' AND fl.id IN (SELECT floor_id FROM zones WHERE responsible_user_id = ? AND floor_id IS NOT NULL)', [scope.userId]];

  const loadFloor = async (id: number, scope: Scope): Promise<RowDataPacket> => {
    const [vf, vp] = visibleFloor(scope);
    const [[row]] = await pool.query<RowDataPacket[]>(`${FLOOR_SELECT} WHERE fl.id = ?${vf}`, [id, ...vp]);
    if (row === undefined) throw new ApiError(404, 'NOT_FOUND', `floor ${id} not found`);
    return row;
  };

  r.get('/floors', authenticate(), async (req, res, next) => {
    // The administration view of this resource is in sites.ts.
    if (req.query.view === 'admin') return next();
    const [vf, vp] = visibleFloor(scopeFor(auth(res), 'monitor.view', 'monitor.view_own'));
    const [rows] = await pool.query<RowDataPacket[]>(`${FLOOR_SELECT} WHERE 1 = 1${vf} ORDER BY f.code, b.code, fl.level_index, fl.code`, vp);
    res.json({ floors: rows.map(floorView) });
  });

  r.get('/floors/:id', authenticate(), async (req, res, next) => {
    // The administration view of this resource is in sites.ts.
    if (req.query.view === 'admin') return next();
    const scope = scopeFor(auth(res), 'monitor.view', 'monitor.view_own');
    const floor = await loadFloor(intParam(req.params.id, 'id'), scope);
    const [zf, zp] = zoneFilter(scope, 'z.id');
    const [zones] = await pool.query<RowDataPacket[]>(`SELECT z.id, z.code, z.name, z.geometry FROM zones z WHERE z.floor_id = ?${zf} ORDER BY z.code`, [floor.id, ...zp]);
    const [devices] = await pool.query<RowDataPacket[]>(
      `SELECT d.id, d.tag, d.device_type, d.zone_id, d.map_x, d.map_y, d.status, c.id AS channel_id, c.param, c.tag AS channel_tag
         FROM devices d JOIN zones z ON z.id = d.zone_id LEFT JOIN channels c ON c.device_id = d.id AND c.enabled = 1
        WHERE z.floor_id = ? AND d.status <> 'retired'${zf} ORDER BY d.tag, c.param`,
      [floor.id, ...zp],
    );
    const byDevice = new Map<number, { id: number; tag: string; type: string; zoneId: number; x: number | null; y: number | null; status: string; channels: { id: number; param: string; tag: string }[] }>();
    for (const d of devices) {
      let dev = byDevice.get(d.id as number);
      if (dev === undefined) {
        dev = { id: d.id as number, tag: d.tag as string, type: d.device_type as string, zoneId: d.zone_id as number, x: d.map_x as number | null, y: d.map_y as number | null, status: d.status as string, channels: [] };
        byDevice.set(dev.id, dev);
      }
      if (d.channel_id !== null) dev.channels.push({ id: d.channel_id as number, param: d.param as string, tag: d.channel_tag as string });
    }
    res.json({
      floor: floorView(floor),
      zones: zones.map((z) => ({
        id: z.id as number,
        code: z.code as string,
        name: z.name as string,
        // mysql2 returns JSON columns parsed. Migration 005 checks the shape.
        points: (z.geometry as { points: [number, number][] } | null)?.points ?? null,
      })),
      devices: [...byDevice.values()],
    });
  });

  const PLAN_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.(png|jpg|jpeg|webp)$/;

  r.get('/floors/:id/plan', authenticate(), async (req, res) => {
    const floor = await loadFloor(intParam(req.params.id, 'id'), scopeFor(auth(res), 'monitor.view', 'monitor.view_own'));
    const file = floor.plan_image_path as string | null;
    // Migration 005 restricts the name too; check again so a bad row can never reach outside the folder.
    if (deps.planDir === undefined || file === null || !PLAN_FILE.test(file) || file.includes('..') || !existsSync(join(deps.planDir, file))) {
      throw new ApiError(404, 'NOT_FOUND', 'no plan image for this floor');
    }
    res.set('Cache-Control', 'private, max-age=300');
    res.sendFile(file, { root: deps.planDir, dotfiles: 'deny' });
  });

  // ---------------------------------------------------------------- channels

  r.get('/channels/:id', authenticate(), async (req, res, next) => {
    // The administration view of this resource is in sites.ts.
    if (req.query.view === 'admin') return next();
    const scope = scopeFor(auth(res), 'monitor.view', 'monitor.view_own');
    const id = intParam(req.params.id, 'id');
    const [zf, zp] = zoneFilter(scope, 'd.zone_id');
    const [[c]] = await pool.query<RowDataPacket[]>(
      `SELECT c.id, c.tag, c.param, c.measurement_type, c.gas_code, c.unit, c.range_min, c.range_max, c.lel_basis, c.scan_ms,
              c.stale_timeout_ms, c.source, c.calibration_due, c.enabled,
              d.id AS device_id, d.tag AS device_tag, d.device_type, d.manufacturer, d.model, d.technology, d.safety_function, d.status,
              z.id AS zone_id, z.code AS zone_code, z.name AS zone_name
         FROM channels c JOIN devices d ON d.id = c.device_id JOIN zones z ON z.id = d.zone_id
        WHERE c.id = ?${zf}`,
      [id, ...zp],
    );
    if (c === undefined) throw new ApiError(404, 'NOT_FOUND', `channel ${id} not found`);
    const [rules] = await pool.query<RowDataPacket[]>(
      `SELECT id, rule_type, source, advisory, setpoint, deadband, rate_per_min, rate_window_s, on_delay_ms, off_delay_ms,
              priority, latching, message, operator_action, enabled, version
         FROM alarm_rules WHERE channel_id = ? ORDER BY enabled DESC, FIELD(priority,'CRITICAL','HIGH','MEDIUM','LOW'), rule_type`,
      [id],
    );
    res.json({
      channel: {
        id: c.id as number,
        tag: c.tag as string,
        param: c.param as string,
        measurementType: c.measurement_type as string,
        gas: c.gas_code as string | null,
        unit: c.unit as string,
        rangeMin: c.range_min as number,
        rangeMax: c.range_max as number,
        lelBasis: c.lel_basis as string | null,
        scanMs: c.scan_ms as number,
        staleTimeoutMs: c.stale_timeout_ms as number,
        source: c.source as string,
        // DATE column: mysql2 is set to return dates as strings.
        calibrationDue: c.calibration_due === null ? null : String(c.calibration_due).slice(0, 10),
        enabled: c.enabled === 1,
        device: {
          id: c.device_id as number,
          tag: c.device_tag as string,
          type: c.device_type as string,
          manufacturer: c.manufacturer as string | null,
          model: c.model as string | null,
          technology: c.technology as string | null,
          safetyFunction: c.safety_function === 1,
          status: c.status as string,
        },
        zone: { id: c.zone_id as number, code: c.zone_code as string, name: c.zone_name as string },
      },
      rules: rules.map((r) => ({
        id: r.id as number,
        ruleType: r.rule_type as string,
        source: r.source as string,
        advisory: r.advisory === 1,
        setpoint: r.setpoint as number | null,
        deadband: r.deadband as number | null,
        ratePerMin: r.rate_per_min as number | null,
        rateWindowS: r.rate_window_s as number | null,
        onDelayMs: r.on_delay_ms as number,
        offDelayMs: r.off_delay_ms as number,
        priority: r.priority as string,
        latching: r.latching === 1,
        message: r.message as string,
        operatorAction: r.operator_action as string,
        enabled: r.enabled === 1,
        version: r.version as number,
      })),
    });
  });

  // ---------------------------------------------------------------- telemetry

  r.get('/telemetry/latest', authenticate(), async (req, res) => {
    const scope = scopeFor(auth(res), 'monitor.view', 'monitor.view_own');
    const where: string[] = ['c.enabled = 1'];
    const params: unknown[] = [];
    if (req.query.zoneId !== undefined) {
      where.push('d.zone_id = ?');
      params.push(intParam(req.query.zoneId, 'zoneId'));
    }
    const [zf, zp] = zoneFilter(scope, 'd.zone_id');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT c.id, c.tag, c.gas_code, c.unit, c.range_min, c.range_max, c.stale_timeout_ms, d.zone_id,
              v.ts, v.value, v.quality, v.flags, v.last_good_value, v.last_good_ts
         FROM channels c JOIN devices d ON d.id = c.device_id
         LEFT JOIN channel_last_value v ON v.channel_id = c.id
        WHERE ${where.join(' AND ')}${zf} ORDER BY c.tag`,
      [...params, ...zp],
    );
    const t = now();
    res.json({
      time: new Date(t).toISOString(),
      channels: rows.map((c) => {
        let quality: QualityCode = c.quality === null ? Quality.COMM_LOST : (c.quality as QualityCode);
        const ts = c.ts === null ? null : fromSqlDateTime(c.ts as string);
        // If ingest has stopped, nothing marks the value STALE, so check its
        // age here. An old value must never be shown as GOOD (SRS FR-004).
        if (ts !== null && t - ts > (c.stale_timeout_ms as number) && quality <= Quality.UNCERTAIN) quality = Quality.STALE;
        return {
          channelId: c.id as number,
          tag: c.tag as string,
          zoneId: c.zone_id as number,
          gas: c.gas_code as string | null,
          unit: c.unit as string,
          rangeMin: c.range_min as number,
          rangeMax: c.range_max as number,
          ts: ts === null ? null : new Date(ts).toISOString(),
          value: c.value as number | null,
          quality: qualityName(quality),
          flags: (c.flags as number | null) ?? 0,
          lastGoodValue: c.last_good_value as number | null,
          lastGoodTs: iso(c.last_good_ts),
        };
      }),
    });
  });

  r.get('/telemetry/history', authenticate(), async (req, res) => {
    const scope = scopeFor(auth(res), 'monitor.view', 'monitor.view_own');
    const channelId = intParam(req.query.channelId, 'channelId');
    const to = req.query.to === undefined ? now() : parseTime(req.query.to, 'to');
    const from = parseTime(req.query.from, 'from');
    if (from >= to) throw badRequest('from must be before to');
    const [zf, zp] = zoneFilter(scope, 'd.zone_id');
    const [[ch]] = await pool.query<RowDataPacket[]>(`SELECT c.id FROM channels c JOIN devices d ON d.id = c.device_id WHERE c.id = ?${zf}`, [channelId, ...zp]);
    if (ch === undefined) throw new ApiError(404, 'NOT_FOUND', `channel ${channelId} not found`);

    const requested = req.query.tier as string | undefined;
    if (requested !== undefined && !['raw', '1m', '15m'].includes(requested)) throw badRequest('tier must be raw, 1m or 15m');
    const tier = (requested as Tier | undefined) ?? selectTier(from, to, now());
    const MAX_POINTS = 50_000;
    const TAIL_MAX_MS = 6 * 3_600_000;
    const range = [channelId, toSqlDateTime(from), toSqlDateTime(to), MAX_POINTS + 1];
    if (tier === 'raw') {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT ts, value, quality, flags FROM readings_raw WHERE channel_id = ? AND ts >= ? AND ts < ? ORDER BY ts LIMIT ?',
        range,
      );
      res.json({
        channelId,
        tier,
        truncated: rows.length > MAX_POINTS,
        points: rows.slice(0, MAX_POINTS).map((p) => ({ ts: iso(p.ts), value: p.value as number | null, quality: qualityName(p.quality as QualityCode), flags: p.flags as number })),
      });
      return;
    }
    // The aggregation job stores buckets a few minutes after they close (SDD 6.2). Buckets
    // after its watermark are computed here from raw rows with the same rules, so the
    // newest data is never missing from a trend. At most TAIL_MAX_MS is computed that way;
    // if the job is further behind, the gap stays visible.
    const seconds = tier === '1m' ? 60 : 900;
    const [[st]] = await pool.query<RowDataPacket[]>("SELECT value FROM agg_state WHERE name = 'tiers'");
    const watermark = st === undefined ? to - TAIL_MAX_MS : Number(st.value);
    const tailFrom = Math.max(from, watermark, to - TAIL_MAX_MS);
    const storedTo = Math.min(to, Math.max(from, watermark));
    const [stored] =
      storedTo > from
        ? await pool.query<RowDataPacket[]>(
            `SELECT ts, v_min, v_max, v_avg, n_samples, n_good, worst_quality FROM ${tier === '1m' ? 'readings_1m' : 'readings_15m'}
              WHERE channel_id = ? AND ts >= ? AND ts < ? ORDER BY ts LIMIT ?`,
            [channelId, toSqlDateTime(from), toSqlDateTime(storedTo), MAX_POINTS + 1],
          )
        : [[] as RowDataPacket[]];
    const [tail] =
      tailFrom < to
        ? await pool.query<RowDataPacket[]>(
            `SELECT b AS ts, mn AS v_min, mx AS v_max, av AS v_avg, n AS n_samples, g AS n_good, w AS worst_quality
               FROM (${aggregateSelectSql(seconds, ' AND channel_id = ?')}) AS t ORDER BY b`,
            [toSqlDateTime(Math.floor(tailFrom / (seconds * 1000)) * seconds * 1000), toSqlDateTime(to), channelId],
          )
        : [[] as RowDataPacket[]];
    const rows = [...stored, ...tail];
    res.json({
      channelId,
      tier,
      truncated: rows.length > MAX_POINTS,
      computedFrom: tail.length > 0 ? new Date(tailFrom).toISOString() : null,
      points: rows.slice(0, MAX_POINTS).map((p) => ({
        ts: iso(p.ts),
        // Computed tail rows come straight from SUM() and AVG(), which mysql2 may
        // return as decimal strings, so every number is converted here.
        min: numOrNull(p.v_min),
        max: numOrNull(p.v_max),
        avg: numOrNull(p.v_avg),
        samples: Number(p.n_samples),
        good: Number(p.n_good),
        worstQuality: qualityName(p.worst_quality as QualityCode),
      })),
    });
  });

  // ---------------------------------------------------------------- audit

  r.get('/audit', authenticate(), requirePerm('audit.view'), async (req, res) => {
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (req.query.from !== undefined) {
      where.push('a.ts >= ?');
      params.push(toSqlDateTime(parseTime(req.query.from, 'from')));
    }
    if (req.query.to !== undefined) {
      where.push('a.ts < ?');
      params.push(toSqlDateTime(parseTime(req.query.to, 'to')));
    }
    if (req.query.userId !== undefined) {
      where.push('a.user_id = ?');
      params.push(intParam(req.query.userId, 'userId'));
    }
    if (req.query.action !== undefined) {
      where.push('a.action = ?');
      params.push(String(req.query.action));
    }
    if (req.query.afterId !== undefined) {
      where.push('a.id > ?');
      params.push(intParam(req.query.afterId, 'afterId', { min: 0 }));
    }
    const limit = intParam(req.query.limit, 'limit', { max: 1000, def: 200 });
    // Oldest first by default (paging with afterId); order=desc gives the newest records for the audit screen.
    const order = req.query.order ?? 'asc';
    if (order !== 'asc' && order !== 'desc') throw badRequest('order must be asc or desc');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT a.*, u.display_name AS user_display_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        WHERE ${where.join(' AND ')} ORDER BY a.id ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`,
      [...params, limit],
    );
    res.json({
      records: rows.map((a) => ({
        id: Number(a.id),
        ts: iso(a.ts),
        userId: a.user_id as number | null,
        userName: (a.user_display_name as string | null) ?? null,
        deviceIdentity: a.device_identity as string | null,
        action: a.action as string,
        entity: a.entity as string | null,
        entityId: a.entity_id as string | null,
        before: a.before_json as unknown,
        after: a.after_json as unknown,
        reason: a.reason as string | null,
        authorization: a.authorization_json as unknown,
        relatedAlarmId: a.related_alarm_id === null ? null : Number(a.related_alarm_id),
        relatedIncidentId: a.related_incident_id === null ? null : Number(a.related_incident_id),
        requestId: a.request_id as string | null,
        prevHash: (a.prev_hash as Buffer).toString('hex'),
        rowHash: (a.row_hash as Buffer).toString('hex'),
      })),
    });
  });

  r.get('/audit/verify', authenticate(), requirePerm('audit.view'), async (_req, res) => {
    const result = await verifyAuditChain(pool);
    if (!result.ok) log.error('audit chain check failed', { ...result.brokenAt, checked: result.checked });
    res.json(result);
  });

  const kit: RouteKit = {
    pool,
    now,
    log,
    authenticate,
    requirePerm,
    audit,
    publishConfig: (entity) => {
      try {
        deps.config?.publishConfig(entity);
      } catch (err) {
        log.warn('config notice not sent', { entity, error: String(err) });
      }
    },
    publishIncident: (msg) => {
      try {
        deps.config?.publishIncident?.(msg);
      } catch (err) {
        log.warn('incident notice not sent', { id: msg.incident.id, error: String(err) });
      }
    },
  };
  r.use(configRouter(kit));
  r.use(usersRouter(kit));
  r.use(notificationsRouter(kit));
  r.use(importsRouter(kit));
  r.use(aiRouter(kit, parseTime));
  r.use(aiDeployRouter(kit));
  r.use(reportsRouter(kit, parseTime));
  r.use(reportTypesRouter(kit, parseTime));
  r.use(incidentsRouter(kit, parseTime));
  r.use(proceduresRouter(kit));
  r.use(plantRouter(kit));
  r.use(sitesRouter(kit));
  r.use(maintenanceRouter(kit, parseTime));
  r.use(personnelRouter(kit, parseTime));
  r.use(systemRouter(kit, parseTime));

  app.use('/api/v1', r);
  app.use('/api/v1', (_req, _res) => {
    throw new ApiError(404, 'NOT_FOUND', 'no such endpoint');
  });
  app.use(errorHandler(log));

  if (deps.webRoot !== undefined) {
    const root = deps.webRoot;
    const web = express.Router();
    web.use((_req, res, next) => {
      res.set('Content-Security-Policy', WEB_CSP);
      res.set('X-Frame-Options', 'DENY');
      res.set('Referrer-Policy', 'no-referrer');
      next();
    });
    // Next.js build assets have content hashes in their names, so they can be cached. The header
    // is set here because serve-static keeps the no-store set for every response above.
    web.use(
      '/_next',
      express.static(join(root, '_next'), {
        cacheControl: false,
        setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'),
      }),
    );
    // Pages stay no-store, so a new build or a logout is never masked by a cached page.
    web.use(express.static(root, { extensions: ['html'], index: 'index.html', cacheControl: false }));
    web.use((_req, res) => {
      const notFound = join(root, '404.html');
      if (existsSync(notFound)) res.status(404).sendFile(notFound);
      else res.status(404).type('text').send('not found');
    });
    app.use(web);
  }
  return app;
}
