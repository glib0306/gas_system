import type { ProcessedSample } from './messages.js';

/** MQTT topics (SDD 3.1). All start with igpms/v1/<site>/. */
export const TOPIC_ROOT = 'igpms/v1';

export function topics(site: string) {
  const base = `${TOPIC_ROOT}/${site}`;
  return {
    gwData: (gw: string) => `${base}/gw/${gw}/data`,
    gwBackfill: (gw: string) => `${base}/gw/${gw}/backfill`,
    gwStatus: (gw: string) => `${base}/gw/${gw}/status`,
    scData: (sc: string) => `${base}/sc/${sc}/data`,
    scStatus: (sc: string) => `${base}/sc/${sc}/status`,
    proc: `${base}/proc`,
    alarm: `${base}/alarm`,
    /** Operator actions for the alarm service (shared/commands.ts). */
    alarmCmd: `${base}/alarm/cmd`,
    /** Reply topic for one client of a request/reply exchange. */
    reply: (clientId: string) => `${base}/reply/${clientId}`,
    ai: `${base}/ai`,
    /** Incident created or changed, from the API instance that changed it to every API instance (SDD 7.4). */
    incident: `${base}/incident`,
    /** Configuration change notices from the API, e.g. {"entity": "alarm_rules"} (SDD 7.3). */
    config: `${base}/config`,
    /** On-premises push notifications, one topic per user name (SRS FR-010). */
    notify: (username: string) => `${base}/notify/${username}`,
    notifyAll: `${base}/notify/+`,
    sys: `${base}/sys`,
    /** Subscriptions used by ingest. */
    ingestSubscriptions: [`${base}/gw/+/data`, `${base}/gw/+/backfill`, `${base}/gw/+/status`, `${base}/sc/+/data`, `${base}/sc/+/status`],
  };
}

export type SourceTopicKind = 'data' | 'backfill' | 'status';

export interface SourceTopic {
  sourceType: 'gw' | 'sc';
  source: string;
  kind: SourceTopicKind;
}

/** Parses igpms/v1/<site>/(gw|sc)/<id>/(data|backfill|status). */
export function parseSourceTopic(site: string, topic: string): SourceTopic | undefined {
  const parts = topic.split('/');
  if (parts.length !== 6 || `${parts[0]}/${parts[1]}` !== TOPIC_ROOT || parts[2] !== site) return undefined;
  const [, , , sourceType, source, kind] = parts as [string, string, string, string, string, string];
  if (sourceType !== 'gw' && sourceType !== 'sc') return undefined;
  if (kind !== 'data' && kind !== 'status' && !(kind === 'backfill' && sourceType === 'gw')) return undefined;
  if (source.length === 0) return undefined;
  return { sourceType, source, kind };
}

/** Retained status message from a gateway or the safety poller. Offline is also the broker Last Will. */
export interface SourceStatus {
  state: 'online' | 'offline';
  clockOffsetMs?: number;
  bufferFillPct?: number;
}

export function parseSourceStatus(x: unknown): SourceStatus | undefined {
  if (typeof x !== 'object' || x === null) return undefined;
  const r = x as Record<string, unknown>;
  if (r.state !== 'online' && r.state !== 'offline') return undefined;
  const out: SourceStatus = { state: r.state };
  if (typeof r.clockOffsetMs === 'number' && Number.isFinite(r.clockOffsetMs)) out.clockOffsetMs = r.clockOffsetMs;
  if (typeof r.bufferFillPct === 'number' && Number.isFinite(r.bufferFillPct)) out.bufferFillPct = r.bufferFillPct;
  return out;
}

/**
 * Processed batch on the proc topic. Only live and synthetic samples are
 * published here. Backfilled samples go to the database only, so old data
 * never drives live alarms or the live display.
 */
export interface ProcBatch {
  /** Source tag (gateway or safety system), or "ingest" for synthetic samples. */
  source: string;
  /** Time the source sent the batch (epoch ms), for latency measurement (SDD 2.3). */
  sent: number;
  /** Time ingest published the batch (epoch ms). */
  tIng: number;
  samples: ProcessedSample[];
}
