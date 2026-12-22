import type { AlarmRow, QualityName } from './display';

/** Calls the API service on the same origin, with the CSRF header on changes (SDD 10.2). */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let csrfToken: string | undefined;
export const setCsrfToken = (t: string | undefined) => {
  csrfToken = t;
};

/** Fired when the server says the session is gone; the app goes to the login page. */
export const UNAUTHENTICATED_EVENT = 'igpms:unauthenticated';

const WRONG_ANSWER = ['INVALID_CREDENTIALS', 'INVALID_MFA', 'INVALID_SETUP_CODE', 'MFA_CODE_USED'];

export async function api<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken !== undefined) headers['x-csrf-token'] = csrfToken;
  const res = await fetch(`/api/v1${path}`, { method, headers, credentials: 'same-origin', ...(body !== undefined && { body: JSON.stringify(body) }) });
  const text = await res.text();
  const json = text === '' ? null : (JSON.parse(text) as unknown);
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
    // A wrong password or code is an answer to show, not a lost session.
    if (res.status === 401 && !WRONG_ANSWER.includes(err?.code ?? '')) window.dispatchEvent(new Event(UNAUTHENTICATED_EVENT));
    throw new ApiError(res.status, err?.code ?? 'HTTP_' + res.status, err?.message ?? res.statusText);
  }
  return json as T;
}

export interface Me {
  user: { id: number; username: string; displayName: string };
  csrfToken: string;
  mfaRequired: boolean;
  /** MFA is required but no authenticator is linked: the next step asks for the setup code. */
  mfaSetupRequired?: boolean;
  permissions: string[];
  /** Permissions the user holds that work only after a login with MFA (SDD 10.3). */
  permissionsNeedingMfa?: string[];
}

export interface MfaEnrolment {
  /** Base32 secret, for typing into an authenticator app by hand. */
  secret: string;
  /** otpauth URI, shown as a QR code. */
  uri: string;
  issuer: string;
  account: string;
}

export interface Zone {
  id: number;
  code: string;
  name: string;
  hazardClass: string | null;
  facilityCode: string;
  facilityName: string;
}

export interface ChannelLatest {
  channelId: number;
  tag: string;
  zoneId: number;
  gas: string | null;
  unit: string;
  rangeMin: number;
  rangeMax: number;
  ts: string | null;
  value: number | null;
  quality: QualityName;
  flags: number;
  lastGoodValue: number | null;
  lastGoodTs: string | null;
}

export interface AuditRecord {
  id: number;
  ts: string;
  userId: number | null;
  userName: string | null;
  deviceIdentity: string | null;
  action: string;
  entity: string | null;
  entityId: string | null;
  reason: string | null;
  before: unknown;
  after: unknown;
}

export interface Floor {
  id: number;
  code: string;
  name: string;
  levelIndex: number;
  buildingCode: string;
  buildingName: string;
  facilityCode: string;
  facilityName: string;
  /** Plan image size in pixels; null when the floor has no plan. */
  plan: { width: number; height: number } | null;
}

export interface FloorDetail {
  floor: Floor;
  /** Outline in plan pixels (x right, y down); null when not drawn yet. */
  zones: { id: number; code: string; name: string; points: [number, number][] | null }[];
  devices: { id: number; tag: string; type: string; zoneId: number; x: number | null; y: number | null; status: string; channels: { id: number; param: string; tag: string }[] }[];
}

export interface AlarmRule {
  id: number;
  ruleType: string;
  source: string;
  advisory: boolean;
  setpoint: number | null;
  deadband: number | null;
  ratePerMin: number | null;
  rateWindowS: number | null;
  onDelayMs: number;
  offDelayMs: number;
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  latching: boolean;
  message: string;
  operatorAction: string;
  enabled: boolean;
  version: number;
}

export interface ChannelDetail {
  channel: {
    id: number;
    tag: string;
    param: string;
    measurementType: string;
    gas: string | null;
    unit: string;
    rangeMin: number;
    rangeMax: number;
    lelBasis: string | null;
    scanMs: number;
    staleTimeoutMs: number;
    source: string;
    calibrationDue: string | null;
    enabled: boolean;
    device: { id: number; tag: string; type: string; manufacturer: string | null; model: string | null; technology: string | null; safetyFunction: boolean; status: string };
    zone: { id: number; code: string; name: string };
  };
  rules: AlarmRule[];
}

