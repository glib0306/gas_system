import { createHash } from 'crypto';
import express from 'express';
import type { TLSSocket } from 'tls';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pendingFor, submitChangeRequest, type ApplyResult } from './changeRequests.js';
import { crudRouter, type ResourceSpec } from './crud.js';
import { ApiError, badRequest } from './errors.js';
import { intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';

/*
 * Facilities, buildings, floors and zones (facility.manage), and gateways,
 * devices and channels (device.manage), SDD 7.2. Fault bands decide which
 * loop currents count as a fault, so they change only through a change
 * request (HRS 8.1.1). Gateways fetch their channel list and fault bands from
 * /gateways/{id}/config with their client certificate.
 */

const CODE = /^[A-Z0-9][A-Z0-9_-]{0,15}$/;
const TAG = /^[A-Z0-9][A-Z0-9-]{2,39}$/;
const TZ = /^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/;
type Db = PoolConnection | RouteKit['pool'];

const SITE_READ = ['facility.manage', 'device.manage', 'monitor.view'];
const DEVICE_READ = ['device.manage', 'facility.manage', 'maintenance.manage', 'monitor.view'];

export const FACILITY_SPECS: ResourceSpec[] = [
  {
    path: 'facilities',
    table: 'facilities',
    entity: 'facilities',
    readPerms: SITE_READ,
    writePerms: ['facility.manage'],
    order: 't.code',
    fields: [
      { key: 'code', col: 'code', kind: 'text', required: true, immutable: true, max: 16, pattern: CODE },
      { key: 'name', col: 'name', kind: 'text', required: true, max: 128 },
      { key: 'classification', col: 'classification', kind: 'text', required: true, max: 64 },
      { key: 'address', col: 'address', kind: 'text', nullable: true, max: 255 },
      { key: 'timezone', col: 'timezone', kind: 'text', max: 64, pattern: TZ },
      { key: 'responsibleUserId', col: 'responsible_user_id', kind: 'ref', ref: 'users', nullable: true },
    ],
  },
  {
    path: 'buildings',
    table: 'buildings',
    entity: 'buildings',
    readPerms: SITE_READ,
    writePerms: ['facility.manage'],
    select: 'SELECT t.*, f.code AS facility_code FROM buildings t JOIN facilities f ON f.id = t.facility_id',
    order: 'f.code, t.code',
    filters: [{ query: 'facilityId', col: 't.facility_id' }],
    extra: (r) => ({ facilityCode: r.facility_code as string }),
    fields: [
      { key: 'facilityId', col: 'facility_id', kind: 'ref', ref: 'facilities', required: true, immutable: true },
      { key: 'code', col: 'code', kind: 'text', required: true, max: 16, pattern: CODE },
      { key: 'name', col: 'name', kind: 'text', required: true, max: 128 },
    ],
  },
  {
    path: 'floors',
    table: 'floors',
    entity: 'floors',
    readPerms: SITE_READ,
    writePerms: ['facility.manage'],
    listOnlyWith: 'admin',
    select: 'SELECT t.*, b.code AS building_code, b.facility_id FROM floors t JOIN buildings b ON b.id = t.building_id',
    order: 'b.facility_id, b.code, t.level_index, t.code',
    filters: [{ query: 'buildingId', col: 't.building_id' }],
    extra: (r) => ({ buildingCode: r.building_code as string, facilityId: r.facility_id as number, hasPlan: r.plan_image_path !== null }),
    fields: [
      { key: 'buildingId', col: 'building_id', kind: 'ref', ref: 'buildings', required: true, immutable: true },
      { key: 'code', col: 'code', kind: 'text', required: true, max: 16, pattern: CODE },
      { key: 'name', col: 'name', kind: 'text', required: true, max: 128 },
      { key: 'levelIndex', col: 'level_index', kind: 'int', min: -100, max: 300 },
    ],
  },
  {
    path: 'zones',
    table: 'zones',
    entity: 'zones',
    readPerms: SITE_READ,
    writePerms: ['facility.manage'],
    listOnlyWith: 'admin',
    select: 'SELECT t.*, f.code AS facility_code, fl.code AS floor_code FROM zones t JOIN facilities f ON f.id = t.facility_id LEFT JOIN floors fl ON fl.id = t.floor_id',
    order: 'f.code, t.code',
    filters: [{ query: 'facilityId', col: 't.facility_id' }],
    extra: (r) => ({ facilityCode: r.facility_code as string, floorCode: r.floor_code as string | null }),
    notify: 'zones',
    fields: [
      { key: 'facilityId', col: 'facility_id', kind: 'ref', ref: 'facilities', required: true, immutable: true },
      { key: 'floorId', col: 'floor_id', kind: 'ref', ref: 'floors', nullable: true },
      { key: 'code', col: 'code', kind: 'text', required: true, max: 16, pattern: CODE },
      { key: 'name', col: 'name', kind: 'text', required: true, max: 128 },
      { key: 'hazardClass', col: 'hazard_class', kind: 'text', nullable: true, max: 64 },
      { key: 'areaClassification', col: 'area_classification', kind: 'text', nullable: true, max: 64 },
      { key: 'responsibleUserId', col: 'responsible_user_id', kind: 'ref', ref: 'users', nullable: true },
    ],
    check: async (db, row) => {
      if (row.floor_id === null || row.floor_id === undefined) return;
      const [[f]] = await db.query<RowDataPacket[]>('SELECT b.facility_id FROM floors fl JOIN buildings b ON b.id = fl.building_id WHERE fl.id = ?', [row.floor_id]);
      if (f !== undefined && f.facility_id !== row.facility_id) throw badRequest('the floor is in another facility');
    },
  },
];

export const DEVICE_TYPES = ['GD', 'OP', 'UD', 'TT', 'MT', 'PT', 'PDT', 'FT', 'FN', 'SC', 'GW', 'PS', 'OTHER'] as const;
export const TECHNOLOGIES = ['electrochemical', 'catalytic', 'infrared', 'ndir', 'pid', 'ultrasonic', 'open_path_ir', 'thermal_conductivity', 'paramagnetic', 'zirconia', 'mos', 'other'] as const;
export const MEASUREMENT_TYPES = ['concentration', 'path_concentration', 'acoustic', 'environmental', 'status'] as const;

export const DEVICE_SPECS: ResourceSpec[] = [
  {
    path: 'gateways',
    table: 'gateways',
    entity: 'gateways',
    readPerms: ['device.manage', 'system.admin', 'monitor.view'],
    writePerms: ['device.manage'],
    select: 'SELECT t.*, z.code AS zone_code FROM gateways t LEFT JOIN zones z ON z.id = t.zone_id',
    order: 't.tag',
    extra: (r) => ({
      zoneCode: r.zone_code as string | null,
      status: r.status as string,
      lastSeenAt: isoTime(r.last_seen_at),
      clockOffsetMs: r.clock_offset_ms as number | null,
      bufferFillPct: r.buffer_fill_pct as number | null,
    }),
    fields: [
      { key: 'tag', col: 'tag', kind: 'text', required: true, max: 40, pattern: TAG },
      { key: 'zoneId', col: 'zone_id', kind: 'ref', ref: 'zones', nullable: true },
      { key: 'model', col: 'model', kind: 'text', nullable: true, max: 64 },
      { key: 'serialNo', col: 'serial_no', kind: 'text', nullable: true, max: 64 },
      { key: 'firmwareVersion', col: 'firmware_version', kind: 'text', nullable: true, max: 32 },
      // SHA-256 of the client certificate (DER), 64 lowercase hex digits; colons are dropped.
      { key: 'certFingerprint', col: 'cert_fingerprint', kind: 'text', required: true, normalize: fingerprint },
      { key: 'ipAddress', col: 'ip_address', kind: 'text', nullable: true, max: 45, pattern: /^[0-9a-fA-F.:]+$/ },
    ],
  },
  {
    path: 'devices',
    table: 'devices',
    entity: 'devices',
    readPerms: DEVICE_READ,
    writePerms: ['device.manage'],
    select: 'SELECT t.*, z.code AS zone_code, g.tag AS gateway_tag FROM devices t JOIN zones z ON z.id = t.zone_id LEFT JOIN gateways g ON g.id = t.gateway_id',
    order: 't.tag',
    filters: [
      { query: 'zoneId', col: 't.zone_id' },
      { query: 'gatewayId', col: 't.gateway_id' },
    ],
    extra: (r) => ({ zoneCode: r.zone_code as string, gatewayTag: r.gateway_tag as string | null }),
    notify: 'devices',
    fields: [
      { key: 'tag', col: 'tag', kind: 'text', required: true, immutable: true, max: 40, pattern: TAG },
      { key: 'deviceType', col: 'device_type', kind: 'enum', required: true, values: DEVICE_TYPES },
      { key: 'zoneId', col: 'zone_id', kind: 'ref', ref: 'zones', required: true },
      { key: 'manufacturer', col: 'manufacturer', kind: 'text', nullable: true, max: 64 },
      { key: 'model', col: 'model', kind: 'text', nullable: true, max: 64 },
      { key: 'serialNo', col: 'serial_no', kind: 'text', nullable: true, max: 64 },
      { key: 'technology', col: 'technology', kind: 'enum', nullable: true, values: TECHNOLOGIES },
      { key: 'certification', col: 'certification', kind: 'text', nullable: true, max: 128 },
      { key: 'safetyFunction', col: 'safety_function', kind: 'bool' },
      { key: 'gatewayId', col: 'gateway_id', kind: 'ref', ref: 'gateways', nullable: true },
      { key: 'safetySystemId', col: 'safety_system_id', kind: 'ref', ref: 'safety_systems', nullable: true },
      { key: 'mapX', col: 'map_x', kind: 'num', nullable: true, min: 0, max: 1 },
      { key: 'mapY', col: 'map_y', kind: 'num', nullable: true, min: 0, max: 1 },
      { key: 'purchaseDate', col: 'purchase_date', kind: 'date', nullable: true },
      { key: 'installedAt', col: 'installed_at', kind: 'date', nullable: true },
      { key: 'commissionedAt', col: 'commissioned_at', kind: 'date', nullable: true },
      { key: 'warrantyUntil', col: 'warranty_until', kind: 'date', nullable: true },
      { key: 'endOfLife', col: 'end_of_life', kind: 'date', nullable: true },
      { key: 'status', col: 'status', kind: 'enum', values: ['planned', 'active', 'maintenance', 'retired'] },
      { key: 'replacedByDeviceId', col: 'replaced_by_device_id', kind: 'ref', ref: 'devices', nullable: true },
    ],
    check: async (_db, row) => {
      if (row.id !== undefined && row.replaced_by_device_id === row.id) throw badRequest('a device cannot replace itself');
      if (row.safety_function === true || row.safety_function === 1) {
        if (row.safety_system_id === null || row.safety_system_id === undefined) throw badRequest('a device with a safety function needs safetySystemId');
      }
    },
  },
  {
    path: 'channels',
    table: 'channels',
    entity: 'channels',
    readPerms: DEVICE_READ,
    writePerms: ['device.manage'],
    listOnlyWith: 'admin',
    select: 'SELECT t.*, d.tag AS device_tag, d.zone_id FROM channels t JOIN devices d ON d.id = t.device_id',
    order: 't.tag',
    filters: [
      { query: 'deviceId', col: 't.device_id' },
      { query: 'zoneId', col: 'd.zone_id' },
    ],
    extra: (r) => ({ deviceTag: r.device_tag as string, zoneId: r.zone_id as number }),
    notify: 'channels',
    fields: [
      { key: 'deviceId', col: 'device_id', kind: 'ref', ref: 'devices', required: true, immutable: true },
      { key: 'param', col: 'param', kind: 'text', required: true, immutable: true, max: 8, pattern: /^[A-Z0-9]{1,8}$/ },
      { key: 'tag', col: 'tag', kind: 'text', required: true, immutable: true, max: 48 },
      { key: 'measurementType', col: 'measurement_type', kind: 'enum', required: true, values: MEASUREMENT_TYPES },
      { key: 'gasCode', col: 'gas_code', kind: 'text', nullable: true, max: 16, pattern: /^[A-Za-z0-9]+$/ },
      { key: 'unit', col: 'unit', kind: 'text', required: true, max: 16 },
      { key: 'rangeMin', col: 'range_min', kind: 'num', required: true },
      { key: 'rangeMax', col: 'range_max', kind: 'num', required: true },
      { key: 'lelBasis', col: 'lel_basis', kind: 'text', nullable: true, max: 64 },
      { key: 'convRefTempC', col: 'conv_ref_temp_c', kind: 'num', nullable: true, min: -50, max: 100 },
      { key: 'convRefPressureKpa', col: 'conv_ref_pressure_kpa', kind: 'num', nullable: true, min: 50, max: 150 },
      { key: 'scanMs', col: 'scan_ms', kind: 'int', min: 100, max: 60_000 },
      { key: 'staleTimeoutMs', col: 'stale_timeout_ms', kind: 'int', min: 5000, max: 3_600_000 },
      { key: 'source', col: 'source', kind: 'enum', required: true, values: ['gateway', 'safety_system'] },
      { key: 'sourceAddress', col: 'source_address', kind: 'text', required: true, max: 128 },
      { key: 'calibrationDue', col: 'calibration_due', kind: 'date', nullable: true },
      { key: 'enabled', col: 'enabled', kind: 'bool' },
    ],
    check: async (db, row, before) => {
      if (before === null) {
        const [[d]] = await db.query<RowDataPacket[]>('SELECT tag FROM devices WHERE id = ?', [row.device_id]);
        if (d !== undefined && row.tag !== `${d.tag as string}.${row.param as string}`) throw badRequest(`tag must be ${d.tag as string}.${row.param as string}`);
      }
      if (row.source === 'safety_system') {
        const [[d]] = await db.query<RowDataPacket[]>('SELECT safety_system_id FROM devices WHERE id = ?', [row.device_id]);
        if (d === undefined || d.safety_system_id === null) throw badRequest('a safety system channel needs a device linked to a safety system');
      }
    },
  },
];

export function fingerprint(v: unknown): string {
  if (typeof v !== 'string') throw badRequest('certFingerprint must be text');
  const hex = v.replace(/:/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw badRequest('certFingerprint must be the SHA-256 of the certificate, 64 hex digits');
  return hex;
}

// ------------------------------------------------------------------ fault bands

export const FAULT_BAND_ENTITY = 'channel_fault_bands';
export const BANDS = ['valid', 'under_range', 'over_range', 'fault', 'inhibit', 'maintenance', 'beam_block'] as const;

export interface FaultBand {
  band: (typeof BANDS)[number];
  maLow: number;
  maHigh: number;
  source: 'datasheet' | 'namur_ne43';
}

/** One valid band, nothing overlapping, all inside 0 to 25 mA. Sorted by current. */
export function validateBands(v: unknown): FaultBand[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 20) throw badRequest('bands must be a list of 1 to 20 bands');
  const out = v.map((x, i) => {
    const o = obj(x, `bands[${i}]`);
    for (const k of Object.keys(o)) if (!['band', 'maLow', 'maHigh', 'source'].includes(k)) throw badRequest(`unknown field bands[${i}].${k}`);
    if (typeof o.band !== 'string' || !(BANDS as readonly string[]).includes(o.band)) throw badRequest(`bands[${i}].band must be one of ${BANDS.join(', ')}`);
    if (o.source !== 'datasheet' && o.source !== 'namur_ne43') throw badRequest(`bands[${i}].source must be datasheet or namur_ne43`);
    for (const k of ['maLow', 'maHigh'] as const) {
      const n = o[k];
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 25 || Math.round(n * 100) !== n * 100) throw badRequest(`bands[${i}].${k} must be 0 to 25 mA with at most 2 decimals`);
    }
    if ((o.maHigh as number) <= (o.maLow as number)) throw badRequest(`bands[${i}] must have maHigh above maLow`);
    return { band: o.band, maLow: o.maLow, maHigh: o.maHigh, source: o.source } as FaultBand;
  });
  out.sort((a, b) => a.maLow - b.maLow);
  if (out.filter((b) => b.band === 'valid').length !== 1) throw badRequest('there must be exactly one valid band');
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1] as FaultBand;
    const cur = out[i] as FaultBand;
    if (cur.maLow < prev.maHigh) throw badRequest(`${prev.band} ${prev.maLow}-${prev.maHigh} mA overlaps ${cur.band} ${cur.maLow}-${cur.maHigh} mA`);
  }
  return out;
}

