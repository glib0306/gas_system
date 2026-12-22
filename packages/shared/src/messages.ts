import { isQualityName, type QualityCode, type QualityName } from './quality.js';

/** Gateway sample batch, MQTT topic igpms/v1/<site>/gw/<gatewayId>/data (SDD 3.2). */
export interface GatewaySample {
  /** Numeric channel ID from the database. */
  tag: number;
  /** Measurement time, ISO 8601 with Z or an offset. */
  ts: string;
  v: number | null;
  q: QualityName;
  mA?: number;
  state?: string;
}

export interface GatewayBatch {
  gw: string;
  seq: number;
  sent: string;
  clockOffsetMs?: number;
  samples: GatewaySample[];
}

/** A sample after ingest processing. Times are epoch milliseconds, UTC. */
export interface ProcessedSample {
  channelId: number;
  ts: number;
  value: number | null;
  quality: QualityCode;
  flags: number;
  recvTs: number;
  source: 'live' | 'backfill' | 'synthetic';
}

export const MAX_SAMPLES_PER_BATCH = 10_000;

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/** Parses an ISO 8601 time that carries a zone. Returns epoch ms, or undefined. */
export function parseIsoUtc(s: unknown): number | undefined {
  if (typeof s !== 'string' || !ISO_UTC.test(s)) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
}

export interface SampleError {
  index: number;
  tag?: number;
  error: string;
}

export type BatchValidation =
  | { ok: true; batch: GatewayBatch; sampleErrors: SampleError[] }
  | { ok: false; errors: string[] };

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function sampleError(s: Record<string, unknown>): string | undefined {
  if (!Number.isSafeInteger(s.tag) || (s.tag as number) <= 0) return 'tag must be a positive integer';
  if (parseIsoUtc(s.ts) === undefined) return 'ts must be ISO 8601 with a zone';
  if (!isQualityName(s.q)) return 'q is not a known quality state';
  if (s.v !== null && !(typeof s.v === 'number' && Number.isFinite(s.v))) return 'v must be a finite number or null';
  if (s.q === 'GOOD' && s.v === null) return 'GOOD sample has no value';
  if (s.mA !== undefined && !(typeof s.mA === 'number' && Number.isFinite(s.mA))) return 'mA must be a finite number';
  if (s.state !== undefined && typeof s.state !== 'string') return 'state must be a string';
  return undefined;
}

/**
 * Validates a decoded gateway batch. Batch-level problems reject the whole
 * batch. A bad sample is dropped and reported, and the rest of the batch is kept.
 */
export function validateGatewayBatch(x: unknown): BatchValidation {
  if (!isRecord(x)) return { ok: false, errors: ['batch must be an object'] };
  const errors: string[] = [];
  if (typeof x.gw !== 'string' || x.gw.length === 0 || x.gw.length > 40) errors.push('gw must be 1-40 characters');
  if (!Number.isSafeInteger(x.seq) || (x.seq as number) < 0) errors.push('seq must be a non-negative integer');
  if (parseIsoUtc(x.sent) === undefined) errors.push('sent must be ISO 8601 with a zone');
  if (x.clockOffsetMs !== undefined && !(typeof x.clockOffsetMs === 'number' && Number.isFinite(x.clockOffsetMs))) {
    errors.push('clockOffsetMs must be a finite number');
  }
  if (!Array.isArray(x.samples)) errors.push('samples must be an array');
  else if (x.samples.length > MAX_SAMPLES_PER_BATCH) errors.push(`samples exceeds ${MAX_SAMPLES_PER_BATCH}`);
  if (errors.length > 0) return { ok: false, errors };

  const samples: GatewaySample[] = [];
  const sampleErrors: SampleError[] = [];
  (x.samples as unknown[]).forEach((s, index) => {
    if (!isRecord(s)) {
      sampleErrors.push({ index, error: 'sample must be an object' });
      return;
    }
    const err = sampleError(s);
    if (err !== undefined) {
      sampleErrors.push(Number.isSafeInteger(s.tag) ? { index, tag: s.tag as number, error: err } : { index, error: err });
      return;
    }
    samples.push(s as unknown as GatewaySample);
  });

  const batch: GatewayBatch = {
    gw: x.gw as string,
    seq: x.seq as number,
    sent: x.sent as string,
    samples,
  };
  if (x.clockOffsetMs !== undefined) batch.clockOffsetMs = x.clockOffsetMs as number;
  return { ok: true, batch, sampleErrors };
}