export type RawPoint = { ts: string; value: number | null; quality: QualityName; flags: number };
export type AggPoint = { ts: string; min: number | null; max: number | null; avg: number | null; samples: number; good: number; worstQuality: QualityName };
export type History = { channelId: number; truncated: boolean } & ({ tier: 'raw'; points: RawPoint[] } | { tier: '1m' | '15m'; points: AggPoint[] });

export interface AlarmEventRow {
  id: number;
  ts: string;
  from: string | null;
  to: string;
  userId: number | null;
  userName: string | null;
  value: number | null;
  comment: string | null;
}

export interface AlarmQuery {
  state?: 'open' | 'closed' | 'all';
  order?: 'operator' | 'recent';
  zoneId?: number;
  channelId?: number;
  priority?: string[];
  from?: string;
  to?: string;
  limit?: number;
}

function query(q: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s === '' ? '' : `?${s}`;
}

export const getMe =() => api<Me & { expiresAt: string }>('GET', '/auth/me');
export const login = (username: string, password: string) => api<Me>('POST', '/auth/login', { username, password });
export const sendMfa = (code: string) => api<Me>('POST', '/auth/mfa', { code });
export const startMfaEnrol = (setupCode: string) => api<MfaEnrolment>('POST', '/auth/mfa/enrol/start', { setupCode });
export const confirmMfaEnrol = (code: string) => api<Me>('POST', '/auth/mfa/enrol/confirm', { code });
export const logout = () => api<null>('POST', '/auth/logout');
export const getAlarms = (state: 'open' | 'closed' | 'all' = 'open') => api<{ alarms: AlarmRow[]; truncated: boolean }>('GET', `/alarms?state=${state}`);
/** History rows also carry when the alarm cleared and closed. */
export type AlarmRecord = AlarmRow & { ruleType: string; clearedAt: string | null; closedAt: string | null };
export const findAlarms = (q: AlarmQuery) =>
  api<{ alarms: AlarmRecord[]; truncated: boolean }>(
    'GET',
    `/alarms${query({ state: q.state, order: q.order, zoneId: q.zoneId, channelId: q.channelId, priority: q.priority?.join(','), from: q.from, to: q.to, limit: q.limit })}`,
  );
export const getAlarm = (id: number) => api<{ alarm: AlarmRecord; events: AlarmEventRow[] }>('GET', `/alarms/${id}`);
export const getFloors = () => api<{ floors: Floor[] }>('GET', '/floors');
export const getFloor = (id: number) => api<FloorDetail>('GET', `/floors/${id}`);
export const floorPlanUrl = (id: number) => `/api/v1/floors/${id}/plan`;
export const getChannel = (id: number) => api<ChannelDetail>('GET', `/channels/${id}`);
export const getHistory = (channelId: number, from: string, to: string) => api<History>('GET', `/telemetry/history${query({ channelId, from, to })}`);
export const ackAlarm = (id: number, comment?: string) => api<{ state: string }>('POST', `/alarms/${id}/ack`, comment === undefined ? {} : { comment });
export const resetAlarm = (id: number) => api<{ state: string }>('POST', `/alarms/${id}/reset`, {});
export const shelveAlarm = (id: number, until: number, reason: string) => api<{ state: string }>('POST', `/alarms/${id}/shelve`, { until, reason });
export const unshelveAlarm = (id: number) => api<{ state: string }>('POST', `/alarms/${id}/unshelve`, {});
export const commentAlarm = (id: number, comment: string) => api<{ alarmId: number }>('POST', `/alarms/${id}/comment`, { comment });
export const getZones = () => api<{ zones: Zone[] }>('GET', '/zones');
export const getLatest = (zoneId?: number) => api<{ time: string; channels: ChannelLatest[] }>('GET', `/telemetry/latest${zoneId === undefined ? '' : `?zoneId=${zoneId}`}`);
/** The newest 200 records, newest first. */
export const getAudit = () => api<{ records: AuditRecord[] }>('GET', '/audit?limit=200&order=desc');
export const verifyAudit = () => api<{ ok: boolean; checked: number; brokenAt?: { id: number; reason: string } }>('GET', '/audit/verify');
