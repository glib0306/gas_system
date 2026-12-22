import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool } from '@igpms/shared';
import { base32Decode, Bus, hashPassword, open, seal, startApi, totp, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * MFA enrolment (SDD 10.3) against real MySQL 8.4: an administrator issues a
 * setup code, the user links an authenticator with it at login, and the code
 * cannot be guessed, reused or swapped. DESTRUCTIVE: empties igpms_db. Runs
 * only with IGPMS_TEST_MYSQL_URL and IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'mfa test password 1';
const NEW_PW = 'a long enough password';
const MFA_KEY = randomBytes(32);
const SYS_SECRET = Buffer.from('12345678901234567890');

(enabled ? describe : describe.skip)('MFA enrolment', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  const codes = new TotpCodes();

  const as = async (username: string, password = PW) => {
    const c = new ApiClient(api.url);
    const r = await c.login(username, password);
    expect(r.status).toBe(200);
    if (r.body.mfaRequired === true) expect((await c.req('POST', '/auth/mfa', { code: await codes.next(username, SYS_SECRET) })).status).toBe(200);
    return c;
  };
  const userRow = async (username: string) => {
    const [[u]] = await pool.query<RowDataPacket[]>('SELECT id, mfa_secret_enc, mfa_last_step, mfa_setup_hash, mfa_setup_expires, failed_logins, locked_until FROM users WHERE username = ?', [username]);
    return u as RowDataPacket;
  };
  /** Creates "eng" with MFA required and returns the setup code from the response. */
  const createEngineer = async (sys: ApiClient): Promise<string> => {
    const r = await sys.req('POST', '/users', { username: 'eng', displayName: 'Engineer', password: NEW_PW, roles: ['instr_eng'], mfaRequired: true, reason: 'New instrument engineer' });
    expect(r.status).toBe(201);
    return r.body.mfaSetupCode as string;
  };
  const codeFor = (secretB32: string) => totp(base32Decode(secretB32), Date.now());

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
    await pool.query('INSERT INTO users (id, username, display_name, password_hash, mfa_required, mfa_secret_enc) VALUES (1, ?, ?, ?, 1, ?)', ['sys', 'System Admin', pwHash, seal(MFA_KEY, SYS_SECRET)]);
    await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT 1, id FROM roles WHERE code = 'sys_admin'");
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY, mfaIssuer: 'IGPMS S01' });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('issues a setup code once, stores only its hash and keeps it out of the audit log', async () => {
    const sys = await as('sys');
    const code = await createEngineer(sys);
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const listed = (await sys.req('GET', '/users')).body.users.find((u: any) => u.username === 'eng');
    expect(listed).toMatchObject({ mfaRequired: true, mfaEnrolled: false });
    expect(listed.mfaSetupCode).toBeUndefined();
    const expires = Date.parse(listed.mfaSetupExpires);
    expect(expires - Date.now()).toBeGreaterThan(71 * 3_600_000);
    expect(expires - Date.now()).toBeLessThanOrEqual(72 * 3_600_000);
    const u = await userRow('eng');
    expect((u.mfa_setup_hash as Buffer).toString('utf8')).not.toContain(code.replace(/-/g, ''));
    const [[au]] = await pool.query<RowDataPacket[]>("SELECT CAST(after_json AS CHAR) AS a FROM audit_log WHERE action = 'user.created'");
    expect(au?.a).toMatch(/"mfaSetupIssued": ?true/);
    expect(au?.a).not.toContain(code);
    expect(au?.a).not.toContain(code.replace(/-/g, ''));
  });

  it('links an authenticator at login with the setup code, then asks for codes as usual', async () => {
    const sys = await as('sys');
    const setup = await createEngineer(sys);

    const eng = new ApiClient(api.url);
    const login = await eng.login('eng', NEW_PW);
    expect(login.body).toMatchObject({ mfaRequired: true, mfaSetupRequired: true, permissions: [] });
    expect((await eng.req('GET', '/auth/me')).body).toMatchObject({ mfaRequired: true, mfaSetupRequired: true });
    expect((await eng.req('GET', '/alarms')).body.error.code).toBe('MFA_REQUIRED');
    expect((await eng.req('POST', '/auth/mfa', { code: '123456' })).body.error.code).toBe('MFA_NOT_ENROLLED');
    expect((await eng.req('POST', '/auth/mfa/enrol/confirm', { code: '123456' })).body.error.code).toBe('MFA_ENROL_NOT_STARTED');

    const wrong = await eng.req('POST', '/auth/mfa/enrol/start', { setupCode: 'AAAA-BBBB-CCCC' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_SETUP_CODE');

    // Typed in lower case with spaces: still accepted.
    const start = await eng.req('POST', '/auth/mfa/enrol/start', { setupCode: ` ${setup.toLowerCase().replace(/-/g, ' ')} ` });
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ issuer: 'IGPMS S01', account: 'eng' });
    expect(start.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(start.body.uri).toBe(`otpauth://totp/IGPMS%20S01:eng?secret=${start.body.secret}&issuer=IGPMS%20S01&algorithm=SHA1&digits=6&period=30`);
    // Still nothing granted until the code is proved.
    expect((await eng.req('GET', '/alarms')).status).toBe(401);
    expect((await eng.req('POST', '/auth/mfa/enrol/confirm', { code: '000000' })).body.error.code).toBe('INVALID_MFA');

    const linkCode = codeFor(start.body.secret);
    const done = await eng.req('POST', '/auth/mfa/enrol/confirm', { code: linkCode });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ mfaRequired: false, mfaSetupRequired: false, user: { username: 'eng' } });
    expect(done.body.permissions).toContain('alarm.configure');
    expect((await eng.req('GET', '/alarms')).status).toBe(200);

    const u = await userRow('eng');
    expect(u.mfa_setup_hash).toBeNull();
    expect(u.failed_logins).toBe(0);
    expect(open(MFA_KEY, u.mfa_secret_enc as Buffer).equals(base32Decode(start.body.secret))).toBe(true);
    const [[s]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM sessions WHERE mfa_enrol_enc IS NOT NULL');
    expect(s?.n).toBe(0);
    const [[au]] = await pool.query<RowDataPacket[]>("SELECT user_id, reason FROM audit_log WHERE action = 'user.mfa_enrolled'");
    expect(au).toMatchObject({ user_id: u.id, reason: 'Linked an authenticator with a setup code' });
    expect((await sys.req('GET', '/users')).body.users.find((x: any) => x.username === 'eng')).toMatchObject({ mfaEnrolled: true, mfaSetupExpires: null });

    // Next login: the normal code step, and the used setup code is gone.
    const again = new ApiClient(api.url);
    expect((await again.login('eng', NEW_PW)).body).toMatchObject({ mfaRequired: true, mfaSetupRequired: false });
    expect((await again.req('POST', '/auth/mfa/enrol/start', { setupCode: setup })).body.error.code).toBe('MFA_ALREADY_ENROLLED');
    // The code that linked the app cannot log in again; the app's next code can.
    const reused = await again.req('POST', '/auth/mfa', { code: linkCode });
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe('MFA_CODE_USED');
    const next = totp(base32Decode(start.body.secret), (Math.floor(Date.now() / 30_000) + 1) * 30_000);
    expect((await again.req('POST', '/auth/mfa', { code: next })).status).toBe(200);
  });

  it('refuses an expired code, and a code replaced between scanning and confirming', async () => {
    const sys = await as('sys');
    const setup = await createEngineer(sys);
    const eng = new ApiClient(api.url);
    await eng.login('eng', NEW_PW);

    await pool.query("UPDATE users SET mfa_setup_expires = '2000-01-01 00:00:00' WHERE username = 'eng'");
    expect((await eng.req('POST', '/auth/mfa/enrol/start', { setupCode: setup })).body.error.code).toBe('MFA_SETUP_CODE_MISSING');

    await pool.query("UPDATE users SET mfa_setup_expires = '2099-01-01 00:00:00' WHERE username = 'eng'");
    const start = await eng.req('POST', '/auth/mfa/enrol/start', { setupCode: setup });
    expect(start.status).toBe(200);
    // An administrator issues a new code (here straight in the database, so the session survives).
    await pool.query("UPDATE users SET mfa_setup_hash = UNHEX(SHA2('OTHERCODE', 256)) WHERE username = 'eng'");
    const late = await eng.req('POST', '/auth/mfa/enrol/confirm', { code: codeFor(start.body.secret) });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('MFA_SETUP_CODE_MISSING');
    expect((await userRow('eng')).mfa_secret_enc).toBeNull();
    expect((await eng.req('GET', '/alarms')).status).toBe(401);
  });

  it('locks the account after five wrong setup codes', async () => {
    const sys = await as('sys');
    await createEngineer(sys);
    const eng = new ApiClient(api.url);
    await eng.login('eng', NEW_PW);
    for (let i = 0; i < 4; i++) expect((await eng.req('POST', '/auth/mfa/enrol/start', { setupCode: `WRNG-CODE-000${i + 2}` })).status).toBe(401);
    expect((await userRow('eng')).failed_logins).toBe(4);
    expect((await eng.req('POST', '/auth/mfa/enrol/start', { setupCode: 'WRNG-CODE-0009' })).status).toBe(401);
    expect((await userRow('eng')).locked_until).not.toBeNull();
    expect((await eng.req('GET', '/auth/me')).status).toBe(401);
    expect((await new ApiClient(api.url).login('eng', NEW_PW)).status).toBe(423);
    const [[au]] = await pool.query<RowDataPacket[]>("SELECT reason FROM audit_log WHERE action = 'user.locked'");
    expect(au?.reason).toBe('5 failed MFA setup codes');
    const [[le]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM login_events WHERE reason = 'bad_mfa_setup_code'");
    expect(le?.n).toBe(5);
  });

  it('gives a new code on reset or when MFA is turned on, and withdraws it when MFA is turned off', async () => {
    const sys = await as('sys');
    const create = await sys.req('POST', '/users', { username: 'op1', displayName: 'Operator', password: NEW_PW, roles: ['operator'], reason: 'New operator' });
    expect(create.status).toBe(201);
    expect(create.body.mfaSetupCode).toBeUndefined();
    const id = create.body.id as number;

    const on = await sys.req('PATCH', `/users/${id}`, { mfaRequired: true, reason: 'Operator now approves changes' });
    expect(on.body.mfaSetupCode).toMatch(/^[A-Z2-9]{4}-/);
    expect(on.body.mfaSetupExpires).not.toBeNull();
    // A plain edit does not touch the outstanding code.
    const before = (await userRow('op1')).mfa_setup_hash as Buffer;
    expect((await sys.req('PATCH', `/users/${id}`, { displayName: 'Operator One', reason: 'Name fix' })).body.mfaSetupCode).toBeUndefined();
    expect(((await userRow('op1')).mfa_setup_hash as Buffer).equals(before)).toBe(true);

    // Enrol, then lose the phone: reset clears the secret, ends sessions and gives a new code.
    const op = new ApiClient(api.url);
    await op.login('op1', NEW_PW);
    const start = await op.req('POST', '/auth/mfa/enrol/start', { setupCode: on.body.mfaSetupCode });
    expect((await op.req('POST', '/auth/mfa/enrol/confirm', { code: codeFor(start.body.secret) })).status).toBe(200);
    const reset = await sys.req('PATCH', `/users/${id}`, { resetMfa: true, reason: 'Lost phone, ticket 912' });
    expect(reset.body).toMatchObject({ mfaEnrolled: false });
    expect(reset.body.mfaSetupCode).toMatch(/^[A-Z2-9]{4}-/);
    expect(reset.body.mfaSetupCode).not.toBe(on.body.mfaSetupCode);
    expect((await op.req('GET', '/auth/me')).status).toBe(401);
    const [[au]] = await pool.query<RowDataPacket[]>("SELECT CAST(after_json AS CHAR) AS a FROM audit_log WHERE action = 'user.updated' AND reason = 'Lost phone, ticket 912'");
    expect(au?.a).toMatch(/"mfaReset": ?true/);
    expect(au?.a).not.toContain(reset.body.mfaSetupCode);

    const off = await sys.req('PATCH', `/users/${id}`, { mfaRequired: false, reason: 'Role changed' });
    expect(off.body).toMatchObject({ mfaRequired: false, mfaSetupExpires: null });
    expect(off.body.mfaSetupCode).toBeUndefined();
    expect((await userRow('op1')).mfa_setup_hash).toBeNull();
  });

  it('accepts each authenticator code once, even from two logins at the same moment', async () => {
    const step = Math.floor(Date.now() / 30_000);
    const code = totp(SYS_SECRET, step * 30_000);
    const a = new ApiClient(api.url);
    const b = new ApiClient(api.url);
    await a.login('sys', PW);
    await b.login('sys', PW);
    const [ra, rb] = await Promise.all([a.req('POST', '/auth/mfa', { code }), b.req('POST', '/auth/mfa', { code })]);
    expect([ra.status, rb.status].sort()).toEqual([200, 401]);
    expect((ra.status === 401 ? ra : rb).body.error.code).toBe('MFA_CODE_USED');

    // The code from the step before is refused as used too, and reuse does not count towards the lockout.
    const c = new ApiClient(api.url);
    await c.login('sys', PW);
    expect((await c.req('POST', '/auth/mfa', { code: totp(SYS_SECRET, (step - 1) * 30_000) })).body.error.code).toBe('MFA_CODE_USED');
    const u = await userRow('sys');
    expect(u.failed_logins).toBe(0);
    const [[used]] = await pool.query<RowDataPacket[]>('SELECT mfa_last_step FROM users WHERE username = ?', ['sys']);
    expect(Number(used?.mfa_last_step)).toBe(step);
    const [[ev]] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM login_events WHERE reason = 'reused_mfa'");
    expect(ev?.n).toBe(2);
    // A wrong code still counts.
    expect((await c.req('POST', '/auth/mfa', { code: '000000' })).body.error.code).toBe('INVALID_MFA');
    expect((await userRow('sys')).failed_logins).toBe(1);
    // The next step's code works.
    expect((await c.req('POST', '/auth/mfa', { code: totp(SYS_SECRET, (step + 1) * 30_000) })).status).toBe(200);
  });

  it('forgets the last used step when MFA is reset', async () => {
    const sys = await as('sys');
    const op = await sys.req('POST', '/users', { username: 'op1', displayName: 'Operator', password: NEW_PW, roles: ['operator'], mfaRequired: true, reason: 'New operator' });
    await pool.query('UPDATE users SET mfa_last_step = 99 WHERE username = ?', ['op1']);
    await sys.req('PATCH', `/users/${op.body.id}`, { resetMfa: true, reason: 'Lost phone' });
    expect((await userRow('op1')).mfa_last_step).toBeNull();
  });

  describe('enforcement (SDD 10.3)', () => {
    /** An account made before the rule, straight in the database: a role that needs MFA, but MFA off. */
    const legacy = async (username: string, role: string) => {
      await pool.query('INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)', [username, username, pwHash]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u, roles r WHERE u.username = ? AND r.code = ?', [username, role]);
    };

    it('holds back admin powers and change approval in a session without MFA', async () => {
      await legacy('old.admin', 'sys_admin');
      await legacy('old.mgr', 'safety_mgr');
      const admin = new ApiClient(api.url);
      const login = await admin.login('old.admin', PW);
      expect(login.body).toMatchObject({ mfaRequired: false, permissionsNeedingMfa: ['system.admin', 'user.manage'] });
      expect(login.body.permissions).toContain('monitor.view');
      expect(login.body.permissions).not.toContain('user.manage');
      expect((await admin.req('GET', '/auth/me')).body.permissionsNeedingMfa).toEqual(['system.admin', 'user.manage']);
      const users = await admin.req('GET', '/users');
      expect(users.status).toBe(403);
      expect(users.body.error.code).toBe('MFA_NEEDED');
      expect(users.body.error.message).toContain('user.manage works only after a login with MFA');
      expect((await admin.req('GET', '/alarms')).status).toBe(200); // viewing is not held back

      const mgr = await as('old.mgr');
      const approve = await mgr.req('POST', '/change-requests/1/approve', {});
      expect(approve.status).toBe(403);
      expect(approve.body.error.code).toBe('MFA_NEEDED');
      // An operator without the permission at all still gets the plain refusal.
      await legacy('plain.op', 'operator');
      expect((await (await as('plain.op')).req('GET', '/users')).body.error.code).toBe('FORBIDDEN');
      // The same powers work once the session has passed MFA.
      const sys = await as('sys');
      expect((await sys.req('GET', '/auth/me')).body).toMatchObject({ permissionsNeedingMfa: [] });
      expect((await sys.req('GET', '/users')).status).toBe(200);
    });

    it('refuses roles that need MFA for a user without it', async () => {
      // A Super Administrator, since only holders of change.approve may give the manager roles.
      await pool.query('INSERT INTO users (username, display_name, password_hash, mfa_required, mfa_secret_enc) VALUES (?, ?, ?, 1, ?)', ['sa', 'Super Admin', pwHash, seal(MFA_KEY, SYS_SECRET)]);
      await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u, roles r WHERE u.username = 'sa' AND r.code = 'super_admin'");
      const sys = await as('sa');
      const base = { password: NEW_PW, reason: 'New starter' };
      for (const role of ['safety_mgr', 'sys_admin', 'facility_mgr']) {
        const r = await sys.req('POST', '/users', { ...base, username: 'new.' + role.replace('_', ''), displayName: role, roles: [role] });
        expect(r.status).toBe(400);
        expect(r.body.error.code).toBe('MFA_REQUIRED_FOR_ROLE');
      }
      const mgr = await sys.req('POST', '/users', { ...base, username: 'new.mgr', displayName: 'Manager', roles: ['safety_mgr'], mfaRequired: true });
      expect(mgr.status).toBe(201);
      expect(mgr.body.mfaSetupCode).toMatch(/^[A-Z2-9]{4}-/);
      expect((await sys.req('PATCH', `/users/${mgr.body.id}`, { mfaRequired: false, reason: 'turn it off' })).body.error.code).toBe('MFA_REQUIRED_FOR_ROLE');

      const op = await sys.req('POST', '/users', { ...base, username: 'new.op', displayName: 'Operator', roles: ['operator'] });
      expect(op.status).toBe(201);
      const promote = await sys.req('PATCH', `/users/${op.body.id}`, { roles: ['operator', 'safety_mgr'], reason: 'Promoted' });
      expect(promote.body.error.message).toBe('the role safety_mgr needs MFA: turn on mfaRequired');
      const promoted = await sys.req('PATCH', `/users/${op.body.id}`, { roles: ['operator', 'safety_mgr'], mfaRequired: true, reason: 'Promoted' });
      expect(promoted.status).toBe(200);
      expect(promoted.body.mfaSetupCode).toMatch(/^[A-Z2-9]{4}-/);

      // An account from before the rule can still be renamed or disabled, and brought into line.
      await legacy('old.admin', 'sys_admin');
      const id = (await userRow('old.admin')).id as number;
      expect((await sys.req('PATCH', `/users/${id}`, { displayName: 'Old Admin', reason: 'Name fix' })).status).toBe(200);
      const fixed = await sys.req('PATCH', `/users/${id}`, { mfaRequired: true, reason: 'Bring into line with SDD 10.3' });
      expect(fixed.status).toBe(200);
      expect(fixed.body.mfaSetupCode).toMatch(/^[A-Z2-9]{4}-/);
      expect((await sys.req('PATCH', `/users/${id}`, { status: 'disabled', reason: 'Left the company' })).status).toBe(200);
    });
  });
});
