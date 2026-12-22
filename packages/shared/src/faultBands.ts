import { Flag, Quality, type QualityCode } from './quality.js';

/**
 * 4-20 mA fault and inhibit handling (HRS 8.1.1, SDD 3.2).
 *
 * A current outside the valid band is never turned into a valid low reading.
 * Classification order:
 *   1. Special bands (fault, inhibit, maintenance, beam_block), both ends inclusive.
 *      If special bands overlap, the first one in SPECIAL_ORDER wins.
 *   2. The valid band, both ends inclusive.
 *   3. Configured under_range and over_range bands.
 *   4. Anything else is treated as FAULT.
 */

export type BandName =
  | 'valid'
  | 'under_range'
  | 'over_range'
  | 'fault'
  | 'inhibit'
  | 'maintenance'
  | 'beam_block';

export interface FaultBand {
  band: BandName;
  maLow: number;
  maHigh: number;
}

export type AnalogState =
  | 'VALID'
  | 'UNDER_RANGE'
  | 'OVER_RANGE'
  | 'FAULT'
  | 'INHIBIT'
  | 'MAINTENANCE'
  | 'BEAM_BLOCK';

/** NAMUR NE43 defaults, used when the detector datasheet gives no values. */
export const NAMUR_NE43: readonly FaultBand[] = [
  { band: 'fault', maLow: 0, maHigh: 3.6 },
  { band: 'under_range', maLow: 3.6, maHigh: 3.8 },
  { band: 'valid', maLow: 3.8, maHigh: 20.5 },
  { band: 'over_range', maLow: 20.5, maHigh: 21.0 },
  { band: 'fault', maLow: 21.0, maHigh: 25 },
];

const SPECIAL_ORDER: readonly BandName[] = ['fault', 'inhibit', 'maintenance', 'beam_block'];

const SPECIAL_STATE: Record<string, AnalogState> = {
  fault: 'FAULT',
  inhibit: 'INHIBIT',
  maintenance: 'MAINTENANCE',
  beam_block: 'BEAM_BLOCK',
};

function within(mA: number, b: FaultBand): boolean {
  return mA >= b.maLow && mA <= b.maHigh;
}

/** Returns configuration errors. An empty list means the bands can be used. */
export function validateBands(bands: readonly FaultBand[]): string[] {
  const errors: string[] = [];
  for (const b of bands) {
    if (!(Number.isFinite(b.maLow) && Number.isFinite(b.maHigh)) || b.maHigh <= b.maLow) {
      errors.push(`band ${b.band}: maHigh must be greater than maLow`);
    }
  }
  const valid = bands.filter((b) => b.band === 'valid');
  if (valid.length !== 1) {
    errors.push(`exactly one valid band is required, found ${valid.length}`);
    return errors;
  }
  const v = valid[0] as FaultBand;
  if (v.maLow > 4 || v.maHigh < 20) {
    errors.push('valid band must include 4 mA to 20 mA');
  }
  for (const b of bands) {
    if (SPECIAL_ORDER.includes(b.band) && b.maLow < 20 && b.maHigh > 4) {
      errors.push(`band ${b.band} ${b.maLow}-${b.maHigh} mA overlaps the 4-20 mA measuring range`);
    }
  }
  return errors;
}

export function classifyCurrent(mA: number, bands: readonly FaultBand[] = NAMUR_NE43): AnalogState {
  if (!Number.isFinite(mA)) return 'FAULT';
  for (const name of SPECIAL_ORDER) {
    if (bands.some((b) => b.band === name && within(mA, b))) return SPECIAL_STATE[name] as AnalogState;
  }
  if (bands.some((b) => b.band === 'valid' && within(mA, b))) return 'VALID';
  if (bands.some((b) => b.band === 'under_range' && within(mA, b))) return 'UNDER_RANGE';
  if (bands.some((b) => b.band === 'over_range' && within(mA, b))) return 'OVER_RANGE';
  return 'FAULT';
}

export interface AnalogResult {
  state: AnalogState;
  value: number | null;
  quality: QualityCode;
  flags: number;
}

/**
 * Converts a loop current to an engineering value.
 *
 * Over-range is kept as a GOOD reading held at rangeMax with CLAMPED_BY_RANGE,
 * meaning "at least rangeMax". A gas detector above its range is reporting a
 * high concentration, and marking it BAD would stop high alarms from being
 * evaluated (SDD 4.2 step 4).
 */
export function convertCurrent(
  mA: number,
  rangeMin: number,
  rangeMax: number,
  bands: readonly FaultBand[] = NAMUR_NE43,
): AnalogResult {
  const state = classifyCurrent(mA, bands);
  switch (state) {
    case 'VALID': {
      if (mA < 4) return { state, value: rangeMin, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE };
      if (mA > 20) return { state, value: rangeMax, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE };
      const value = rangeMin + ((mA - 4) / 16) * (rangeMax - rangeMin);
      return { state, value, quality: Quality.GOOD, flags: 0 };
    }
    case 'OVER_RANGE':
      return { state, value: rangeMax, quality: Quality.GOOD, flags: Flag.CLAMPED_BY_RANGE };
    case 'INHIBIT':
    case 'MAINTENANCE':
      return { state, value: null, quality: Quality.INHIBITED, flags: 0 };
    case 'UNDER_RANGE':
    case 'FAULT':
    case 'BEAM_BLOCK':
      return { state, value: null, quality: Quality.BAD, flags: 0 };
  }
}
