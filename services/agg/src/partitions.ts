/**
 * Partition planning for the readings tables (SDD 6.4). Pure functions, so
 * the rules can be tested without a database.
 */

export type PartitionUnit = 'day' | 'month';

export interface PartitionSpec {
  table: string;
  unit: PartitionUnit;
  /** Partitions to keep ready ahead of now, in units. */
  ahead: number;
  /** Retention, or null to keep forever. A partition is dropped once all of it is older. */
  retention: { days: number } | { months: number } | null;
}

/** Retention tiers from SRS 7.2 and decision D-07. */
export const PARTITION_SPECS: readonly PartitionSpec[] = [
  { table: 'readings_raw', unit: 'day', ahead: 7, retention: { days: 30 } },
  { table: 'readings_event', unit: 'month', ahead: 2, retention: null },
  { table: 'readings_1m', unit: 'month', ahead: 2, retention: { months: 12 } },
  { table: 'readings_15m', unit: 'month', ahead: 2, retention: { months: 60 } },
];

export interface ExistingPartition {
  name: string;
  /** Upper bound (exclusive) in epoch ms, or null for MAXVALUE. */
  lessThan: number | null;
}

export interface PartitionPlan {
  create: { name: string; lessThan: number }[];
  /** Candidates whose whole range is past retention, oldest first. */
  drop: ExistingPartition[];
}

const DAY = 86_400_000;

export function startOfUnit(t: number, unit: PartitionUnit): number {
  if (unit === 'day') return Math.floor(t / DAY) * DAY;
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function addUnits(t: number, unit: PartitionUnit, n: number): number {
  if (unit === 'day') return t + n * DAY;
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** Partition name from the start of its range: p20270105 or p202701. */
export function partitionName(start: number, unit: PartitionUnit): string {
  const iso = new Date(start).toISOString();
  return `p${iso.slice(0, 4)}${iso.slice(5, 7)}${unit === 'day' ? iso.slice(8, 10) : ''}`;
}

export function retentionCutoff(now: number, retention: NonNullable<PartitionSpec['retention']>): number {
  return 'days' in retention ? now - retention.days * DAY : addUnits(now, 'month', -retention.months);
}

/** Parses PARTITION_DESCRIPTION for RANGE COLUMNS on a DATETIME: "'2027-01-01 00:00:00'" or "MAXVALUE". */
export function parseBound(desc: string): number | null {
  if (desc === 'MAXVALUE') return null;
  const s = desc.replace(/^'|'$/g, '');
  const t = Date.parse(`${s.replace(' ', 'T')}Z`);
  if (Number.isNaN(t)) throw new Error(`unexpected partition bound ${desc}`);
  return t;
}

export function planPartitions(spec: PartitionSpec, existing: readonly ExistingPartition[], now: number, maxCreate = 400): PartitionPlan {
  const finite = existing.filter((p) => p.lessThan !== null) as { name: string; lessThan: number }[];
  const target = addUnits(startOfUnit(now, spec.unit), spec.unit, spec.ahead + 1);
  const names = new Set(existing.map((p) => p.name));
  const create: PartitionPlan['create'] = [];
  let b = finite.length === 0 ? startOfUnit(now, spec.unit) : Math.max(...finite.map((p) => p.lessThan));
  while (b < target && create.length < maxCreate) {
    const start = startOfUnit(b, spec.unit);
    const next = addUnits(start, spec.unit, 1);
    // An unaligned bound gets a short partition up to the next aligned one.
    const name = partitionName(b, spec.unit);
    create.push({ name: names.has(name) ? `${name}_${b}` : name, lessThan: next });
    b = next;
  }
  const drop =
    spec.retention === null
      ? []
      : finite.filter((p) => p.lessThan <= retentionCutoff(now, spec.retention as NonNullable<PartitionSpec['retention']>)).sort((x, y) => x.lessThan - y.lessThan);
  return { create, drop };
}
