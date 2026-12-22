/* Wording and rules for the Emergency screen. No browser or network code, so it can be unit tested. */

export const SEVERITIES = ['minor', 'serious', 'major', 'emergency'] as const;
export type Severity = (typeof SEVERITIES)[number];
export type IncidentStatus = 'open' | 'contained' | 'closed';

/** Severity is always shown as a word as well as a color (NFR-017). */
export const SEVERITY_STYLE: Record<Severity, { label: string; color: 'default' | 'info' | 'warning' | 'error' }> = {
  minor: { label: 'Minor', color: 'info' },
  serious: { label: 'Serious', color: 'warning' },
  major: { label: 'Major', color: 'error' },
  emergency: { label: 'EMERGENCY', color: 'error' },
};

export const STATUS_LABEL: Record<IncidentStatus, string> = { open: 'Open', contained: 'Contained', closed: 'Closed' };

/** Same rule as the API: closed is final, contained can open again. */
export const NEXT_STATUS: Record<IncidentStatus, IncidentStatus[]> = {
  open: ['contained', 'closed'],
  contained: ['open', 'closed'],
  closed: [],
};

export const EVENT_LABEL: Record<string, string> = {
  created: 'Opened',
  note: 'Note',
  evacuation: 'Evacuation',
  investigation: 'Investigation',
  alarm_linked: 'Alarm linked',
  status_change: 'Status',
  severity_change: 'Severity',
  zones_change: 'Zones',
  title_change: 'Title',
  acknowledged: 'Acknowledged',
  leak_suspected: 'Suspected leak',
  leak_confirmed: 'Leak confirmed',
  leak_rejected: 'Leak rejected',
  roll_call: 'Roll call',
  accountability: 'Accountability',
};

export const eventLabel = (type: string) => EVENT_LABEL[type] ?? type.replace(/_/g, ' ');

export const LEAK_METHOD_LABEL: Record<string, string> = {
  threshold: 'Threshold alarm',
  rate: 'Rate of rise',
  correlation: 'Several sensors together',
  ai: 'AI advisory',
  ultrasonic: 'Ultrasonic detector',
  manual: 'Reported by a person',
};

export const VERIFICATION_LABEL: Record<string, string> = {
  portable_reading: 'Portable gas meter reading',
  visual: 'Seen',
  acoustic: 'Heard',
  other: 'Other check',
};

export const ACCOUNT_LABEL: Record<string, string> = { missing: 'Not yet accounted for', accounted: 'Accounted for', injured: 'Injured' };

/** Roll call totals, missing first because that is what the incident commander needs. */
export function accountabilityTotals(rows: readonly { status: string }[]): { missing: number; injured: number; accounted: number; total: number } {
  const t = { missing: 0, injured: 0, accounted: 0, total: rows.length };
  for (const r of rows) if (r.status === 'missing' || r.status === 'injured' || r.status === 'accounted') t[r.status] += 1;
  return t;
}

export function accountabilityText(rows: readonly { status: string }[]): string {
  const t = accountabilityTotals(rows);
  if (t.total === 0) return 'No roll call yet.';
  if (t.missing === 0) return `All ${t.total} accounted for${t.injured > 0 ? `, ${t.injured} injured` : ''}.`;
  return `${t.missing} of ${t.total} not yet accounted for${t.injured > 0 ? `, ${t.injured} injured` : ''}.`;
}

/** Most severe first, then newest. Closed incidents last. */
export function sortIncidents<T extends { severity: Severity; status: IncidentStatus; openedAt: string }>(rows: readonly T[]): T[] {
  const rank = (s: Severity) => SEVERITIES.indexOf(s);
  return [...rows].sort(
    (a, b) => Number(a.status === 'closed') - Number(b.status === 'closed') || rank(b.severity) - rank(a.severity) || b.openedAt.localeCompare(a.openedAt),
  );
}

/** What the update dialog sends: only the fields that changed. Closing needs a summary of 10 characters or more. */
export function incidentChanges(
  before: { title: string; severity: Severity; status: IncidentStatus; summary: string | null; zones: { id: number }[] },
  draft: { title: string; severity: Severity; status: IncidentStatus; summary: string; zoneIds: number[]; reason: string },
): { changes: Record<string, unknown>; problem: string | null } {
  const changes: Record<string, unknown> = {};
  if (draft.title.trim() !== before.title) changes.title = draft.title.trim();
  if (draft.severity !== before.severity) changes.severity = draft.severity;
  if (draft.status !== before.status) changes.status = draft.status;
  if (draft.summary !== (before.summary ?? '')) changes.summary = draft.summary;
  const oldZones = before.zones.map((z) => z.id).sort((a, b) => a - b);
  const newZones = [...draft.zoneIds].sort((a, b) => a - b);
  if (oldZones.join(',') !== newZones.join(',')) changes.zoneIds = newZones;
  if (Object.keys(changes).length === 0) return { changes, problem: 'Nothing has changed.' };
  if (draft.title.trim().length < 3) return { changes, problem: 'The title needs at least 3 characters.' };
  if (changes.zoneIds !== undefined && newZones.length === 0 && oldZones.length > 0) return { changes, problem: 'Keep at least one zone.' };
  if (draft.status === 'closed' && draft.summary.trim().length < 10) return { changes, problem: 'Write a summary of at least 10 characters before closing.' };
  if (draft.reason.trim() !== '') changes.reason = draft.reason.trim();
  return { changes, problem: null };
}
