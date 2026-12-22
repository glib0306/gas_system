import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool, toSqlDateTime } from '@igpms/shared';
import { WebSocket } from 'ws';
import { Bus, hashPassword, seal, startApi, WS_PATH, type ApiServer, type IncidentMessage } from '../../services/api/src/index.js';
import { MysqlNotifyStore } from '../../services/notify/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * Emergency management (SRS FR-010, FR-006, 6.3) against real MySQL 8.4:
 * incidents and their timeline, acknowledgment, leak confirmation,
 * accountability, contacts, approved procedures, and incident notifications.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'incident test password 1';
const MFA_KEY = randomBytes(32);
const SECRET = Buffer.from('12345678901234567890');

(enabled ? describe : describe.skip)('emergency management API', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  const codes = new TotpCodes();
  const seen: IncidentMessage[] = [];

  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    const r = await c.login(username, PW);
    expect(r.status).toBe(200);
    if (r.body.mfaRequired === true) expect((await c.req('POST', '/auth/mfa', { code: await codes.next(username, SECRET) })).status).toBe(200);
    return c;
  };
  const waitFor = async (pred: () => boolean) => {
    for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 20));
    return pred();
  };

  /** Opens the WebSocket as this client and subscribes to incidents. */
  const socket = async (c: ApiClient) => {
    const ws = new WebSocket(`${api.url.replace('http', 'ws')}${WS_PATH}`, { headers: { cookie: c.cookie ?? '' } });
    const messages: { type: string; incident?: { id: number; status: string } }[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ op: 'subscribe', channels: ['incidents'] }));
    expect(await waitFor(() => messages.some((m) => m.type === 'subscribed'))).toBe(true);
    return { ws, messages };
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
    seen.length = 0;
    for (const [id, username, role, mfa] of [
      [1, 'op', 'operator', false],
      [2, 'mgr', 'safety_mgr', true],
      [3, 'eo', 'emergency_officer', false],
      [4, 'aud', 'auditor', false],
      [5, 'fm', 'facility_mgr', true],
      [6, 'wk', 'worker', false],
    ] as const) {
      await pool.query('INSERT INTO users (id, username, display_name, email, password_hash, mfa_required, mfa_secret_enc) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        id,
        username,
        username.toUpperCase(),
        `${username}@site.local`,
        pwHash,
        mfa,
        mfa ? seal(MFA_KEY, SECRET) : null,
      ]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?', [id, role]);
    }
    await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Site one','chemical_plant'), (2,'S02','Site two','chemical_plant')`);
    await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area'), (2,1,'A02','Tank farm'), (3,2,'B01','Other site')`);
    await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, technology, status) VALUES (1,'S01-A01-GD-001','GD',1,'infrared','active')`);
    await pool.query(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, source, source_address)
       VALUES (101,1,'PV','S01-A01-GD-001.PV','concentration','H2S','ppm',0,100,'gateway','AI1')`,
    );
    await pool.query(`INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, message, operator_action, enabled) VALUES (1,101,'HIGH','igpms',10,1,'HIGH','H2S high','Leave the area',1)`);
    await pool.query(
      `INSERT INTO alarms (id, rule_id, rule_version, channel_id, zone_id, priority, state, raised_at, raised_value, state_changed_at) VALUES
         (11, 1, 1, 101, 1, 'HIGH', 'UNACK_ACTIVE', NOW(3), 14, NOW(3))`,
    );
    await pool.query(
      `INSERT INTO workers (id, employee_no, full_name, facility_id, status) VALUES
         (1,'E1','Ana Field',1,'active'), (2,'E2','Ben Tank',1,'active'), (3,'E3','Cy Gone',1,'inactive'), (4,'E4','Di Other',2,'active')`,
    );
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    bus.on('incident', (m) => seen.push(m));
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('opens an incident, keeps its timeline, and tells WebSocket clients through the bus', async () => {
    const op = await as('op');
    const sock = await socket(await as('aud'));
    const r = await op.req('POST', '/incidents', { title: 'H2S release at pump 3', severity: 'serious', zoneIds: [2, 1], alarmIds: [11] });
    expect(r.status).toBe(201);
    const id = r.body.id as number;
    expect(r.body.code).toBe(`INC-${new Date().getUTCFullYear()}-${String(id).padStart(4, '0')}`);
    expect(r.body.facility.id).toBe(1);
    expect(r.body.zones.map((z: { code: string }) => z.code)).toEqual(['A01', 'A02']);
    expect(await waitFor(() => seen.some((m) => m.type === 'incident.created' && m.incident.id === id))).toBe(true);
    expect(await waitFor(() => sock.messages.some((m) => m.type === 'incident.created' && m.incident?.id === id))).toBe(true);
    sock.ws.close();

    // Zones from two facilities, unknown fields and bad severities are refused.
    expect((await op.req('POST', '/incidents', { title: 'Two sites', severity: 'minor', zoneIds: [1, 3] })).status).toBe(400);
    expect((await op.req('POST', '/incidents', { title: 'Bad', severity: 'huge', zoneIds: [1] })).status).toBe(400);
    expect((await op.req('POST', '/incidents', { title: 'Bad', severity: 'minor' })).status).toBe(400);

    expect((await op.req('PATCH', `/incidents/${id}`, { severity: 'major', reason: 'Second detector in alarm' })).status).toBe(200);
    expect((await op.req('POST', `/incidents/${id}/events`, { type: 'evacuation', detail: 'Zone A01 evacuated to muster point 2' })).status).toBe(201);
    expect((await op.req('POST', `/incidents/${id}/events`, { type: 'alarm_linked', alarmId: 11 })).status).toBe(409);
    expect((await op.req('PATCH', `/incidents/${id}`, { status: 'contained' })).status).toBe(200);
    expect((await op.req('PATCH', `/incidents/${id}`, { status: 'open' })).status).toBe(200);
    // Closing needs a summary.
    expect((await op.req('PATCH', `/incidents/${id}`, { status: 'closed' })).status).toBe(400);
    const closed = await op.req('PATCH', `/incidents/${id}`, { status: 'closed', summary: 'Seal on pump 3 replaced; area cleared by gas test.' });
    expect(closed.status).toBe(200);
    expect(closed.body.closedBy.id).toBe(1);
    expect(await waitFor(() => seen.some((m) => m.type === 'incident.updated' && m.incident.status === 'closed'))).toBe(true);
    // Closed is final, but the investigation goes on.
    expect((await op.req('PATCH', `/incidents/${id}`, { status: 'open' })).status).toBe(409);
    expect((await op.req('POST', `/incidents/${id}/events`, { type: 'evacuation', detail: 'late' })).status).toBe(409);
    expect((await op.req('POST', `/incidents/${id}/events`, { type: 'investigation', detail: 'Seal was past its service date' })).status).toBe(201);

    const d = await op.req('GET', `/incidents/${id}`);
    expect(d.status).toBe(200);
    expect(d.body.events.map((e: { type: string }) => e.type)).toEqual([
      'created',
      'alarm_linked',
      'severity_change',
      'evacuation',
      'status_change',
      'status_change',
      'status_change',
      'investigation',
    ]);
    expect(d.body.events[2].detail).toBe('Severity serious to major. Second detector in alarm');
    expect(d.body.alarms).toEqual([expect.objectContaining({ id: 11, linked: true, tag: 'S01-A01-GD-001.PV' })]);
    const [audits] = await pool.query<RowDataPacket[]>("SELECT action FROM audit_log WHERE related_incident_id = ? ORDER BY id", [id]);
    expect(audits.map((a) => a.action)).toEqual(['incident.create', 'incident.update', 'incident.evacuation', 'incident.update', 'incident.update', 'incident.update', 'incident.investigation']);

    expect((await op.req('GET', '/incidents')).body.incidents).toEqual([]);
    expect((await op.req('GET', '/incidents?status=closed')).body.incidents.map((i: { id: number }) => i.id)).toEqual([id]);
  });

  it('lets readers acknowledge once, and keeps writes to incident managers', async () => {
    const op = await as('op');
    const { body: inc } = await op.req('POST', '/incidents', { title: 'Odour reported', severity: 'minor', facilityId: 1 });
    const aud = await as('aud');
    expect((await aud.req('GET', `/incidents/${inc.id as number}`)).status).toBe(200);
    expect((await aud.req('PATCH', `/incidents/${inc.id as number}`, { severity: 'major' })).status).toBe(403);
    const ack = await aud.req('POST', `/incidents/${inc.id as number}/ack`, { comment: 'Seen in control room' });
    expect(ack.status).toBe(200);
    expect(ack.body.acks).toBe(1);
    expect((await aud.req('POST', `/incidents/${inc.id as number}/ack`, {})).status).toBe(409);
    expect((await aud.req('GET', `/incidents/${inc.id as number}`)).body.ackedByMe).toBe(true);
    const wk = await as('wk');
    expect((await wk.req('GET', '/incidents')).status).toBe(403);
    // An incident opened without zones takes zones from its own facility only.
    expect((await op.req('PATCH', `/incidents/${inc.id as number}`, { zoneIds: [3] })).status).toBe(400);
    expect((await op.req('PATCH', `/incidents/${inc.id as number}`, { zoneIds: [1] })).status).toBe(200);
  });

  it('confirms a suspected leak only with leak.confirm and a field check', async () => {
    const op = await as('op');
    const { body: inc } = await op.req('POST', '/incidents', { title: 'Possible leak', severity: 'serious', zoneIds: [1] });
    const id = inc.id as number;
    expect((await op.req('POST', `/incidents/${id}/leaks`, { zoneId: 2, detectionMethod: 'rate' })).status).toBe(400);
    const leak = await op.req('POST', `/incidents/${id}/leaks`, { zoneId: 1, detectionMethod: 'rate', evidence: { channelIds: [101], alarmIds: [11], note: 'rising 2 ppm/min' } });
    expect(leak.status).toBe(201);
    const leakId = leak.body.leakId as number;
    const body = { leakId, result: 'confirmed', verificationMethod: 'portable_reading', note: 'Portable meter 18 ppm at flange' };
    expect((await op.req('POST', `/incidents/${id}/leak-confirmation`, body)).status).toBe(403);
    const eo = await as('eo');
    expect((await eo.req('POST', `/incidents/${id}/leak-confirmation`, { ...body, note: '' })).status).toBe(400);
    expect((await eo.req('POST', `/incidents/${id}/leak-confirmation`, body)).status).toBe(200);
    expect((await eo.req('POST', `/incidents/${id}/leak-confirmation`, { ...body, result: 'rejected' })).status).toBe(409);
    const d = await eo.req('GET', `/incidents/${id}`);
    expect(d.body.leaks).toEqual([
      expect.objectContaining({ id: leakId, status: 'confirmed', verificationMethod: 'portable_reading', confirmedBy: { id: 3, displayName: 'EO' }, evidence: { channelIds: [101], alarmIds: [11], note: 'rising 2 ppm/min' } }),
    ]);
    expect(d.body.events.map((e: { type: string }) => e.type)).toEqual(['created', 'leak_suspected', 'leak_confirmed']);
  });

  it('runs a roll call and records each person', async () => {
    const eo = await as('eo');
    const { body: inc } = await eo.req('POST', '/incidents', { title: 'Evacuation drill gone real', severity: 'emergency', zoneIds: [1, 2] });
    const id = inc.id as number;
    const rc = await eo.req('POST', `/incidents/${id}/roll-call`, {});
    expect(rc.body.added).toBe(2);
    expect((await eo.req('POST', `/incidents/${id}/roll-call`, {})).body.added).toBe(0);
    expect((await eo.req('PUT', `/incidents/${id}/accountability/1`, { status: 'accounted', note: 'Muster point 2' })).status).toBe(200);
    expect((await eo.req('PUT', `/incidents/${id}/accountability/2`, { status: 'gone' })).status).toBe(400);
    expect((await eo.req('PUT', `/incidents/${id}/accountability/99`, { status: 'accounted' })).status).toBe(404);
    const d = await eo.req('GET', `/incidents/${id}`);
    expect(d.body.accountability.map((p: { name: string; status: string }) => `${p.name}:${p.status}`)).toEqual(['Ben Tank:missing', 'Ana Field:accounted']);
  });

  it('keeps contacts directly and procedures through approval', async () => {
    const op = await as('op');
    const c = await op.req('POST', '/emergency-contacts', { name: 'Fire brigade', roleTitle: 'Local fire service', phone: '+1 555 0100', sortOrder: 1 });
    expect(c.status).toBe(201);
    expect((await op.req('POST', '/emergency-contacts', { name: 'X', roleTitle: 'Y', phone: 'call me' })).status).toBe(400);
    expect((await op.req('PATCH', `/emergency-contacts/${c.body.id as number}`, { altPhone: '+1 555 0101' })).body.altPhone).toBe('+1 555 0101');
    const aud = await as('aud');
    expect((await aud.req('GET', '/emergency-contacts')).body.contacts).toHaveLength(1);
    expect((await aud.req('POST', '/emergency-contacts', { name: 'X', roleTitle: 'Y', phone: '1234' })).status).toBe(403);

    const mgr = await as('mgr');
    const proc = { code: 'EVAC-A01', title: 'Evacuate process area', body: 'Leave by the east gate and go to muster point 2.', zoneId: 1, reason: 'First approved version' };
    const cr = await mgr.req('POST', '/emergency-procedures', proc);
    expect(cr.status).toBe(202);
    expect((await mgr.req('POST', '/emergency-procedures', proc)).status).toBe(409);
    expect((await mgr.req('GET', '/emergency-procedures')).body.procedures).toEqual([]);
    expect((await mgr.req('POST', `/change-requests/${cr.body.id as number}/approve`, {})).status).toBe(403);
    const fm = await as('fm');
    const ok = await fm.req('POST', `/change-requests/${cr.body.id as number}/approve`, { note: 'Checked with the site plan' });
    expect(ok.status).toBe(200);
    expect(ok.body.procedureId).toEqual(expect.any(Number));
    const list = (await op.req('GET', '/emergency-procedures')).body.procedures;
    expect(list).toEqual([expect.objectContaining({ code: 'EVAC-A01', version: 1, zoneCode: 'A01', active: true })]);
    expect((await fm.req('GET', '/change-requests?entity=emergency_procedures&status=applied')).body.changeRequests).toHaveLength(1);

    const upd = await mgr.req('PATCH', '/emergency-procedures/EVAC-A01', { baseVersion: 1, changes: { body: 'Leave by the north gate and go to muster point 1.' }, reason: 'East gate closed for works' });
    expect(upd.status).toBe(202);
    expect((await mgr.req('PATCH', '/emergency-procedures/EVAC-A01', { baseVersion: 1, changes: { title: 'Other' }, reason: 'Second request' })).status).toBe(409);
    expect((await fm.req('POST', `/change-requests/${upd.body.id as number}/approve`, {})).status).toBe(200);
    expect((await op.req('GET', '/emergency-procedures?code=EVAC-A01')).body.procedures.map((p: { version: number; active: boolean }) => `${p.version}:${p.active}`)).toEqual([
      '2:true',
      '1:false',
    ]);

    // An incident in zone A01 shows the procedure; one elsewhere does not.
    const { body: inc } = await op.req('POST', '/incidents', { title: 'Gas in A01', severity: 'major', zoneIds: [1] });
    expect((await op.req('GET', `/incidents/${inc.id as number}`)).body.procedures.map((p: { version: number }) => p.version)).toEqual([2]);
    const { body: other } = await op.req('POST', '/incidents', { title: 'Gas in A02', severity: 'major', zoneIds: [2] });
    expect((await op.req('GET', `/incidents/${other.id as number}`)).body.procedures).toEqual([]);
  });

  it('notifies routed people when an incident opens and again when its severity goes up', async () => {
    await pool.query(
      `INSERT INTO notification_routes (id, name, min_priority, zone_id, role_id, user_id, channel, delay_s, enabled) VALUES
         (1, 'High and up, everywhere', 'HIGH', NULL, NULL, 2, 'mail', 0, 1),
         (2, 'Critical in A02', 'CRITICAL', 2, NULL, 3, 'push', 0, 1),
         (3, 'Escalation', 'LOW', NULL, NULL, 4, 'mail', 300, 1)`,
    );
    const store = new MysqlNotifyStore(pool);
    const op = await as('op');
    const { body: inc } = await op.req('POST', '/incidents', { title: 'Minor smell', severity: 'minor', zoneIds: [2] });
    expect((await store.findCandidates(Date.now())).filter((c) => 'incident' in c)).toEqual([]);

    await op.req('PATCH', `/incidents/${inc.id as number}`, { severity: 'serious' });
    let found = (await store.findCandidates(Date.now())).filter((c) => 'incident' in c);
    expect(found.map((c) => `${c.routeId}:${c.userId}`)).toEqual(['1:2']);
    expect(await store.enqueue(found, Date.now())).toBe(1);
    expect(await store.enqueue(found, Date.now())).toBe(0);

    await op.req('PATCH', `/incidents/${inc.id as number}`, { severity: 'major' });
    found = (await store.findCandidates(Date.now())).filter((c) => 'incident' in c);
    expect(found.map((c) => `${c.routeId}:${c.userId}`)).toEqual(['1:2', '2:3']);
    await store.enqueue(found, Date.now());
    const [rows] = await pool.query<RowDataPacket[]>('SELECT subject, related_incident_id, related_alarm_id, dedupe_key FROM notifications ORDER BY id');
    expect(rows.map((r) => r.dedupe_key)).toEqual([`i${inc.id as number}:serious:r1:u2`, `i${inc.id as number}:major:r1:u2`, `i${inc.id as number}:major:r2:u3`]);
    expect(rows.every((r) => Number(r.related_incident_id) === inc.id && r.related_alarm_id === null)).toBe(true);
    expect(rows[1]?.subject).toContain('Severity raised: ');
    const d = await op.req('GET', `/incidents/${inc.id as number}`);
    expect(d.body.notifications).toHaveLength(3);

    // Old news is not sent after a restart.
    await pool.query('DELETE FROM notifications');
    await pool.query('UPDATE incidents SET severity_at = ?', [toSqlDateTime(Date.now() - 20 * 60_000)]);
    expect((await store.findCandidates(Date.now())).filter((c) => 'incident' in c)).toEqual([]);
  });
});
