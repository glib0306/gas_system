/* Site setup: facilities, buildings, floors, zones, gateways, devices, channels and fault bands (SDD 7.2). */

export type FieldKind = 'text' | 'int' | 'num' | 'bool' | 'enum' | 'date' | 'ref';
export type RefName = 'facilities' | 'buildings' | 'floors' | 'zones' | 'gateways' | 'devices';

export interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  options?: readonly string[];
  ref?: RefName;
  required?: boolean;
  /** Set when the record is created and fixed after. */
  createOnly?: boolean;
}

export interface ResourceDef {
  name: RefName | 'channels';
  title: string;
  /** Path for the list (some need ?view=admin). */
  list: string;
  path: string;
  /** Response field with the rows. */
  key: string;
  writePerm: string;
  columns: string[];
  fields: FieldDef[];
}

export type SiteRow = Record<string, unknown> & { id: number };

const text = (key: string, label: string, extra: Partial<FieldDef> = {}): FieldDef => ({ key, label, kind: 'text', ...extra });

export const RESOURCES: ResourceDef[] = [
  {
    name: 'facilities',
    title: 'Facilities',
    list: '/facilities',
    path: '/facilities',
    key: 'facilities',
    writePerm: 'facility.manage',
    columns: ['code', 'name', 'classification', 'timezone'],
    fields: [
      text('code', 'Code', { required: true, createOnly: true }),
      text('name', 'Name', { required: true }),
      text('classification', 'Classification, such as chemical_plant', { required: true }),
      text('address', 'Address'),
      text('timezone', 'Time zone, such as Europe/Berlin'),
    ],
  },
  {
    name: 'buildings',
    title: 'Buildings',
    list: '/buildings',
    path: '/buildings',
    key: 'buildings',
    writePerm: 'facility.manage',
    columns: ['facilityCode', 'code', 'name'],
    fields: [{ key: 'facilityId', label: 'Facility', kind: 'ref', ref: 'facilities', required: true, createOnly: true }, text('code', 'Code', { required: true }), text('name', 'Name', { required: true })],
  },
  {
    name: 'floors',
    title: 'Floors',
    list: '/floors?view=admin',
    path: '/floors',
    key: 'floors',
    writePerm: 'facility.manage',
    columns: ['buildingCode', 'code', 'name', 'levelIndex'],
    fields: [
      { key: 'buildingId', label: 'Building', kind: 'ref', ref: 'buildings', required: true, createOnly: true },
      text('code', 'Code', { required: true }),
      text('name', 'Name', { required: true }),
      { key: 'levelIndex', label: 'Level (0 = ground)', kind: 'int' },
    ],
  },
  {
    name: 'zones',
    title: 'Zones',
    list: '/zones?view=admin',
    path: '/zones',
    key: 'zones',
    writePerm: 'facility.manage',
    columns: ['facilityCode', 'code', 'name', 'floorCode', 'areaClassification'],
    fields: [
      { key: 'facilityId', label: 'Facility', kind: 'ref', ref: 'facilities', required: true, createOnly: true },
      { key: 'floorId', label: 'Floor', kind: 'ref', ref: 'floors' },
      text('code', 'Code', { required: true }),
      text('name', 'Name', { required: true }),
      text('hazardClass', 'Hazard class'),
      text('areaClassification', 'Area classification, such as Zone 1 IIB T4'),
    ],
  },
  {
    name: 'gateways',
    title: 'Gateways',
    list: '/gateways',
    path: '/gateways',
    key: 'gateways',
    writePerm: 'device.manage',
    columns: ['tag', 'zoneCode', 'status', 'lastSeenAt', 'clockOffsetMs'],
    fields: [
      text('tag', 'Tag, such as S01-A03-GW-001', { required: true }),
      { key: 'zoneId', label: 'Zone', kind: 'ref', ref: 'zones' },
      text('model', 'Model'),
      text('serialNo', 'Serial number'),
      text('firmwareVersion', 'Firmware version'),
      text('certFingerprint', 'Client certificate SHA-256 fingerprint', { required: true }),
      text('ipAddress', 'IP address'),
    ],
  },
  {
    name: 'devices',
    title: 'Devices',
    list: '/devices',
    path: '/devices',
    key: 'devices',
    writePerm: 'device.manage',
    columns: ['tag', 'deviceType', 'zoneCode', 'gatewayTag', 'status'],
    fields: [
      text('tag', 'Tag, such as S01-A03-GD-017', { required: true, createOnly: true }),
      { key: 'deviceType', label: 'Type', kind: 'enum', options: ['GD', 'OP', 'UD', 'TT', 'MT', 'PT', 'PDT', 'FT', 'FN', 'SC', 'GW', 'PS', 'OTHER'], required: true },
      { key: 'zoneId', label: 'Zone', kind: 'ref', ref: 'zones', required: true },
      { key: 'gatewayId', label: 'Gateway', kind: 'ref', ref: 'gateways' },
      text('manufacturer', 'Manufacturer'),
      text('model', 'Model'),
      text('serialNo', 'Serial number'),
      {
        key: 'technology',
        label: 'Sensing technology',
        kind: 'enum',
        options: ['electrochemical', 'catalytic', 'infrared', 'ndir', 'pid', 'ultrasonic', 'open_path_ir', 'thermal_conductivity', 'paramagnetic', 'zirconia', 'mos', 'other'],
      },
      text('certification', 'Ex marking and certificate'),
      { key: 'status', label: 'Status', kind: 'enum', options: ['planned', 'active', 'maintenance', 'retired'] },
      { key: 'installedAt', label: 'Installed', kind: 'date' },
      { key: 'commissionedAt', label: 'Commissioned', kind: 'date' },
      { key: 'warrantyUntil', label: 'Warranty until', kind: 'date' },
      { key: 'endOfLife', label: 'End of life', kind: 'date' },
      { key: 'replacedByDeviceId', label: 'Replaced by', kind: 'ref', ref: 'devices' },
    ],
  },
  {
    name: 'channels',
    title: 'Channels',
    list: '/channels?view=admin',
    path: '/channels',
    key: 'channels',
    writePerm: 'device.manage',
    columns: ['tag', 'measurementType', 'gasCode', 'unit', 'rangeMin', 'rangeMax', 'enabled'],
    fields: [
      { key: 'deviceId', label: 'Device', kind: 'ref', ref: 'devices', required: true, createOnly: true },
      text('param', 'Parameter, such as PV', { required: true, createOnly: true }),
      text('tag', 'Tag: device tag, a dot, then the parameter', { required: true, createOnly: true }),
      { key: 'measurementType', label: 'Measurement', kind: 'enum', options: ['concentration', 'path_concentration', 'acoustic', 'environmental', 'status'], required: true },
      text('gasCode', 'Gas, such as CH4'),
      text('unit', 'Unit, such as ppm or %LEL', { required: true }),
      { key: 'rangeMin', label: 'Range low', kind: 'num', required: true },
      { key: 'rangeMax', label: 'Range high', kind: 'num', required: true },
      text('lelBasis', 'LEL basis (needed for %LEL)'),
      { key: 'convRefTempC', label: 'mg/m3 reference temperature, degC', kind: 'num' },
      { key: 'convRefPressureKpa', label: 'mg/m3 reference pressure, kPa', kind: 'num' },
      { key: 'scanMs', label: 'Scan time, ms', kind: 'int' },
      { key: 'staleTimeoutMs', label: 'Stale after, ms (5000 or more)', kind: 'int' },
      { key: 'source', label: 'Source', kind: 'enum', options: ['gateway', 'safety_system'], required: true },
      text('sourceAddress', 'I/O point, register or OPC UA node', { required: true }),
      { key: 'calibrationDue', label: 'Calibration due', kind: 'date' },
      { key: 'enabled', label: 'Enabled', kind: 'bool' },
    ],
  },
];

