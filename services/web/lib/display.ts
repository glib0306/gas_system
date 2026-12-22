/**
 * Display rules for the web client (SDD 4.4, 12.2). Plain functions, so they
 * can be tested without a browser. This file imports nothing.
 */

export type Priority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type Shape = 'octagon' | 'triangle' | 'diamond' | 'circle';
export type QualityName = 'GOOD' | 'UNCERTAIN' | 'BAD' | 'INHIBITED' | 'STALE' | 'COMM_LOST';

/** Color, shape, label and sound for each priority, so color is never the only cue (SRS NFR-017). */
export const PRIORITY_STYLE: Record<Priority, { color: string; shape: Shape; label: string; sound: 'repeat' | 'once' | 'none'; rank: number }> = {
  CRITICAL: { color: '#c62828', shape: 'octagon', label: 'Critical', sound: 'repeat', rank: 0 },
  HIGH: { color: '#e65100', shape: 'triangle', label: 'High', sound: 'repeat', rank: 1 },
  MEDIUM: { color: '#f9a825', shape: 'diamond', label: 'Medium', sound: 'once', rank: 2 },
  LOW: { color: '#1565c0', shape: 'circle', label: 'Low', sound: 'none', rank: 3 },
};

export const STATE_LABEL: Record<string, string> = {
  UNACK_ACTIVE: 'Active, not acknowledged',
  ACK_ACTIVE: 'Active, acknowledged',
  UNACK_RTN: 'Cleared, not acknowledged',
  LATCHED: 'Latched, reset needed',
  SHELVED: 'Shelved',
  OUT_OF_SERVICE: 'Out of service',
  NORMAL: 'Normal',
};

export const QUALITY_LABEL: Record<QualityName, string> = {
  GOOD: 'Good',
  UNCERTAIN: 'Uncertain',
  BAD: 'Fault',
  INHIBITED: 'Inhibited',
  STALE: 'Stale',
  COMM_LOST: 'Comm lost',
};

export const isUnacked = (state: string) => state === 'UNACK_ACTIVE' || state === 'UNACK_RTN';

/** An alarm as the client keeps it, keyed by rule (one open alarm per rule). */
export interface AlarmRow {
  id: number | null;
  ruleId: number;
  channelId: number | null;
  channelTag: string | null;
  zoneId: number | null;
  zoneCode: string | null;
  zoneName: string | null;
  priority: Priority;
  state: string;
  message: string;
  operatorAction: string;
  advisory: boolean;
  latching: boolean;
  unit: string | null;
  setpoint: number | null;
  raisedAt: string | null;
  raisedValue: number | null;
  ackedAt: string | null;
  ackedBy: number | null;
  stateChangedAt: string | null;
  shelvedUntil: string | null;
}

/** Unacknowledged first, then by priority, then newest (SDD 12.1, same order as the API). */
export function sortAlarms(rows: Iterable<AlarmRow>): AlarmRow[] {
  return [...rows].sort((a, b) => {
    const ua = isUnacked(a.state) ? 0 : 1;
    const ub = isUnacked(b.state) ? 0 : 1;
    if (ua !== ub) return ua - ub;
    const pr = PRIORITY_STYLE[a.priority].rank - PRIORITY_STYLE[b.priority].rank;
    if (pr !== 0) return pr;
    return (b.raisedAt ?? '').localeCompare(a.raisedAt ?? '');
  });
}

/** A WebSocket alarm event (alarm.created, alarm.acknowledged, ...), with the rule details the API adds. */
export interface AlarmEvent {
  ruleId: number;
  alarmId: number | null;
  channelId: number | null;
  zoneId: number | null;
  priority: Priority;
  from: string;
  to: string;
  cause: string;
  ts: string;
  value: number | null;
  userId?: number;
  message?: string;
  operatorAction?: string;
  advisory?: boolean;
  latching?: boolean;
  channelTag?: string | null;
  zoneCode?: string | null;
  zoneName?: string | null;
  unit?: string | null;
  setpoint?: number | null;
}

/**
 * Applies a live alarm event. A new alarm is shown at once, even before it
 * has a database ID; the next reload from the API fills that in.
 */
