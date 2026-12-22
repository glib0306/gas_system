/*
 * Worker exposure, zone estimate method (SRS FR-013 item 4). Method name
 * stored with each result: EXPOSURE_METHOD.
 *
 * 1. The period is split into whole minutes.
 * 2. For each minute the worker's badge presence says which zone they were in.
 *    If presence records overlap, the higher concentration counts.
 * 3. The concentration for that minute is the highest 1-minute average of
 *    the zone's detectors for the gas, in the unit of the limit, using only
 *    minutes with at least one GOOD or UNCERTAIN sample.
 * 4. A minute outside every monitored zone counts as zero, and so does a
 *    minute in a zone with no usable reading. Both are counted and reported,
 *    so the reader can judge how complete the estimate is.
 * 5. TWA8 is the sum of minute concentrations divided by 480 minutes (the
 *    8-hour reference period, whatever the shift length).
 * 6. STEL15 is the highest mean over any 15 consecutive minutes.
 * 7. The ceiling check uses the highest 1-minute maximum in a zone the worker
 *    was in.
 *
 * This is an estimate from fixed detectors, not a personal sample. Portable
 * detector results, when imported, are the better source.
 */

export const EXPOSURE_METHOD = 'zone_estimate_v1';
const MIN = 60_000;

export interface PresenceSpan {
  zoneId: number;
  from: number;
  /** null while the worker is still in the zone: counts to the end of the period. */
  to: number | null;
}

/** Zone readings for one gas: zone -> minute start (ms) -> highest avg and max of its detectors. */
export type ZoneMinutes = Map<number, Map<number, { avg: number; max: number }>>;

export interface ExposureLimitSet {
  TWA8?: number;
  STEL15?: number;
  CEILING?: number;
}

export interface ExposureEstimate {
  twa8: number;
  stel15Max: number;
  peak: number | null;
  minutesInPeriod: number;
  minutesInZones: number;
  minutesWithoutData: number;
  exceeded: boolean;
  exceededLimits: string[];
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;

export function estimateExposure(presence: PresenceSpan[], readings: ZoneMinutes, start: number, end: number, limits: ExposureLimitSet): ExposureEstimate {
  const first = Math.ceil(start / MIN) * MIN;
  const minutes: number[] = [];
  let inZones = 0;
  let noData = 0;
  let peak: number | null = null;
  for (let m = first; m + MIN <= end; m += MIN) {
    let conc = 0;
    let present = false;
    let seen = false;
    for (const p of presence) {
      if (p.from > m || (p.to !== null && p.to <= m)) continue;
      present = true;
      const r = readings.get(p.zoneId)?.get(m);
      if (r === undefined) continue;
      seen = true;
      conc = Math.max(conc, r.avg);
      peak = peak === null ? r.max : Math.max(peak, r.max);
    }
    if (present) inZones += 1;
    if (present && !seen) noData += 1;
    minutes.push(conc);
  }
  const twa8 = minutes.reduce((a, b) => a + b, 0) / 480;
  let stel = 0;
  let window = 0;
  for (let i = 0; i < minutes.length; i++) {
    window += minutes[i] as number;
    if (i >= 15) window -= minutes[i - 15] as number;
    if (i >= 14) stel = Math.max(stel, window / 15);
  }
  // A period shorter than 15 minutes still has a short-term value: its mean over 15 minutes.
  if (minutes.length < 15) stel = minutes.reduce((a, b) => a + b, 0) / 15;
  const exceededLimits: string[] = [];
  if (limits.TWA8 !== undefined && twa8 > limits.TWA8) exceededLimits.push('TWA8');
  if (limits.STEL15 !== undefined && stel > limits.STEL15) exceededLimits.push('STEL15');
  if (limits.CEILING !== undefined && peak !== null && peak > limits.CEILING) exceededLimits.push('CEILING');
  return {
    twa8: round(twa8),
    stel15Max: round(stel),
    peak: peak === null ? null : round(peak),
    minutesInPeriod: minutes.length,
    minutesInZones: inZones,
    minutesWithoutData: noData,
    exceeded: exceededLimits.length > 0,
    exceededLimits,
  };
}
