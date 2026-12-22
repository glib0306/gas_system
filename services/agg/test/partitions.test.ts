import { describe, expect, it } from '@jest/globals';
import { PARTITION_SPECS, addUnits, parseBound, partitionName, planPartitions, retentionCutoff, startOfUnit, type PartitionSpec } from '../src/partitions.js';

// Test times, all UTC.
const U = (s: string) => Date.parse(`${s}Z`);
const spec = (table: string) => PARTITION_SPECS.find((s) => s.table === table) as PartitionSpec;
const initial = [
  { name: 'p_hist', lessThan: U('2027-01-01T00:00:00') },
  { name: 'p_future', lessThan: null },
];

describe('partition helpers', () => {
  it('aligns and steps days and months in UTC', () => {
    expect(startOfUnit(U('2027-03-15T13:45:00'), 'day')).toBe(U('2027-03-15T00:00:00'));
    expect(startOfUnit(U('2027-03-15T13:45:00'), 'month')).toBe(U('2027-03-01T00:00:00'));
    expect(addUnits(U('2027-12-01T00:00:00'), 'month', 1)).toBe(U('2028-01-01T00:00:00'));
    expect(addUnits(U('2027-03-01T00:00:00'), 'month', -12)).toBe(U('2026-03-01T00:00:00'));
    expect(addUnits(U('2027-02-28T00:00:00'), 'day', 1)).toBe(U('2027-03-01T00:00:00'));
  });

  it('names partitions by the start of their range', () => {
    expect(partitionName(U('2027-01-05T00:00:00'), 'day')).toBe('p20270105');
    expect(partitionName(U('2027-01-01T00:00:00'), 'month')).toBe('p202701');
  });

  it('parses bounds from information_schema', () => {
    expect(parseBound("'2027-01-01 00:00:00'")).toBe(U('2027-01-01T00:00:00'));
    expect(parseBound('MAXVALUE')).toBeNull();
    expect(() => parseBound("'junk'")).toThrow('unexpected partition bound');
  });

  it('computes retention cutoffs in days or calendar months', () => {
    expect(retentionCutoff(U('2027-03-31T00:00:00'), { days: 30 })).toBe(U('2027-03-01T00:00:00'));
    expect(retentionCutoff(U('2032-01-15T00:00:00'), { months: 60 })).toBe(U('2027-01-15T00:00:00'));
  });
});

describe('planPartitions', () => {
  it('creates nothing while the existing range already covers the days ahead', () => {
    expect(planPartitions(spec('readings_raw'), initial, U('2026-12-19T08:00:00'))).toEqual({ create: [], drop: [] });
  });

  it('adds daily raw partitions up to 7 days ahead, starting at the highest bound', () => {
    const plan = planPartitions(spec('readings_raw'), initial, U('2026-12-28T08:00:00'));
    // Covers today and the next 7 days: 28 December to 4 January.
    expect(plan.create.map((p) => p.name)).toEqual(['p20270101', 'p20270102', 'p20270103', 'p20270104']);
    expect(plan.create[plan.create.length - 1]?.lessThan).toBe(U('2027-01-05T00:00:00'));
    expect(plan.drop).toEqual([]);
  });

  it('adds monthly partitions for the aggregate tables', () => {
    const plan = planPartitions(spec('readings_1m'), initial, U('2026-12-19T08:00:00'));
    expect(plan.create).toEqual([
      { name: 'p202701', lessThan: U('2027-02-01T00:00:00') },
      { name: 'p202702', lessThan: U('2027-03-01T00:00:00') },
    ]);
  });

  it('fills an unaligned bound with a short partition first', () => {
    const plan = planPartitions(spec('readings_raw'), [{ name: 'p_hist', lessThan: U('2027-01-01T12:00:00') }, { name: 'p_future', lessThan: null }], U('2026-12-28T00:00:00'));
    expect(plan.create[0]).toEqual({ name: 'p20270101', lessThan: U('2027-01-02T00:00:00') });
    expect(plan.create[1]?.name).toBe('p20270102');
  });

  it('keeps names unique when a short partition takes the usual name', () => {
    const parts = [{ name: 'p20270101', lessThan: U('2027-01-01T12:00:00') }, { name: 'p_future', lessThan: null }];
    expect(planPartitions(spec('readings_raw'), parts, U('2026-12-28T00:00:00')).create[0]?.name).toBe('p20270101_1798804800000');
  });

  it('starts at the current unit when no bounded partition exists', () => {
    const plan = planPartitions(spec('readings_event'), [{ name: 'p_future', lessThan: null }], U('2027-05-10T00:00:00'));
    expect(plan.create.map((p) => p.name)).toEqual(['p202705', 'p202706', 'p202707']);
  });

  it('drops only partitions entirely past retention, oldest first', () => {
    const parts = [
      { name: 'p_hist', lessThan: U('2027-01-01T00:00:00') },
      { name: 'p20270101', lessThan: U('2027-01-02T00:00:00') },
      { name: 'p20270102', lessThan: U('2027-01-03T00:00:00') },
      { name: 'p_future', lessThan: null },
    ];
    const plan = planPartitions(spec('readings_raw'), parts, U('2027-02-01T00:00:00'));
    expect(plan.drop.map((p) => p.name)).toEqual(['p_hist', 'p20270101']);
  });

  it('never drops event data', () => {
    expect(planPartitions(spec('readings_event'), initial, U('2040-01-01T00:00:00')).drop).toEqual([]);
  });

  it('limits how many partitions one run creates', () => {
    expect(planPartitions(spec('readings_raw'), initial, U('2030-01-01T00:00:00'), 10).create).toHaveLength(10);
  });
});
