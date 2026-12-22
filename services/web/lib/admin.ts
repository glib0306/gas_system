import { api } from './api';
import type { Priority, RuleSpec } from './rules';

export * from './rules';

/* Configuration, user, report and notification calls (SDD 7.2, 7.3). */

export interface RuleRow extends RuleSpec {
  id: number;
  version: number;
  advisory: boolean;
  source: string;
  channelTag: string;
  unit: string;
  zoneId: number | null;
  updatedAt: string;
}

export interface ChangeRequest {
  id: number;
  entity: string;
  entityId: string | null;
  action: 'create' | 'update' | 'delete';
  payload: { rule: RuleSpec; before?: RuleSpec; baseVersion?: number };
  reason: string;
  requestedBy: { id: number; displayName: string };
  requestedAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'applied' | 'failed';
  decidedBy: { id: number; displayName: string } | null;
  decidedAt: string | null;
  decisionNote: string | null;
  appliedAt: string | null;
}

export interface UserRow {
  id: number;
  username: string;
  displayName: string;
  email: string | null;
  status: 'active' | 'locked' | 'disabled';
  lockedUntil: string | null;
  mfaRequired: boolean;
  mfaEnrolled: boolean;
  /** When the outstanding MFA setup code stops working; null when there is none. */
  mfaSetupExpires: string | null;
  roles: string[];
  lastLoginAt: string | null;
  passwordChangedAt: string;
  createdAt: string;
}

export interface Role {
  id: number;
  code: string;
  name: string;
  permissions: string[];
}

export interface AlarmReport {
  from: string;
  to: string;
  total: number;
  byPriority: Record<Priority, { count: number; share: number; ackMedianS: number | null; ackP90S: number | null; unacked: number }>;
  perHour: number;
  per10Min: { average: number; peak: number; peakAt: string | null; floodPeriods: number; floodShare: number };
  topRules: { ruleId: number; tag: string | null; message: string; count: number; share: number }[];
  chattering: { ruleId: number; tag: string | null; message: string; bursts: number }[];
  stale: { id: number; tag: string | null; message: string; priority: string; raisedAt: string; openHours: number }[];
  shelved: number;
}

export interface NotificationRoute {
  id: number;
  name: string;
  minPriority: Priority;
  zoneId: number | null;
  zoneCode: string | null;
  roleId: number | null;
  roleCode: string | null;
  userId: number | null;
  username: string | null;
  channel: 'mail' | 'push';
  delayS: number;
  enabled: boolean;
  updatedAt: string;
}

export interface NotificationRecord {
  id: number;
  ts: string;
  channel: string;
  recipient: string;
  userId: number | null;
  routeId: number | null;
  subject: string | null;
  alarmId: number | null;
  status: 'queued' | 'sent' | 'failed';
  attempts: number;
  lastError: string | null;
  sentAt: string | null;
}

export const getRules = () => api<{ rules: RuleRow[] }>('GET', '/alarm-rules');
export const requestRuleChange = (id: number, baseVersion: number, changes: Partial<RuleSpec>, reason: string) =>
  api<ChangeRequest>('PATCH', `/alarm-rules/${id}`, { baseVersion, changes, reason });
export const requestNewRule = (rule: RuleSpec, reason: string) => api<ChangeRequest>('POST', '/alarm-rules', { ...rule, reason });
export const getChangeRequests = (status: string) => api<{ changeRequests: ChangeRequest[] }>('GET', `/change-requests?status=${status}&entity=alarm_rules`);
export const approveChange = (id: number, note?: string) => api<{ changeRequest: ChangeRequest }>('POST', `/change-requests/${id}/approve`, note === undefined || note === '' ? {} : { note });
export const rejectChange = (id: number, note: string) => api<{ changeRequest: ChangeRequest }>('POST', `/change-requests/${id}/reject`, { note });

export const getUsers = () => api<{ users: UserRow[] }>('GET', '/users');
export const getRoles = () => api<{ roles: Role[] }>('GET', '/roles');
export const createUser = (u: { username: string; displayName: string; email?: string; password: string; roles: string[]; mfaRequired: boolean; reason: string }) =>
  api<UserSaved>('POST', '/users', u);
export const updateUser = (id: number, changes: Record<string, unknown>) => api<UserSaved>('PATCH', `/users/${id}`, changes);
/** A saved user. mfaSetupCode is there only when a new one was issued, and is never shown again. */
export type UserSaved = UserRow & { mfaSetupCode?: string };

export const alarmReportUrl = (from: string, to: string, format: 'json' | 'csv') =>
  `/api/v1/reports/alarms?${new URLSearchParams({ from, to, format }).toString()}`;
export const getAlarmReport = (from: string, to: string) => api<AlarmReport>('GET', `/reports/alarms?${new URLSearchParams({ from, to }).toString()}`);

export const getRoutes = () => api<{ routes: NotificationRoute[] }>('GET', '/notification-routes');
export const createRoute = (r: Record<string, unknown>) => api<NotificationRoute>('POST', '/notification-routes', r);
export const updateRoute = (id: number, r: Record<string, unknown>) => api<NotificationRoute>('PATCH', `/notification-routes/${id}`, r);
export const getNotifications = (status?: string) =>
  api<{ notifications: NotificationRecord[]; queued: number; failedLastDay: number }>('GET', `/notifications${status === undefined ? '' : `?status=${status}`}`);

