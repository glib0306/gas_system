/* Alarm rule types and helpers with no browser dependencies, so they are unit-tested under Node. */

export const RULE_TYPES = ['HIGH', 'HIGH_HIGH', 'LOW', 'LOW_LOW', 'RATE', 'QUALITY', 'DISCRETE'] as const;
export const PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
export type RuleType = (typeof RULE_TYPES)[number];
export type Priority = (typeof PRIORITIES)[number];

export interface RuleSpec {
  channelId: number;
  type: RuleType;
  priority: Priority;
  setpoint: number | null;
  deadband: number | null;
  ratePerMin: number | null;
  rateWindowS: number | null;
  qualityMask: number | null;
  discreteValue: number | null;
  onDelayMs: number;
  offDelayMs: number;
  latching: boolean;
  message: string;
  operatorAction: string;
  cause: string | null;
  consequence: string | null;
  responseTimeS: number | null;
  enabled: boolean;
}

/** Plain words for rule settings, shared by the rule list and the change view. */
export function ruleSummary(r: Pick<RuleSpec, 'type' | 'setpoint' | 'deadband' | 'ratePerMin' | 'rateWindowS' | 'qualityMask' | 'discreteValue'>, unit = ''): string {
  const u = unit === '' ? '' : ` ${unit}`;
  switch (r.type) {
    case 'HIGH':
    case 'HIGH_HIGH':
      return `at or above ${r.setpoint}${u}, clears below ${(r.setpoint ?? 0) - (r.deadband ?? 0)}${u}`;
    case 'LOW':
    case 'LOW_LOW':
      return `at or below ${r.setpoint}${u}, clears above ${(r.setpoint ?? 0) + (r.deadband ?? 0)}${u}`;
    case 'RATE':
      return `rises ${r.ratePerMin}${u} per minute over ${r.rateWindowS} s`;
    case 'QUALITY':
      return `quality mask ${r.qualityMask}`;
    case 'DISCRETE':
      return `value equals ${r.discreteValue}`;
  }
}

/** The fields that differ between two rule versions, for review before approval. */
export function ruleDiff(before: RuleSpec | undefined, after: RuleSpec): { field: keyof RuleSpec; before: unknown; after: unknown }[] {
  const keys = Object.keys(after) as (keyof RuleSpec)[];
  return keys.filter((k) => before === undefined || before[k] !== after[k]).map((k) => ({ field: k, before: before?.[k], after: after[k] }));
}
