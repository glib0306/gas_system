import { randomBytes } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool } from '@igpms/shared';
import { Bus, hashPassword, startApi, type ApiServer } from '../../services/api/src/index.js';
import { ApiClient } from '../support/apiClient.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { seedSite, seedUsers } from '../support/seed.js';
import { TotpCodes } from '../support/totpCodes.js';

/**
 * Facilities, devices, channels, fault bands and gateway configuration
 * (SDD 7.2) against real MySQL 8.4. DESTRUCTIVE: empties igpms_db. Runs only
 * with IGPMS_TEST_MYSQL_URL and IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const PW = 'sites test password 1';
const MFA_KEY = randomBytes(32);
const SECRET = Buffer.from('12345678901234567890');

(enabled ? describe : describe.skip)('facilities, devices and channels API', () => {
  let pool: Pool;
  let pwHash: string;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let bus: Bus;
  let api: ApiServer;
  const codes = new TotpCodes();

  const as = async (username: string) => {
    const c = new ApiClient(api.url);
    const r = await c.login(username, PW);
    expect(r.status).toBe(200);
    if (r.body.mfaRequired === true) expect((await c.req('POST', '/auth/mfa', { code: await codes.next(username, SECRET) })).status).toBe(200);
    return c;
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
    await seedUsers(
      pool,
      pwHash,
      [
        [1, 'op', 'operator', false],
        [2, 'fm', 'facility_mgr', true],
        [3, 'ins', 'instr_eng', false],
        [4, 'mgr', 'safety_mgr', true],
      ],
      MFA_KEY,
      SECRET,
    );
    await seedSite(pool);
    broker = await startBroker();
    bus = await Bus.connect(broker.url, 'S01');
    api = await startApi({ pool, bus, port: 0, mfaKey: MFA_KEY });
  });
  afterEach(async () => {
    await api?.close();
    await bus?.close();
    await broker?.close();
  });

  it('lets facility managers build the site tree, with history and audit', async () => {
    const fm = await as('fm');
    const b = await fm.req('POST', '/buildings', { facilityId: 1, code: 'B1', name: 'Main building', reason: 'New building' });
    expect(b.status).toBe(201);
    const fl = await fm.req('POST', '/floors', { buildingId: b.body.id, code: 'G', name: 'Ground', levelIndex: 0 });
    expect(fl.status).toBe(201);
    const z = await fm.req('POST', '/zones', { facilityId: 1, floorId: fl.body.id, code: 'A03', name: 'Compressor house', areaClassification: 'Zone 1 IIB T4' });
    expect(z.status).toBe(201);
    expect(z.body).toMatchObject({ code: 'A03', facilityCode: 'S01', floorCode: 'G', areaClassification: 'Zone 1 IIB T4' });
    // A zone may not sit on a floor of another facility; codes are unique per facility.
    expect((await fm.req('POST', '/zones', { facilityId: 2, floorId: fl.body.id, code: 'B02', name: 'x' })).status).toBe(400);
    expect((await fm.req('POST', '/zones', { facilityId: 1, code: 'A03', name: 'again' })).status).toBe(409);
    const upd = await fm.req('PATCH', `/zones/${z.body.id as number}`, { name: 'Compressor hall', reason: 'Renamed on site drawings' });
    expect(upd.body.name).toBe('Compressor hall');
    expect((await fm.req('PATCH', `/zones/${z.body.id as number}`, { facilityId: 2 })).status).toBe(400);

    // The old operator view of /zones is unchanged; the admin view has every field.
    expect((await fm.req('GET', '/zones')).body.zones.map((x: { code: string }) => x.code)).toEqual(['A01', 'A02', 'A03', 'B01']);
    expect((await fm.req('GET', '/zones?view=admin&facilityId=1')).body.zones.map((x: { floorCode: string | null }) => x.floorCode)).toEqual([null, null, 'G']);

    const [hist] = await pool.query<RowDataPacket[]>("SELECT entity, action, reason FROM config_history ORDER BY id");
    expect(hist.map((h) => `${h.entity}:${h.action}:${h.reason ?? ''}`)).toEqual(['buildings:create:New building', 'floors:create:', 'zones:create:', 'zones:update:Renamed on site drawings']);
    const [aud] = await pool.query<RowDataPacket[]>('SELECT action FROM audit_log ORDER BY id');
    expect(aud.map((a) => a.action)).toEqual(['buildings.create', 'floors.create', 'zones.create', 'zones.update']);

    const op = await as('op');
    expect((await op.req('POST', '/buildings', { facilityId: 1, code: 'B2', name: 'x' })).status).toBe(403);
    expect((await op.req('GET', '/facilities')).body.facilities.map((f: { code: string }) => f.code)).toEqual(['S01', 'S02']);
  });

  it('lets instrument engineers register gateways, devices and channels, and serves gateway configuration', async () => {
    const ins = await as('ins');
    const fp = 'ab'.repeat(32);
    const gw = await ins.req('POST', '/gateways', { tag: 'S01-A01-GW-001', zoneId: 1, certFingerprint: fp.toUpperCase().match(/../g)?.join(':') });
    expect(gw.status).toBe(201);
    expect(gw.body.certFingerprint).toBe(fp);
    const dev = await ins.req('POST', '/devices', { tag: 'S01-A01-GD-002', deviceType: 'GD', zoneId: 1, technology: 'catalytic', gatewayId: gw.body.id, status: 'active' });
    expect(dev.status).toBe(201);
    expect(dev.body).toMatchObject({ zoneCode: 'A01', gatewayTag: 'S01-A01-GW-001', safetyFunction: false });
    expect((await ins.req('POST', '/devices', { tag: 'S01-A01-GD-003', deviceType: 'GD', zoneId: 1, safetyFunction: true })).status).toBe(400);

    const base = { deviceId: dev.body.id, param: 'PV', measurementType: 'concentration', gasCode: 'CH4', unit: '%LEL', rangeMin: 0, rangeMax: 100, source: 'gateway', sourceAddress: 'AI3' };
    expect((await ins.req('POST', '/channels', { ...base, tag: 'WRONG.PV', lelBasis: 'IEC 60079-20-1 (CH4 4.4 %vol)' })).status).toBe(400);
    // The database rule on %LEL needs the LEL basis.
    const noBasis = await ins.req('POST', '/channels', { ...base, tag: 'S01-A01-GD-002.PV' });
    expect(noBasis.status).toBe(400);
    expect(noBasis.body.error.message).toContain('ck_channels_lel');
    const ch = await ins.req('POST', '/channels', { ...base, tag: 'S01-A01-GD-002.PV', lelBasis: 'IEC 60079-20-1 (CH4 4.4 %vol)' });
    expect(ch.status).toBe(201);
    expect((await ins.req('PATCH', `/channels/${ch.body.id as number}`, { rangeMax: -1 })).status).toBe(400);
    expect((await ins.req('PATCH', `/channels/${ch.body.id as number}`, { enabled: false })).body.enabled).toBe(false);
    await ins.req('PATCH', `/channels/${ch.body.id as number}`, { enabled: true });
    expect((await ins.req('GET', `/channels?view=admin&deviceId=${dev.body.id as number}`)).body.channels).toHaveLength(1);
    // GET /channels/{id} without the admin view is still the operator detail.
    expect((await ins.req('GET', '/channels/101')).body).not.toHaveProperty('sourceAddress');

    const cfg = await ins.req('GET', `/gateways/${gw.body.id as number}/config`);
    expect(cfg.status).toBe(200);
    expect(cfg.body.channels).toEqual([expect.objectContaining({ tag: 'S01-A01-GD-002.PV', sourceAddress: 'AI3', faultBands: [] })]);
    expect(cfg.body.version).toMatch(/^[0-9a-f]{16}$/);
    const op = await as('op');
    expect((await op.req('GET', `/gateways/${gw.body.id as number}/config`)).status).toBe(403);
    expect((await op.req('GET', '/gateways')).status).toBe(200);
  });

  it('changes fault bands only through an approved change request', async () => {
    const ins = await as('ins');
    const bands = [
      { band: 'fault', maLow: 0, maHigh: 3.6, source: 'namur_ne43' },
      { band: 'valid', maLow: 3.8, maHigh: 20.5, source: 'namur_ne43' },
      { band: 'fault', maLow: 21, maHigh: 25, source: 'namur_ne43' },
    ];
    expect((await ins.req('PUT', '/channels/101/fault-bands', { bands })).status).toBe(400);
    const cr = await ins.req('PUT', '/channels/101/fault-bands', { bands, reason: 'NAMUR NE 43 per datasheet' });
    expect(cr.status).toBe(202);
    expect((await ins.req('PUT', '/channels/101/fault-bands', { bands: bands.slice(1, 2), reason: 'second try' })).status).toBe(409);
    expect((await ins.req('GET', '/channels/101/fault-bands')).body.bands).toEqual([]);
    const mgr = await as('mgr');
    const ok = await mgr.req('POST', `/change-requests/${cr.body.id as number}/approve`, {});
    expect(ok.status).toBe(200);
    expect(ok.body.channelId).toBe(101);
    expect((await ins.req('GET', '/channels/101/fault-bands')).body.bands.map((b: { maLow: number }) => b.maLow)).toEqual([0, 3.8, 21]);

    // A request based on bands that changed since is marked failed at approval.
    const a = await ins.req('PUT', '/channels/101/fault-bands', { bands: bands.slice(1, 2), reason: 'drop the fault bands' });
    await pool.query("UPDATE channel_fault_bands SET ma_high = 3.5 WHERE channel_id = 101 AND band = 'fault' AND ma_low = 0");
    expect((await mgr.req('POST', `/change-requests/${a.body.id as number}/approve`, {})).status).toBe(409);
    const [[row]] = await pool.query<RowDataPacket[]>('SELECT status FROM change_requests WHERE id = ?', [a.body.id]);
    expect(row?.status).toBe('failed');
  });
});
