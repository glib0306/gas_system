import { api } from './api';

/* Safety systems and ventilation, read only (SDD 7.2). */

export interface SafetySystem {
  id: number;
  tag: string;
  name: string;
  vendor: string | null;
  model: string | null;
  protocol: string;
  pollMs: number;
  status: string;
  lastSeenAt: string | null;
  stale: boolean;
  devices: number;
  channels: number;
}

export interface VentPoint {
  channelId: number;
  tag: string;
  unit: string | null;
  value: number | null;
  quality: string;
  ts: string | null;
}

export interface Ventilation {
  id: number;
  tag: string;
  name: string;
  zone: { id: number; code: string; name: string };
  designAirflow: number | null;
  designAirflowUnit: string | null;
  status: 'running' | 'stopped' | 'fault' | 'low_airflow' | 'unknown';
  run: VentPoint | null;
  fault: VentPoint | null;
  airflow: VentPoint | null;
  dp: VentPoint | null;
}

/** Words first; the color only repeats them (NFR-017). */
export const VENT_STATUS: Record<Ventilation['status'], { label: string; color: 'success' | 'default' | 'error' | 'warning' }> = {
  running: { label: 'Running', color: 'success' },
  stopped: { label: 'Stopped', color: 'default' },
  fault: { label: 'Fault', color: 'error' },
  low_airflow: { label: 'Low airflow', color: 'warning' },
  unknown: { label: 'Unknown: no current reading', color: 'warning' },
};

export const SAFETY_STATUS: Record<string, string> = { healthy: 'Healthy', degraded: 'Degraded', comm_lost: 'Communication lost', unknown: 'Unknown' };

export const getSafetySystems = () => api<{ time: string; safetySystems: SafetySystem[] }>('GET', '/safety-systems');
export const getVentilation = () => api<{ time: string; ventilation: Ventilation[] }>('GET', '/ventilation');
