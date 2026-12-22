import { api } from './api';
import type { IncidentStatus, Severity } from './incidentText';

export * from './incidentText';

/* Emergency management calls (SRS FR-010, 6.3; SDD 7.2). */

export interface Incident {
  id: number;
  code: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  facility: { id: number; code: string; name: string };
  zones: { id: number; code: string; name: string }[];
  openedAt: string;
  openedBy: { id: number; displayName: string };
  closedAt: string | null;
  closedBy: { id: number; displayName: string } | null;
  summary: string | null;
  severityAt: string;
  acks: number;
}

export interface IncidentEvent {
  id: number;
  ts: string;
  type: string;
  detail: string | null;
  alarmId: number | null;
  user: { id: number; displayName: string } | null;
}

export interface Leak {
  id: number;
  zoneId: number;
  zoneCode: string;
  status: 'suspected' | 'confirmed' | 'rejected';
  detectedAt: string;
  detectionMethod: string;
  evidence: { channelIds?: number[]; alarmIds?: number[]; note?: string } | null;
  confirmedAt: string | null;
  confirmedBy: { id: number; displayName: string } | null;
  verificationMethod: string | null;
  verificationNote: string | null;
}

export interface IncidentAlarm {
  id: number;
  priority: string;
  state: string;
  raisedAt: string;
  ackedAt: string | null;
  closedAt: string | null;
  zoneId: number | null;
  message: string;
  tag: string | null;
  linked: boolean;
}

export interface Procedure {
  id: number;
  code: string;
  version: number;
  title: string;
  body: string;
  zoneId: number | null;
  zoneCode: string | null;
  active: boolean;
  approvedAt: string;
  changeRequestId: number;
}

export interface Accountability {
  workerId: number;
  employeeNo: string;
  name: string;
  status: string;
  ts: string;
  by: string;
  note: string | null;
}

export interface IncidentDetail {
  incident: Incident;
  ackedByMe: boolean;
  events: IncidentEvent[];
  leaks: Leak[];
  alarms: IncidentAlarm[];
  notifications: { id: number; ts: string; channel: string; recipient: string; user: string | null; status: string; attempts: number; lastError: string | null; sentAt: string | null }[];
  accountability: Accountability[];
  procedures: Procedure[];
}

export interface Contact {
  id: number;
  name: string;
  roleTitle: string;
  phone: string;
  altPhone: string | null;
  email: string | null;
  facilityId: number | null;
  sortOrder: number;
  active: boolean;
}

export interface ProcedureChangeRequest {
  id: number;
  entityId: string | null;
  action: string;
  payload: { spec: { code: string; title: string; body: string; zoneId: number | null; active: boolean }; baseVersion: number | null };
  reason: string;
  requestedBy: { id: number; displayName: string };
  requestedAt: string;
  status: string;
  decisionNote: string | null;
}

export const getIncidents = (status: 'active' | 'all' | 'closed') => api<{ incidents: Incident[] }>('GET', `/incidents?status=${status}`);
export const getIncident = (id: number) => api<IncidentDetail>('GET', `/incidents/${id}`);
export const createIncident = (b: { title: string; severity: Severity; zoneIds: number[]; facilityId?: number; summary?: string }) => api<Incident>('POST', '/incidents', b);
export const updateIncident = (id: number, changes: Record<string, unknown>) => api<Incident>('PATCH', `/incidents/${id}`, changes);
export const addIncidentEvent = (id: number, type: string, detail: string, alarmId?: number) =>
  api<Incident>('POST', `/incidents/${id}/events`, alarmId === undefined ? { type, detail } : { type, alarmId, ...(detail === '' ? {} : { detail }) });
export const ackIncident = (id: number, comment?: string) => api<Incident>('POST', `/incidents/${id}/ack`, comment === undefined || comment === '' ? {} : { comment });
export const reportLeak = (id: number, b: { zoneId: number; detectionMethod: string; evidence?: { note?: string } }) => api<{ leakId: number }>('POST', `/incidents/${id}/leaks`, b);
export const decideLeak = (id: number, b: { leakId: number; result: 'confirmed' | 'rejected'; verificationMethod: string; note: string }) =>
  api<Incident>('POST', `/incidents/${id}/leak-confirmation`, b);
export const startRollCall = (id: number) => api<{ added: number }>('POST', `/incidents/${id}/roll-call`, {});
export const setAccountability = (id: number, workerId: number, status: string, note?: string) =>
  api<Incident>('PUT', `/incidents/${id}/accountability/${workerId}`, note === undefined || note === '' ? { status } : { status, note });

export const getContacts = () => api<{ contacts: Contact[] }>('GET', '/emergency-contacts');
export const createContact = (c: Record<string, unknown>) => api<Contact>('POST', '/emergency-contacts', c);
export const updateContact = (id: number, c: Record<string, unknown>) => api<Contact>('PATCH', `/emergency-contacts/${id}`, c);

export const getProcedures = () => api<{ procedures: Procedure[] }>('GET', '/emergency-procedures');
export const proposeProcedure = (p: { code: string; title: string; body: string; zoneId: number | null; reason: string }) => api<ProcedureChangeRequest>('POST', '/emergency-procedures', p);
export const proposeProcedureChange = (code: string, baseVersion: number, changes: Record<string, unknown>, reason: string) =>
  api<ProcedureChangeRequest>('PATCH', `/emergency-procedures/${encodeURIComponent(code)}`, { baseVersion, changes, reason });
export const getProcedureRequests = () => api<{ changeRequests: ProcedureChangeRequest[] }>('GET', '/change-requests?status=pending&entity=emergency_procedures');
