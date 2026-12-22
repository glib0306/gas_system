import { Quality } from '@igpms/shared';
import type { AlarmRule, SampleIn } from './types.js';

/**
 * Condition result: true or false, or null when the sample cannot be
 * evaluated. Null never clears an alarm (SDD 1.2 rule 2, SDD 5.3).
 */
export type Condition = boolean | null;

function required(rule: AlarmRule, field: 'setpoint' | 'deadband' | 'ratePerMin' | 'rateWindowS' | 'qualityMask' | 'discreteValue'): number {
  const v = rule[field];
  if (v === undefined) throw new Error(`alarm rule ${rule.id} (${rule.type}) has no ${field}`);
  return v;
}

/**
 * HIGH and LOW conditions with deadband. Raising uses the setpoint, clearing
 * uses the setpoint moved by the deadband, so a value near the setpoint does
 * not toggle the alarm. Example: HIGH 25 ppm, deadband 2 ppm raises at 25
 * and clears below 23.
 */
export function thresholdCondition(rule: AlarmRule, sample: SampleIn, active: boolean): Condition {
  if (sample.quality !== Quality.GOOD || sample.value === null) return null;
  const sp = required(rule, 'setpoint');
  const db = required(rule, 'deadband');
  const v = sample.value;
  const high = rule.type === 'HIGH' || rule.type === 'HIGH_HIGH';
  if (high) return active ? v > sp - db : v >= sp;
  return active ? v < sp + db : v <= sp;
}

export function qualityCondition(rule: AlarmRule, sample: SampleIn): Condition {
  return (required(rule, 'qualityMask') & (1 << sample.quality)) !== 0;
}

export function discreteCondition(rule: AlarmRule, sample: SampleIn): Condition {
  if (sample.quality !== Quality.GOOD || sample.value === null) return null;
  return sample.value === required(rule, 'discreteValue');
}

/**
 * Rate of rise over a sliding window. Needs GOOD samples covering at least
 * half the window, otherwise the condition is unknown.
 */
export class RateWindow {
  private points: { ts: number; value: number }[] = [];

  constructor(private readonly rule: AlarmRule) {}

  evaluate(sample: SampleIn): Condition {
    if (sample.quality !== Quality.GOOD || sample.value === null) return null;
    const windowMs = required(this.rule, 'rateWindowS') * 1000;
    const threshold = required(this.rule, 'ratePerMin');
    this.points.push({ ts: sample.ts, value: sample.value });
    this.points = this.points.filter((p) => p.ts >= sample.ts - windowMs);
    const first = this.points[0] as { ts: number; value: number };
    const spanMs = sample.ts - first.ts;
    if (spanMs < windowMs / 2) return null;
    const perMin = ((sample.value - first.value) / spanMs) * 60_000;
    return perMin >= threshold;
  }
}
