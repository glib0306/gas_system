import { api } from './api';

/* Maintenance, calibration and bump tests (SDD 7.2, SRS Module 12). */

export interface Task {
  id: number;
  deviceId: number | null;
  deviceTag: string | null;
  taskType: string;
  title: string;
  dueDate: string;
  status: string;
  overdue: boolean;
  assignedTo: { id: number; displayName: string } | null;
  completedAt: string | null;
  completedBy: { id: number; displayName: string } | null;
  notes: string | null;
  certificatePath: string | null;
}

export interface Calibration {
  id: number;
  deviceId: number;
  deviceTag: string;
  channelId: number | null;
  performedAt: string;
  performedBy: string;
  calGas: string;
  calGasConc: number;
  calGasUnit: string;
  calGasLot: string | null;
  calGasExpiry: string | null;
  zeroBefore: number | null;
  zeroAfter: number | null;
  spanBefore: number | null;
  spanAfter: number | null;
  result: string;
  nextDue: string | null;
  source: string;
}

export interface BumpTest {
  id: number;
  deviceId: number;
  deviceTag: string;
  performedAt: string;
  gas: string;
  conc: number;
  unit: string;
  result: string;
  source: string;
}

export interface DeviceDue {
  deviceId: number;
  deviceTag: string;
  calibrationDue: string | null;
  calibrationOverdue: boolean;
  lastCalibration: string | null;
  lastBumpTest: string | null;
  lastBumpResult: string | null;
}

export const TASK_TYPES = ['inspection', 'calibration', 'bump_test', 'repair', 'replacement', 'cleaning', 'other'] as const;

export const getTasks = (status: string) => api<{ tasks: Task[] }>('GET', `/maintenance?status=${status}`);
export const createTask = (t: Record<string, unknown>) => api<Task>('POST', '/maintenance', t);
export const updateTask = (id: number, t: Record<string, unknown>) => api<Task>('PATCH', `/maintenance/${id}`, t);
export const getDeviceDue = () => api<{ today: string; devices: DeviceDue[] }>('GET', '/maintenance/devices');
export const getCalibrations = () => api<{ calibrations: Calibration[] }>('GET', '/calibration?limit=200');
export const recordCalibration = (c: Record<string, unknown>) => api<Calibration & { channelsUpdated: number[] }>('POST', '/calibration', c);
export const getBumpTests = () => api<{ bumpTests: BumpTest[] }>('GET', '/bump-tests?limit=200');
export const recordBumpTest = (b: Record<string, unknown>) => api<BumpTest>('POST', '/bump-tests', b);