async function bandsOf(db: Db, channelId: number, lock = false): Promise<FaultBand[]> {
  const [rows] = await db.query<RowDataPacket[]>(`SELECT band, ma_low, ma_high, source FROM channel_fault_bands WHERE channel_id = ? ORDER BY ma_low${lock ? ' FOR UPDATE' : ''}`, [channelId]);
  return rows.map((r) => ({ band: r.band as FaultBand['band'], maLow: Number(r.ma_low), maHigh: Number(r.ma_high), source: r.source as FaultBand['source'] }));
}

const sameBands = (a: FaultBand[], b: FaultBand[]) => JSON.stringify(a) === JSON.stringify(b);

export interface FaultBandChange {
  channelId: number;
  before: FaultBand[];
  bands: FaultBand[];
}

/** Applies approved fault bands: replaces the channel's set, if nobody changed it since the request. */
export async function applyFaultBandChange(conn: PoolConnection, _crId: number, _action: string, payload: unknown): Promise<ApplyResult> {
  const c = payload as FaultBandChange;
  let bands: FaultBand[];
  try {
    bands = validateBands(c.bands);
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
  const [[ch]] = await conn.query<RowDataPacket[]>('SELECT id FROM channels WHERE id = ? FOR UPDATE', [c.channelId]);
  if (ch === undefined) return { failed: `channel ${c.channelId} no longer exists` };
  const current = await bandsOf(conn, c.channelId, true);
  if (!sameBands(current, c.before)) return { failed: 'the fault bands changed after this request was made' };
  await conn.query('DELETE FROM channel_fault_bands WHERE channel_id = ?', [c.channelId]);
  await conn.query('INSERT INTO channel_fault_bands (channel_id, band, ma_low, ma_high, source) VALUES ?', [bands.map((b) => [c.channelId, b.band, b.maLow, b.maHigh, b.source])]);
  return { entityId: c.channelId, before: current, after: bands, action: 'channel_fault_bands.update' };
}

// ------------------------------------------------------------------ gateway configuration

/** SHA-256 of an authorized client certificate, or undefined for none. */
export function peerFingerprint(socket: unknown): string | undefined {
  const s = socket as Partial<TLSSocket>;
  if (s.authorized !== true || typeof s.getPeerCertificate !== 'function') return undefined;
  const cert = s.getPeerCertificate();
  if (cert === undefined || cert === null || !Buffer.isBuffer(cert.raw)) return undefined;
  return createHash('sha256').update(cert.raw).digest('hex');
}

export async function gatewayConfig(db: Db, gatewayId: number, t: number) {
  const [[gw]] = await db.query<RowDataPacket[]>('SELECT id, tag FROM gateways WHERE id = ?', [gatewayId]);
  if (gw === undefined) return undefined;
  const [chans] = await db.query<RowDataPacket[]>(
    `SELECT c.id, c.tag, c.param, c.source_address, c.scan_ms, c.stale_timeout_ms, c.range_min, c.range_max, c.unit, c.measurement_type, d.tag AS device_tag
       FROM channels c JOIN devices d ON d.id = c.device_id
      WHERE d.gateway_id = ? AND c.source = 'gateway' AND c.enabled = 1 AND d.status <> 'retired'
      ORDER BY c.id`,
    [gatewayId],
  );
  const channels = [];
  for (const c of chans) {
    channels.push({
      id: c.id as number,
      tag: c.tag as string,
      deviceTag: c.device_tag as string,
      param: c.param as string,
      sourceAddress: c.source_address as string,
      scanMs: c.scan_ms as number,
      staleTimeoutMs: c.stale_timeout_ms as number,
      rangeMin: Number(c.range_min),
      rangeMax: Number(c.range_max),
      unit: c.unit as string,
      measurementType: c.measurement_type as string,
      faultBands: await bandsOf(db, c.id as number),
    });
  }
  // The version lets a gateway see whether anything changed since its last fetch.
  const version = createHash('sha256').update(JSON.stringify(channels)).digest('hex').slice(0, 16);
  return { gateway: { id: gw.id as number, tag: gw.tag as string }, version, generatedAt: new Date(t).toISOString(), channels };
}

export function sitesRouter(kit: RouteKit): express.Router {
  const { pool, now, log, authenticate, requirePerm } = kit;
  const r = express.Router();
  r.use(crudRouter(kit, [...FACILITY_SPECS, ...DEVICE_SPECS]));

  r.get('/channels/:id(\\d+)/fault-bands', authenticate(), requirePerm(...DEVICE_READ), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const [[ch]] = await pool.query<RowDataPacket[]>('SELECT id, tag FROM channels WHERE id = ?', [id]);
    if (ch === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such channel');
    res.json({ channelId: id, tag: ch.tag as string, bands: await bandsOf(pool, id) });
  });

  r.put('/channels/:id(\\d+)/fault-bands', authenticate(), requirePerm('device.manage'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    const reason = str(body, 'reason', { min: 5, max: 2000 }) as string;
    const bands = validateBands(body.bands);
    const [[ch]] = await pool.query<RowDataPacket[]>('SELECT id FROM channels WHERE id = ?', [id]);
    if (ch === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such channel');
    const before = await bandsOf(pool, id);
    if (sameBands(before, bands)) throw badRequest('the bands are the same as now');
    const pending = (await pendingFor(kit, FAULT_BAND_ENTITY)).find((p) => p.entityId === String(id));
    if (pending !== undefined) throw new ApiError(409, 'PENDING', `change request ${pending.id} for this channel is waiting for approval`);
    const change: FaultBandChange = { channelId: id, before, bands };
    await submitChangeRequest(kit, req, res, { entity: FAULT_BAND_ENTITY, entityId: id, action: 'update', payload: change, reason });
  });

  // A gateway asks with its client certificate; a person with device.manage may look too.
  const serveConfig = async (req: express.Request, res: express.Response) => {
    const cfg = await gatewayConfig(pool, intParam(req.params.id, 'id'), now());
    if (cfg === undefined) throw new ApiError(404, 'NOT_FOUND', 'no such gateway');
    res.json(cfg);
  };
  r.get(
    '/gateways/:id(\\d+)/config',
    async (req, res, next) => {
      const fp = peerFingerprint(req.socket);
      if (fp === undefined) return next();
      const [[gw]] = await pool.query<RowDataPacket[]>('SELECT id FROM gateways WHERE cert_fingerprint = ?', [fp]);
      if (gw === undefined) return next();
      if (gw.id !== Number(req.params.id)) throw new ApiError(403, 'FORBIDDEN', 'a gateway may read only its own configuration');
      log.info('gateway configuration served', { gatewayId: gw.id as number });
      await serveConfig(req, res);
    },
    authenticate(),
    requirePerm('device.manage'),
    serveConfig,
  );

  return r;
}