export function applyAlarmEvent(rows: ReadonlyMap<number, AlarmRow>, e: AlarmEvent): Map<number, AlarmRow> {
  const out = new Map(rows);
  if (e.to === 'NORMAL') {
    out.delete(e.ruleId);
    return out;
  }
  const cur = out.get(e.ruleId);
  const base: AlarmRow = cur ?? {
    id: null,
    ruleId: e.ruleId,
    channelId: e.channelId,
    channelTag: e.channelTag ?? null,
    zoneId: e.zoneId,
    zoneCode: e.zoneCode ?? null,
    zoneName: e.zoneName ?? null,
    priority: e.priority,
    state: e.from,
    message: e.message ?? `Alarm rule ${e.ruleId}`,
    operatorAction: e.operatorAction ?? '',
    advisory: e.advisory ?? false,
    latching: e.latching ?? false,
    unit: e.unit ?? null,
    setpoint: e.setpoint ?? null,
    raisedAt: null,
    raisedValue: null,
    ackedAt: null,
    ackedBy: null,
    stateChangedAt: null,
    shelvedUntil: null,
  };
  const next: AlarmRow = { ...base, state: e.to, stateChangedAt: e.ts, id: e.alarmId ?? base.id };
  if (e.from === 'NORMAL') Object.assign(next, { raisedAt: e.ts, raisedValue: e.value, ackedAt: null, ackedBy: null });
  if (e.cause === 'ack') Object.assign(next, { ackedAt: e.ts, ackedBy: e.userId ?? null });
  if (e.to !== 'SHELVED') next.shelvedUntil = null;
  out.set(e.ruleId, next);
  return out;
}

export function formatNumber(v: number): string {
  const a = Math.abs(v);
  const digits = a >= 100 ? 0 : a >= 10 ? 1 : 2;
  return v.toFixed(digits);
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}

export interface ChannelReading {
  value: number | null;
  quality: QualityName;
  flags: number;
  ts: string | null;
  unit: string;
  rangeMin: number;
  rangeMax: number;
  lastGoodValue: number | null;
  lastGoodTs: string | null;
}

const CLAMPED_BY_RANGE = 2;

/**
 * SDD 4.4: a plain number only for GOOD. Any other state shows its label,
 * with the untrusted reading and the last good value and its age as detail.
 * A clamped over-range value shows as "≥ max" (SDD 4.2).
 */
export function formatReading(c: ChannelReading, now: number): { text: string; good: boolean; detail?: string } {
  const unit = c.unit === 'state' ? '' : ` ${c.unit}`;
  if (c.ts === null) return { text: 'No data', good: false };
  if (c.quality === 'GOOD' && c.value !== null) {
    if ((c.flags & CLAMPED_BY_RANGE) !== 0 && c.value >= c.rangeMax) return { text: `≥ ${formatNumber(c.rangeMax)}${unit}`, good: true };
    if ((c.flags & CLAMPED_BY_RANGE) !== 0 && c.value <= c.rangeMin) return { text: `≤ ${formatNumber(c.rangeMin)}${unit}`, good: true };
    return { text: `${formatNumber(c.value)}${unit}`, good: true };
  }
  const parts: string[] = [];
  if (c.value !== null && (c.quality === 'UNCERTAIN' || c.quality === 'INHIBITED')) parts.push(`reads ${formatNumber(c.value)}${unit}, not trusted`);
  if (c.lastGoodValue !== null && c.lastGoodTs !== null) parts.push(`last good ${formatNumber(c.lastGoodValue)}${unit}, ${formatAge(now - Date.parse(c.lastGoodTs))} ago`);
  return { text: QUALITY_LABEL[c.quality] ?? c.quality, good: false, ...(parts.length > 0 && { detail: parts.join('; ') }) };
}

/** SRS FR-005: a zone is clear only if every channel is GOOD and no alarm is open in it. */
export function zoneStatus(qualities: readonly QualityName[], openAlarms: number): 'clear' | 'alarm' | 'degraded' | 'empty' {
  if (openAlarms > 0) return 'alarm';
  if (qualities.length === 0) return 'empty';
  return qualities.every((q) => q === 'GOOD') ? 'clear' : 'degraded';
}

/** What the alarm horn should do (SDD 12.2). Silence lasts until a new alarm arrives. */
export function soundFor(rows: Iterable<AlarmRow>, silencedRuleIds: ReadonlySet<number>): 'repeat' | 'none' {
  for (const r of rows) {
    if (!isUnacked(r.state) || silencedRuleIds.has(r.ruleId)) continue;
    if (PRIORITY_STYLE[r.priority].sound === 'repeat') return 'repeat';
  }
  return 'none';
}
