import { api } from './api';

/** Report types and the permission each needs on top of report.view. */
export const REPORT_KINDS: { key: string; label: string; extraPerm?: string }[] = [
  { key: 'alarms', label: 'Alarm performance' },
  { key: 'monitoring', label: 'Monitoring and sensor performance' },
  { key: 'incidents', label: 'Incidents' },
  { key: 'calibration', label: 'Calibration and bump tests' },
  { key: 'maintenance', label: 'Maintenance' },
  { key: 'exposure', label: 'Personnel exposure', extraPerm: 'exposure.view' },
];

export type Cell = string | number | boolean | null;

export interface TabularReport {
  type: string;
  title: string;
  from: string;
  to: string;
  generatedAt: string;
  summary: [string, Cell][];
  sections: { title: string; columns: string[]; rows: Cell[][] }[];
  notes: string[];
}

const reportQuery = (from: string, to: string, format?: 'csv') => new URLSearchParams({ from, to, ...(format === undefined ? {} : { format }) }).toString();
export const getReport = (kind: string, from: string, to: string) => api<TabularReport>('GET', `/reports/${kind}?${reportQuery(from, to)}`);
export const reportUrl = (kind: string, from: string, to: string) => `/api/v1/reports/${kind}?${reportQuery(from, to, 'csv')}`;

/** Shows a report cell: ISO times in local time, booleans as yes or no. */
export function cellText(v: Cell): string {
  if (v === null) return '-';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v)) return new Date(v).toLocaleString();
  return String(v);
}

// ------------------------------------------------------------------ roles

export interface Permission {
  code: string;
  description: string | null;
}
export const getPermissions = () => api<{ permissions: Permission[] }>('GET', '/permissions');
export const requestRolePermissions = (roleId: number, permissions: string[], reason: string) =>
  api<{ id: number }>('PUT', `/roles/${roleId}/permissions`, { permissions, reason });

// ---------------------------------------------------------------- backups

export interface BackupRecord {
  id: number;
  kind: 'full' | 'incremental' | 'binlog' | 'restore_test';
  status: 'running' | 'ok' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  sizeBytes: number | null;
  location: string | null;
  sha256: string | null;
  verifiedAt: string | null;
  notes: string | null;
}

export interface BackupState {
  records: BackupRecord[];
  lastFull: BackupRecord | null;
  lastBackup: BackupRecord | null;
  lastRestoreTest: BackupRecord | null;
  backupOverdue: boolean;
  restoreTestOverdue: boolean;
}

export const getBackups = () => api<BackupState>('GET', '/system/backups');
export const recordRestoreTest = (b: { status: 'ok' | 'failed'; startedAt: string; finishedAt: string; backupId?: number; notes: string }) =>
  api<BackupRecord>('POST', '/system/backups/restore-tests', b);

export interface SoftwareUpdate {
  id: number;
  version: string;
  manifestSha256: string;
  installedAt: string;
  hosts: string;
  result: 'installed' | 'rolled_back' | 'failed';
  notes: string | null;
  recordedBy: { id: number; displayName: string };
  recordedAt: string;
}

export const getUpdates = () => api<{ runningVersion: string; updates: SoftwareUpdate[] }>('GET', '/system/updates');
export const recordUpdate = (u: { version: string; manifestSha256: string; installedAt: string; hosts: string; result: string; notes?: string }) =>
  api<SoftwareUpdate>('POST', '/system/updates', u);

export function sizeText(bytes: number | null): string {
  if (bytes === null) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i] as string}`;
}
