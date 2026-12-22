/**
 * Data quality states (SDD 4.1, SRS FR-005). Higher code = more severe.
 * The codes are stored in the database, so they must never be renumbered.
 */
export const Quality = {
  GOOD: 0,
  UNCERTAIN: 1,
  BAD: 2,
  INHIBITED: 3,
  STALE: 4,
  COMM_LOST: 5,
} as const;

export type QualityName = keyof typeof Quality;
export type QualityCode = (typeof Quality)[QualityName];

export const QUALITY_NAMES: readonly QualityName[] = [
  'GOOD',
  'UNCERTAIN',
  'BAD',
  'INHIBITED',
  'STALE',
  'COMM_LOST',
];

/** Flags stored next to the quality state (bit mask). */
export const Flag = {
  BACKFILLED: 1,
  /** The value was held at the range limit. At the top of the range it means "at least this value". */
  CLAMPED_BY_RANGE: 2,
  MANUAL_ENTRY: 4,
} as const;

export function isQualityName(name: unknown): name is QualityName {
  return typeof name === 'string' && (QUALITY_NAMES as readonly string[]).includes(name);
}

export function qualityName(code: QualityCode): QualityName {
  return QUALITY_NAMES[code] as QualityName;
}

/** The more severe of two quality states. Used for aggregates and zone summaries. */
export function worstQuality(a: QualityCode, b: QualityCode): QualityCode {
  return a >= b ? a : b;
}

/**
 * Only GOOD values may be shown as a plain live reading or compared with
 * alarm setpoints (SDD 1.2 rule 2, SDD 4.4).
 */
export function isGood(code: QualityCode): boolean {
  return code === Quality.GOOD;
}