/** Form strings to API values. Empty optional fields become null; on update only changed fields are sent. */
export function formToBody(def: ResourceDef, form: Record<string, string>, before: SiteRow | null): { body: Record<string, unknown>; problem: string | null } {
  const body: Record<string, unknown> = {};
  for (const f of def.fields) {
    if (before !== null && f.createOnly) continue;
    const raw = (form[f.key] ?? '').trim();
    let v: unknown;
    if (raw === '') {
      if (f.required) return { body, problem: `${f.label} is required.` };
      v = null;
    } else if (f.kind === 'int' || f.kind === 'ref') {
      v = Number(raw);
      if (!Number.isInteger(v)) return { body, problem: `${f.label} must be a whole number.` };
    } else if (f.kind === 'num') {
      v = Number(raw);
      if (!Number.isFinite(v)) return { body, problem: `${f.label} must be a number.` };
    } else if (f.kind === 'bool') v = raw === 'true';
    else v = raw;
    if (before !== null) {
      const old = before[f.key];
      if ((old ?? null) === v || (old !== null && old !== undefined && String(old) === raw)) continue;
    }
    if (v === null && before === null) continue;
    body[f.key] = v;
  }
  if (before !== null && Object.keys(body).length === 0) return { body, problem: 'Nothing has changed.' };
  return { body, problem: null };
}

export const rowToForm = (def: ResourceDef, row: SiteRow | null): Record<string, string> =>
  Object.fromEntries(def.fields.map((f) => [f.key, row === null || row[f.key] === null || row[f.key] === undefined ? (f.kind === 'bool' ? 'true' : '') : String(row[f.key])]));

export interface FaultBand {
  band: string;
  maLow: number;
  maHigh: number;
  source: string;
}
export const BAND_NAMES = ['valid', 'under_range', 'over_range', 'fault', 'inhibit', 'maintenance', 'beam_block'] as const;
/** NAMUR NE 43 for a 4-20 mA transmitter, the usual starting point. */
export const NAMUR_BANDS: FaultBand[] = [
  { band: 'fault', maLow: 0, maHigh: 3.6, source: 'namur_ne43' },
  { band: 'under_range', maLow: 3.6, maHigh: 3.8, source: 'namur_ne43' },
  { band: 'valid', maLow: 3.8, maHigh: 20.5, source: 'namur_ne43' },
  { band: 'over_range', maLow: 20.5, maHigh: 21, source: 'namur_ne43' },
  { band: 'fault', maLow: 21, maHigh: 25, source: 'namur_ne43' },
];
