import { api } from './api';
import type { FaultBand, ResourceDef, SiteRow } from './siteDefs';

export * from './siteDefs';

export const listResource = (def: ResourceDef) => api<Record<string, SiteRow[]>>('GET', def.list).then((r) => r[def.key] ?? []);
export const saveResource = (def: ResourceDef, id: number | null, body: Record<string, unknown>) =>
  id === null ? api<SiteRow>('POST', def.path, body) : api<SiteRow>('PATCH', `${def.path}/${id}`, body);

export const getFaultBands = (channelId: number) => api<{ channelId: number; tag: string; bands: FaultBand[] }>('GET', `/channels/${channelId}/fault-bands`);
export const requestFaultBands = (channelId: number, bands: FaultBand[], reason: string) => api<{ id: number }>('PUT', `/channels/${channelId}/fault-bands`, { bands, reason });
