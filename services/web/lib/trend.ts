/**
 * Trend chart logic (SDD 12.1 channel detail). Plain functions so they can be
 * tested without a browser. Only GOOD and UNCERTAIN readings carry a value, the
 * same rule the aggregation job uses (SDD 6.2), and any span where a reading was
 * not GOOD is shaded, so a doubtful stretch never looks like a good one.
 */
import type { QualityName } from './display.js';

export interface TrendSample {
  /** Start of the sample (raw) or bucket (aggregates), ms since epoch. */
  t: number;
  /** Plotted value: the reading, or the bucket average. Null when no usable value. */
  v: number | null;
  /** Bucket minimum and maximum; equal to v for raw rows. */
  lo: number | null;
  hi: number | null;
  /** Raw quality, or the worst quality in the bucket. */
  quality: QualityName;
  /** For buckets: rows in the bucket and how many were GOOD. */
  samples?: number;
  good?: number;
}

export type HistoryInput =
  | { tier: 'raw'; points: { ts: string; value: number | null; quality: QualityName }[] }
  | { tier: '1m' | '15m'; points: { ts: string; min: number | null; max: number | null; avg: number | null; samples: number; good: number; worstQuality: QualityName }[] };

const USABLE: ReadonlySet<QualityName> = new Set(['GOOD', 'UNCERTAIN']);

export const TIER_STEP_MS = { '1m': 60_000, '15m': 900_000 } as const;

export function toSamples(h: HistoryInput): TrendSample[] {
  if (h.tier === 'raw') {
    return h.points.map((p) => {
      const v = USABLE.has(p.quality) ? p.value : null;
      return { t: Date.parse(p.ts), v, lo: v, hi: v, quality: p.quality };
    });
  }
  return h.points.map((p) => ({ t: Date.parse(p.ts), v: p.avg, lo: p.min, hi: p.max, quality: p.worstQuality, samples: p.samples, good: p.good }));
}

/** Runs of samples with a value. A missing value, or a time gap over maxGapMs, breaks the line. */
export function segments(s: readonly TrendSample[], maxGapMs: number): TrendSample[][] {
  const out: TrendSample[][] = [];
  let cur: TrendSample[] = [];
  let prevT = -Infinity;
  for (const p of s) {
    if (p.v === null || p.t - prevT > maxGapMs) {
      if (cur.length > 0) out.push(cur);
      cur = [];
    }
    if (p.v !== null) cur.push(p);
    prevT = p.t;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export interface Span {
  start: number;
  end: number;
  quality: QualityName;
}

const QUALITY_RANK: Record<QualityName, number> = { GOOD: 0, UNCERTAIN: 1, BAD: 2, INHIBITED: 3, STALE: 4, COMM_LOST: 5 };

/**
 * Time spans where readings were not GOOD. A sample covers the time up to the
 * next one, but at most stepMs (the bucket size, or the stale timeout for raw
 * rows). Neighbouring spans merge and keep the worst quality.
 */
export function badSpans(s: readonly TrendSample[], stepMs: number): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < s.length; i++) {
    const p = s[i] as TrendSample;
    if (p.quality === 'GOOD') continue;
    const next = s[i + 1];
    const end = Math.min(p.t + stepMs, next === undefined ? p.t + stepMs : next.t);
    const last = out[out.length - 1];
    if (last !== undefined && p.t <= last.end) {
      last.end = Math.max(last.end, end);
      if (QUALITY_RANK[p.quality] > QUALITY_RANK[last.quality]) last.quality = p.quality;
    } else {
      out.push({ start: p.t, end, quality: p.quality });
    }
  }
  return out;
}

/** Round tick values covering [min, max], about `count` of them. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!(max > min)) return [min];
  const raw = (max - min) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag) as number;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}

/**
 * Value axis: starts at the range minimum (zero for most gas channels) and
 * reaches past the data and the first setpoint above it, rounded up to a tick,
 * so the reader sees how close the value is to the next alarm without the
 * data being flattened by setpoints far above. Higher setpoints are listed
 * beside the chart instead. Never past the range maximum.
 */
export function yDomain(s: readonly TrendSample[], setpoints: readonly number[], rangeMin: number, rangeMax: number): [number, number] {
  let top = -Infinity;
  for (const p of s) if (p.hi !== null) top = Math.max(top, p.hi);
  const dataTop = Number.isFinite(top) ? top : rangeMin;
  const next = setpoints.filter((sp) => sp >= dataTop).sort((a, b) => a - b)[0];
  for (const sp of setpoints) if (sp <= dataTop || sp === next) top = Math.max(top, sp);
  if (!Number.isFinite(top) || top <= rangeMin) top = rangeMin + (rangeMax - rangeMin) * 0.1;
  top += (top - rangeMin) * 0.08;
  const ticks = niceTicks(rangeMin, top, 5);
  const step = ticks.length > 1 ? (ticks[1] as number) - (ticks[0] as number) : top - rangeMin;
  const last = ticks[ticks.length - 1] as number;
  const rounded = last >= top ? last : last + step;
  return [rangeMin, Math.min(rounded, rangeMax)];
}

/** Index of the sample nearest to t. Samples are sorted by time. -1 when empty. */
export function nearestIndex(s: readonly TrendSample[], t: number): number {
  if (s.length === 0) return -1;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((s[mid] as TrendSample).t < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && t - (s[lo - 1] as TrendSample).t <= (s[lo] as TrendSample).t - t) return lo - 1;
  return lo;
}

/** Time axis ticks at round intervals, about `count` of them, in local time. */
export function timeTicks(from: number, to: number, count = 6): number[] {
  const steps = [60_000, 300_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000, 172_800_000, 604_800_000, 2_592_000_000];
  const span = to - from;
  const step = steps.find((s) => span / s <= count) ?? (steps[steps.length - 1] as number);
  // Align to local midnight-based boundaries so labels read 00:00, 06:00, ...
  const offset = new Date(from).getTimezoneOffset() * 60_000;
  const first = Math.ceil((from - offset) / step) * step + offset;
  const out: number[] = [];
  for (let t = first; t <= to; t += step) out.push(t);
  return out;
}

export const RANGES = [
  { key: '1h', label: '1 hour', ms: 3_600_000 },
  { key: '8h', label: '8 hours', ms: 8 * 3_600_000 },
  { key: '24h', label: '24 hours', ms: 24 * 3_600_000 },
  { key: '7d', label: '7 days', ms: 7 * 86_400_000 },
  { key: '30d', label: '30 days', ms: 30 * 86_400_000 },
  { key: '1y', label: '1 year', ms: 365 * 86_400_000 },
] as const;
