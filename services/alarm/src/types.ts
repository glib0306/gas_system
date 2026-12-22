import type { QualityCode } from '@igpms/shared';

export type RuleType = 'HIGH' | 'HIGH_HIGH' | 'LOW' | 'LOW_LOW' | 'RATE' | 'QUALITY' | 'DISCRETE';
export type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/** One row of alarm_rules (SDD 5.2). Optional fields are required by some rule types only. */
export interface AlarmRule {
  id: number;
  version: number;
  channelId: number;
  type: RuleType;
  priority: Priority;
  latching: boolean;
  onDelayMs: number;
  offDelayMs: number;
  setpoint?: number;
  deadband?: number;
  ratePerMin?: number;
  rateWindowS?: number;
  /** Bit n set = quality code n raises the alarm. */
  qualityMask?: number;
  discreteValue?: number;
}

export interface SampleIn {
  ts: number;
  value: number | null;
  quality: QualityCode;
}

export type AlarmState =
  | 'NORMAL'
  | 'UNACK_ACTIVE'
  | 'ACK_ACTIVE'
  | 'UNACK_RTN'
  | 'LATCHED'
  | 'SHELVED'
  | 'OUT_OF_SERVICE';

export type TransitionCause =
  | 'condition'
  | 'ack'
  | 'reset'
  | 'shelve'
  | 'unshelve'
  | 'shelf_expired'
  | 'out_of_service'
  | 'return_to_service';

/** One row for alarm_events (SDD 5.5). */
export interface Transition {
  ruleId: number;
  from: AlarmState;
  to: AlarmState;
  ts: number;
  cause: TransitionCause;
  value: number | null;
  userId?: number;
  comment?: string;
}
