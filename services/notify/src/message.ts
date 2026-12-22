/*
 * Notification text (SRS FR-010 item 5). Plain text only, so it reads the same
 * in a mail client, a pager and the browser, and carries nothing that runs.
 */

export const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface AlarmFacts {
  alarmId: number;
  priority: Priority;
  message: string;
  operatorAction: string;
  tag: string | null;
  unit: string | null;
  zoneCode: string | null;
  zoneName: string | null;
  raisedAt: number;
  raisedValue: number | null;
  state: string;
}

const STATE_TEXT: Record<string, string> = {
  UNACK_ACTIVE: 'Active, not acknowledged',
  ACK_ACTIVE: 'Active, acknowledged',
  UNACK_RTN: 'Cleared, not acknowledged',
  LATCHED: 'Cleared, waiting for reset',
  SHELVED: 'Shelved',
  OUT_OF_SERVICE: 'Out of service',
  NORMAL: 'Back to normal',
};

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

/** Drops control characters, line breaks included, so a configured message cannot forge mail headers or terminal codes. Tabs stay. */
export const clean = (s: string) => s.replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, ' ');

export function describeDelay(s: number): string {
  if (s % 3600 === 0) return `${s / 3600} h`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${s} s`;
}

/** Subject and body for one alarm. delayS > 0 makes it an escalation. */
export function compose(a: AlarmFacts, delayS: number): { subject: string; body: string } {
  const what = clean(a.message);
  const where = a.tag === null ? '' : ` - ${clean(a.tag)}`;
  const subject = `[IGPMS ${a.priority}] ${delayS > 0 ? `Not acknowledged after ${describeDelay(delayS)}: ` : ''}${what}${where}`.slice(0, 255);
  const lines = [
    delayS > 0 ? `ESCALATION: this ${a.priority} alarm has not been acknowledged for ${describeDelay(delayS)}.` : `${a.priority} alarm raised.`,
    '',
    `Alarm: ${what}`,
    ...(a.tag === null ? [] : [`Channel: ${clean(a.tag)}`]),
    ...(a.zoneCode === null ? [] : [`Zone: ${clean(a.zoneCode)}${a.zoneName === null ? '' : ` ${clean(a.zoneName)}`}`]),
    ...(a.raisedValue === null ? [] : [`Value when raised: ${Number(a.raisedValue.toPrecision(4))}${a.unit === null ? '' : ` ${clean(a.unit)}`}`]),
    `Raised: ${utc(a.raisedAt)}`,
    `State when sent: ${STATE_TEXT[a.state] ?? a.state}`,
    `Operator action: ${clean(a.operatorAction)}`,
    '',
    `Alarm ID ${a.alarmId}. Acknowledge alarms at an IGPMS console. This message does not replace the site alarm horn or the safety system.`,
  ];
  return { subject, body: lines.join('\n') };
}

export const INCIDENT_SEVERITIES = ['minor', 'serious', 'major', 'emergency'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

/** Routes are set by alarm priority; an incident uses the priority its severity maps to. */
export const SEVERITY_PRIORITY: Record<IncidentSeverity, Priority> = {
  minor: 'MEDIUM',
  serious: 'HIGH',
  major: 'CRITICAL',
  emergency: 'CRITICAL',
};

export interface IncidentFacts {
  incidentId: number;
  code: string;
  title: string;
  severity: IncidentSeverity;
  status: string;
  facilityName: string;
  zones: string[];
  openedAt: number;
  /** True when the severity went up after the incident was opened. */
  raised: boolean;
}

/** Subject and body for an incident: opened, or its severity went up. */
export function composeIncident(i: IncidentFacts): { subject: string; body: string } {
  const sev = i.severity.toUpperCase();
  const subject = `[IGPMS INCIDENT ${sev}] ${i.raised ? 'Severity raised: ' : ''}${clean(i.code)} ${clean(i.title)}`.slice(0, 255);
  const lines = [
    i.raised ? `Incident ${clean(i.code)} is now ${i.severity}.` : `Incident ${clean(i.code)} opened, severity ${i.severity}.`,
    '',
    `Incident: ${clean(i.title)}`,
    `Facility: ${clean(i.facilityName)}`,
    ...(i.zones.length === 0 ? [] : [`Zones: ${i.zones.map(clean).join(', ')}`]),
    `Opened: ${utc(i.openedAt)}`,
    `Status when sent: ${i.status}`,
    '',
    `Incident ID ${i.incidentId}. Acknowledge and follow the procedures on the IGPMS Emergency screen. This message does not replace the site alarm horn, the safety system or the site emergency plan.`,
  ];
  return { subject, body: lines.join('\n') };
}

export const incidentDedupeKey = (incidentId: number, severity: IncidentSeverity, routeId: number, userId: number) => `i${incidentId}:${severity}:r${routeId}:u${userId}`;

/** Wait before the next try: 30 s, 1 min, 2 min, 4 min ... up to 15 min. */
export function backoffMs(attempts: number): number {
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

export const dedupeKey = (alarmId: number, routeId: number, userId: number) => `a${alarmId}:r${routeId}:u${userId}`;
