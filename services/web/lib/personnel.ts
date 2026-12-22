import { api } from './api';

/* Workers, training and exposure (SRS FR-013). */

export interface Worker {
  id: number;
  employeeNo: string;
  fullName: string;
  facilityId: number;
  facilityCode: string;
  status: string;
  trainingExpired: number;
  nextTrainingExpiry: string | null;
  badgeId?: string | null;
  userId?: number | null;
}

export interface Training {
  id: number;
  workerId: number;
  course: string;
  completedOn: string;
  expiresOn: string | null;
  expired: boolean;
  certificatePath: string | null;
}

export interface ExposureResult {
  id: number;
  workerId: number;
  workerName: string;
  employeeNo: string;
  gasCode: string;
  periodStart: string;
  periodEnd: string;
  twa8: number | null;
  stel15Max: number | null;
  unit: string;
  limit: { id: number; type: string; value: number; source: string; version: string };
  method: string;
  dataSource: string;
  exceeded: boolean;
  detail: { minutesInPeriod: number; minutesInZones: number; minutesWithoutData: number; peak: number | null; exceededLimits: string[]; limits: { type: string; value: number; unit: string }[] } | null;
}

export interface ExposureLimit {
  id: number;
  gasCode: string;
  limitType: string;
  value: number;
  unit: string;
  source: string;
  sourceVersion: string;
  jurisdiction: string;
}

/** How much of the time in zones had a reading; under 90 % the estimate is shown as incomplete. */
export function coverageText(d: ExposureResult['detail']): { text: string; complete: boolean } {
  if (d === null) return { text: '', complete: true };
  const seen = d.minutesInZones - d.minutesWithoutData;
  const share = d.minutesInZones === 0 ? 0 : seen / d.minutesInZones;
  return { text: `${seen} of ${d.minutesInZones} minutes in monitored zones had a reading`, complete: share >= 0.9 };
}

export const getWorkers = (status = 'active') => api<{ workers: Worker[] }>('GET', `/workers?status=${status}`);
export const getWorker = (id: number) => api<Worker & { training: Training[] }>('GET', `/workers/${id}`);
export const saveWorker = (id: number | null, w: Record<string, unknown>) => (id === null ? api<Worker>('POST', '/workers', w) : api<Worker>('PATCH', `/workers/${id}`, w));
export const addTraining = (workerId: number, t: Record<string, unknown>) => api<Training>('POST', `/workers/${workerId}/training`, t);
export const getExposure = (q = '') => api<{ results: ExposureResult[] }>('GET', `/exposure${q}`);
export const calculateExposure = (b: { date: string; limitSource: string }) => api<{ results: unknown[] }>('POST', '/exposure/calculate', b);
export const getLimits = () => api<{ exposureLimits: ExposureLimit[] }>('GET', '/exposure-limits');
export const addLimit = (l: Record<string, unknown>) => api<ExposureLimit>('POST', '/exposure-limits', l);
