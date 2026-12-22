import {
  Flag,
  Quality,
  parseIsoUtc,
  validateGatewayBatch,
  type ProcessedSample,
  type QualityCode,
} from '@igpms/shared';
import type { SequenceTracker } from './sequenceTracker.js';

/** Channel configuration that ingest needs, loaded from the channels table. */
export interface ChannelConfig {
  id: number;
  /**
   * Tag of the only source allowed to publish this channel: the gateway tag,
   * or the safety system tag for channels read by the safety poller.
   */
  sourceTag: string;
  rangeMin: number;
  rangeMax: number;
  /** Calibration due time, epoch ms. Null when not tracked. */
  calibrationDue: number | null;
  enabled: boolean;
}

export interface ProcessContext {
  channels: ReadonlyMap<number, ChannelConfig>;
  sequences: SequenceTracker;
  now: number;
  source: 'live' | 'backfill';
  /** Clock offset above which samples become UNCERTAIN (HRS 9.5). */
  clockOffsetLimitMs?: number;
  /** How far ahead of server time a sample may be stamped (SDD 4.2 step 6). */
  futureToleranceMs?: number;
}

export type RejectReason =
  | 'INVALID_BATCH'
  | 'DUPLICATE_BATCH'
  | 'INVALID_SAMPLE'
  | 'UNKNOWN_CHANNEL'
  | 'WRONG_GATEWAY'
  | 'CHANNEL_DISABLED'
  | 'FUTURE_TIMESTAMP';

export interface Reject {
  reason: RejectReason;
  tag?: number;
  detail?: string;
}

export interface ProcessResult {
  samples: ProcessedSample[];
  rejects: Reject[];
}

/**
 * Small negative or positive drift past the range limits is held at the limit.
 * 1.25% of span matches NAMUR NE43, where 3.8 mA is -1.25% of a 4-20 mA span.
 */
export const RANGE_TOLERANCE = 0.0125;

/**
 * Applies the range rule (SDD 4.2 step 4) to a GOOD value.
 * Above rangeMax: held at rangeMax, still GOOD, flagged, so high alarms still fire.
 * Slightly below rangeMin: held at rangeMin, flagged.
 * Further below rangeMin: BAD, raw value kept for the record.
 */
export function applyRange(
  value: number,
  rangeMin: number,
  rangeMax: number,
): { value: number; quality: QualityCode; flags: number } {
  if (value > rangeMax) return { value: rangeMax, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE };
  if (value >= rangeMin) return { value, quality: Quality.GOOD, flags: 0 };
  if (value >= rangeMin - RANGE_TOLERANCE * (rangeMax - rangeMin)) {
    return { value: rangeMin, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE };
  }
  return { value, quality: Quality.BAD, flags: 0 };
}

/** Ingest validation for one gateway batch, in the order of SDD 4.2. */
export function processBatch(raw: unknown, ctx: ProcessContext): ProcessResult {
  const rejects: Reject[] = [];
  const validation = validateGatewayBatch(raw);
  if (!validation.ok) {
    return { samples: [], rejects: [{ reason: 'INVALID_BATCH', detail: validation.errors.join('; ') }] };
  }
  const { batch, sampleErrors } = validation;

  // Step 1: duplicate batches.
  if (ctx.sequences.isDuplicate(batch.gw, batch.seq)) {
    return { samples: [], rejects: [{ reason: 'DUPLICATE_BATCH', detail: `${batch.gw}#${batch.seq}` }] };
  }
  for (const e of sampleErrors) {
    rejects.push(e.tag === undefined ? { reason: 'INVALID_SAMPLE', detail: e.error } : { reason: 'INVALID_SAMPLE', tag: e.tag, detail: e.error });
  }

  const offsetLimit = ctx.clockOffsetLimitMs ?? 500;
  const futureTolerance = ctx.futureToleranceMs ?? 5_000;
  const clockBad = Math.abs(batch.clockOffsetMs ?? 0) > offsetLimit;
  const samples: ProcessedSample[] = [];

  for (const s of batch.samples) {
    // Step 2: unknown channel, or a channel that belongs to another gateway.
    const ch = ctx.channels.get(s.tag);
    if (ch === undefined) {
      rejects.push({ reason: 'UNKNOWN_CHANNEL', tag: s.tag });
      continue;
    }
    if (ch.sourceTag !== batch.gw) {
      rejects.push({ reason: 'WRONG_GATEWAY', tag: s.tag, detail: batch.gw });
      continue;
    }
    if (!ch.enabled) {
      rejects.push({ reason: 'CHANNEL_DISABLED', tag: s.tag });
      continue;
    }

    // Step 6 (checked early so no later step works on a bad timestamp).
    const ts = parseIsoUtc(s.ts) as number;
    if (ts > ctx.now + futureTolerance) {
      rejects.push({ reason: 'FUTURE_TIMESTAMP', tag: s.tag, detail: s.ts });
      continue;
    }

    // Step 3: keep the gateway's state when it is not GOOD.
    let quality: QualityCode = Quality[s.q];
    let value = s.v;
    let flags = 0;

    // Step 4: range check on GOOD values.
    if (quality === Quality.GOOD) {
      const r = applyRange(s.v as number, ch.rangeMin, ch.rangeMax);
      value = r.value;
      quality = r.quality;
      flags |= r.flags;
    }

    // Step 5: overdue calibration or a drifting gateway clock.
    if (quality === Quality.GOOD && (clockBad || (ch.calibrationDue !== null && ch.calibrationDue < ctx.now))) {
      quality = Quality.UNCERTAIN;
    }

    // Step 7: mark backfilled data.
    if (ctx.source === 'backfill') flags |= Flag.BACKFILLED;

    samples.push({ channelId: ch.id, ts, value, quality, flags, recvTs: ctx.now, source: ctx.source });
  }

  return { samples, rejects };
}
