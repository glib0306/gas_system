/*
 * Wording for the AI dashboard (SDD 9). Pure functions, no browser code, so
 * they can be unit tested.
 */

export const OUTCOME_LABEL: Record<string, string> = {
  anomaly: 'Anomaly',
  watch: 'Watch',
  sensor_fault: 'Possible sensor fault',
  maintenance: 'Maintenance due',
  uncertain: 'Uncertain',
  normal: 'Normal',
  insufficient_data: 'Not enough data',
};

export const VERDICT_LABEL: Record<string, string> = {
  useful: 'Useful',
  false_alert: 'False alert',
  unclear: 'Unclear',
};

/** SRS FR-011 acceptance: at most 1 false alert per 100 channels per week. */
export const FALSE_ALERT_TARGET = 1;

const round = (v: number, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** One sentence on why a model said what it did, from the explanation it stored. */
export function explain(explanation: Record<string, unknown>, unit: string | null): string {
  const u = unit === null || unit === '' ? '' : ` ${unit}`;
  if (typeof explanation.reason === 'string' && explanation.reason !== '') return explanation.reason;
  const z = n(explanation.z);
  const value = n(explanation.value);
  const median = n(explanation.median);
  if (z !== null && value !== null && median !== null) {
    if (z === 0) return `${round(value)}${u}, the same as the usual median`;
    const side = z > 0 ? 'above' : 'below';
    return `${round(value)}${u}, ${round(Math.abs(z), 1)} times the usual spread ${side} the median of ${round(median)}${u}`;
  }
  const level = n(explanation.level);
  const trend = n(explanation.trendPerMin);
  if (level !== null && trend !== null) {
    const perHour = trend * 60;
    if (round(perHour) === 0) return `level ${round(level)}${u}, steady`;
    return `level ${round(level)}${u}, ${perHour > 0 ? 'rising' : 'falling'} ${round(Math.abs(perHour))}${u} per hour`;
  }
  return '';
}

export interface CrossingLike {
  rule: 'HIGH' | 'LOW';
  setpoint: number;
  minutes: number;
}

/** "Reaches HIGH 20 %LEL in about 30 min", or what the forecast stays within. */
export function crossingText(c: CrossingLike | null, unit: string, horizonMin: number | null): string {
  if (c === null) return horizonMin === null ? 'No setpoint reached in the forecast' : `No setpoint reached in the next ${minutesText(horizonMin)}`;
  const verb = c.rule === 'HIGH' ? 'Reaches' : 'Falls to';
  return `${verb} ${c.rule} ${c.setpoint} ${unit} in about ${minutesText(c.minutes)}`;
}

export function minutesText(m: number): string {
  if (m < 90) return `${Math.round(m)} min`;
  const h = Math.round(m / 6) / 10;
  return `${h} h`;
}

/** Plain status of a performance figure against the FR-011 target. */
export function falseAlertStatus(perWeek: number, reviewed: number): 'ok' | 'over' | 'unknown' {
  if (reviewed === 0) return 'unknown';
  return perWeek <= FALSE_ALERT_TARGET ? 'ok' : 'over';
}

/** Shortest shadow run before a model may go active (SDD 9.4; the API checks it too). */
export const SHADOW_MIN_DAYS = 30;

/** Whole days a shadow run still needs before go-live; 0 when it may go now. */
export function shadowDaysLeft(startedAt: string, nowMs: number): number {
  const days = (nowMs - Date.parse(startedAt)) / 86_400_000;
  return days >= SHADOW_MIN_DAYS ? 0 : Math.ceil(SHADOW_MIN_DAYS - days);
}

export interface ScopeLike {
  zones?: number[];
  channels?: number[];
}

/** "whole site", "zones A01, A02" or "3 channels". */
export function scopeText(scope: ScopeLike | null, zoneCodes: Record<number, string> = {}): string {
  if (scope === null) return 'whole site';
  const parts: string[] = [];
  if (scope.zones !== undefined && scope.zones.length > 0) parts.push(`${scope.zones.length === 1 ? 'zone' : 'zones'} ${scope.zones.map((z) => zoneCodes[z] ?? `#${z}`).join(', ')}`);
  if (scope.channels !== undefined && scope.channels.length > 0) parts.push(`${scope.channels.length} ${scope.channels.length === 1 ? 'channel' : 'channels'}`);
  return parts.length === 0 ? 'whole site' : parts.join(' and ');
}
