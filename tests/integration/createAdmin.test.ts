import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool, verifyAuditChain } from '@igpms/shared';
import { base32Decode, Bus, startApi, totp, type ApiServer } from '../../services/api/src/index.js';
import { createFirstAdmin, recoverAdmin } from '../../services/api/src/tools/createAdmin.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';

/**
 * The first-administrator tool (createAdmin.js) against real MySQL 8.4, with
 * the account then enrolled for MFA through the API. DESTRUCTIVE: empties
 * igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'first admin password 1';
const MFA_KEY = randomBytes(32);
const FAST = { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 };

(enabled ? describe : describe.skip)('first administrator tool', () => {
  let pool: Pool;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  const ctx = () => ({ now: Date.now(), actor: 'tester@app1', argon2: FAST });
  const create = (over: Partial<{ username: string; password: string }> = {}) =>
    createFirstAdmin(pool, { username: 'site.admin', displayName: 'Site Admin', password: PW, reason: 'Site commissioning', ...over }, ctx());

  /** Logs in, enrols with the setup code and returns the client and the app secret. */
  const enrol = async (username: string, password: string, setupCode: string) => {
    const c = new ApiClient(api.url);
    const login = await c.login(username, password);
    expect(login.body).toMatchObject({ mfaRequired: true, mfaSetupRequired: true });
    const start = await c.req('POST', '/auth/mfa/enrol/start', { setupCode });
    expect(start.status).toBe(200);
    const secret = base32Decode(start.body.secret as string);
    const done = await c.req('POST', '/auth/mfa/enrol/confirm', { code: totp(secret, Date.now()) });
    expect(done.status).toBe(200);
    return { c, secret, permissions: done.body.permissions as string[] };
  };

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
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('creates a Super Administrator who must link an authenticator at the first login', async () => {
    const r = await create();
    expect(r.setupCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(r.expires - Date.now()).toBeGreaterThan(71 * 3_600_000);

    const { c, permissions } = await enrol('site.admin', PW, r.setupCode);
    expect(permissions).toEqual(expect.arrayContaining(['user.manage', 'role.manage', 'system.admin', 'audit.view']));
    // The new admin can now create other users in the web client.
    const op = await c.req('POST', '/users', { username: 'op.one', displayName: 'Operator', password: 'operator password 1', roles: ['operator'], reason: 'First operator' });
    expect(op.status).toBe(201);

    const [[au]] = await pool.query<RowDataPacket[]>(
      "SELECT user_id, device_identity, reason, CAST(after_json AS CHAR) AS a FROM audit_log WHERE action = 'user.created' AND entity_id = ?",
      [String(r.userId)],
    );
    expect(au).toMatchObject({ user_id: null, device_identity: 'ops:tester@app1', reason: 'Site commissioning' });
    expect(au?.a).toMatch(/"mfaSetupIssued": ?true/);
    expect(au?.a).not.toContain(r.setupCode.slice(0, 4) + '-');
    expect(au?.a).not.toContain('argon2');
    expect((await verifyAuditChain(pool)).ok).toBe(true);
  });

  it('refuses while an active Super Administrator exists, and checks the input', async () => {
    await expect(create({ password: 'short' })).rejects.toThrow('at least 12');
    const [[n0]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM users');
    expect(n0?.n).toBe(0);

    await create();
    await expect(create({ username: 'second.admin' })).rejects.toThrow('an active Super Administrator (site.admin) already exists');
    // A site whose only Super Administrator is disabled can create a new one, with a new name.
    await pool.query("UPDATE users SET status = 'disabled' WHERE username = 'site.admin'");
    await expect(create()).rejects.toThrow('already used');
    expect((await create({ username: 'second.admin' })).username).toBe('second.admin');
    const [[n]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.created'");
    expect(n?.n).toBe(2);
  });

  it('recovers a Super Administrator who lost the phone and the password', async () => {
    const r = await create();
    const first = await enrol('site.admin', PW, r.setupCode);
    await pool.query("UPDATE users SET failed_logins = 3, locked_until = '2099-01-01 00:00:00' WHERE username = 'site.admin'");

    const NEW_PW = 'recovered admin password 2';
    const rec = await recoverAdmin(pool, { username: 'site.admin', password: NEW_PW, reason: 'Lost phone, ticket 412' }, ctx());
    expect(rec.setupCode).not.toBe(r.setupCode);
    expect((await first.c.req('GET', '/auth/me')).status).toBe(401); // sessions ended
    expect((await new ApiClient(api.url).login('site.admin', PW)).status).toBe(401); // old password gone
    const again = await enrol('site.admin', NEW_PW, rec.setupCode); // unlocked, new phone
    expect(again.secret.equals(first.secret)).toBe(false);

    const [[au]] = await pool.query<RowDataPacket[]>("SELECT device_identity, CAST(before_json AS CHAR) AS b, CAST(after_json AS CHAR) AS a FROM audit_log WHERE action = 'user.recovered'");
    expect(au?.device_identity).toBe('ops:tester@app1');
    expect(au?.b).toMatch(/"mfaEnrolled": ?true/);
    expect(au?.a).toMatch(/"passwordChanged": ?true/);
    expect(au?.a).not.toContain(NEW_PW);

    // Without --new-password the password stays.
    const keep = await recoverAdmin(pool, { username: 'site.admin', reason: 'Lost phone again' }, ctx());
    expect((await new ApiClient(api.url).login('site.admin', NEW_PW)).body).toMatchObject({ mfaSetupRequired: true });
    expect(keep.setupCode).toMatch(/^[A-Z2-9]{4}-/);
  });

  it('recovers only Super Administrators', async () => {
    const r = await create();
    const { c } = await enrol('site.admin', PW, r.setupCode);
    await c.req('POST', '/users', { username: 'op.one', displayName: 'Operator', password: 'operator password 1', roles: ['operator'], reason: 'First operator' });
    await expect(recoverAdmin(pool, { username: 'op.one', reason: 'try a backdoor' }, ctx())).rejects.toThrow('is not a Super Administrator');
    await expect(recoverAdmin(pool, { username: 'nobody', reason: 'unknown user' }, ctx())).rejects.toThrow('no user nobody');
    await expect(recoverAdmin(pool, { username: 'site.admin', password: 'short', reason: 'weak password' }, ctx())).rejects.toThrow('at least 12');
    const [[n]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.recovered'");
    expect(n?.n).toBe(0);
  });
});
