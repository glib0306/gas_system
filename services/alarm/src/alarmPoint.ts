import {
  RateWindow,
  discreteCondition,
  qualityCondition,
  thresholdCondition,
  type Condition,
} from './conditions.js';
import type { AlarmRule, AlarmState, SampleIn, Transition, TransitionCause } from './types.js';

export const MAX_SHELVE_MS = 12 * 60 * 60 * 1000;

export interface AlarmSnapshot {
  state: AlarmState;
  conditionActive: boolean;
  suppressedFrom: AlarmState | null;
  shelvedUntil: number | null;
}

export type AlarmErrorCode =
  | 'NOT_ACKABLE'
  | 'NOT_RESETTABLE'
  | 'CRITICAL_NOT_SHELVABLE'
  | 'ALREADY_SUPPRESSED'
  | 'BAD_SHELVE_EXPIRY'
  | 'REASON_REQUIRED'
  | 'NOT_SHELVED'
  | 'CHANGE_REQUEST_REQUIRED'
  | 'NOT_OUT_OF_SERVICE';

export class AlarmError extends Error {
  constructor(
    readonly code: AlarmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AlarmError';
  }
}

/**
 * One alarm rule and its ISA-18.2 state (SDD 5.3).
 *
 *   NORMAL       --true-->  UNACK_ACTIVE
 *   UNACK_ACTIVE --ack-->   ACK_ACTIVE
 *   UNACK_ACTIVE --false--> UNACK_RTN
 *   UNACK_RTN    --true-->  UNACK_ACTIVE
 *   UNACK_RTN    --ack-->   NORMAL, or LATCHED for latching rules
 *   ACK_ACTIVE   --false--> NORMAL, or LATCHED for latching rules
 *   LATCHED      --true-->  UNACK_ACTIVE
 *   LATCHED      --reset--> NORMAL
 *   any          --shelve-->         SHELVED (not CRITICAL)
 *   any          --out_of_service--> OUT_OF_SERVICE (needs a change request)
 *
 * The condition is still tracked while SHELVED or OUT_OF_SERVICE, so the
 * alarm comes back in the right state.
 *
 * Delays: the condition must hold for onDelayMs before the alarm raises and
 * be false for offDelayMs before it clears. A sample that cannot be evaluated
 * (not GOOD) cancels a pending clear, and leaves a pending raise running, so
 * a detector fault never clears an alarm and never hides one that was about
 * to raise.
 */
export class AlarmPoint {
  private _state: AlarmState = 'NORMAL';
  private active = false;
  private pendingOn: number | null = null;
  private pendingOff: number | null = null;
  private lastValue: number | null = null;
  private suppressedFrom: AlarmState = 'NORMAL';
  private shelvedUntil = 0;
  private readonly rate: RateWindow | null;

  constructor(readonly rule: AlarmRule) {
    this.rate = rule.type === 'RATE' ? new RateWindow(rule) : null;
  }

  get state(): AlarmState {
    return this._state;
  }

  /** True when the debounced alarm condition is present. */
  get conditionActive(): boolean {
    return this.active;
  }

  /** State saved with the open alarm row (migration 002). Pending delays are not saved. */
  snapshot(): AlarmSnapshot {
    return {
      state: this._state,
      conditionActive: this.active,
      suppressedFrom: this._state === 'SHELVED' || this._state === 'OUT_OF_SERVICE' ? this.suppressedFrom : null,
      shelvedUntil: this._state === 'SHELVED' ? this.shelvedUntil : null,
    };
  }

  /** Rebuilds an alarm point after a service restart. */
  static restore(rule: AlarmRule, snap: AlarmSnapshot): AlarmPoint {
    const p = new AlarmPoint(rule);
    p._state = snap.state;
    p.active = snap.conditionActive;
    p.suppressedFrom = snap.suppressedFrom ?? 'NORMAL';
    p.shelvedUntil = snap.shelvedUntil ?? 0;
    return p;
  }

  evaluate(sample: SampleIn): Transition[] {
    if (sample.value !== null) this.lastValue = sample.value;
    const c = this.condition(sample);
    if (c === null) {
      this.pendingOff = null;
    } else if (c) {
      this.pendingOff = null;
      if (!this.active && this.pendingOn === null) this.pendingOn = sample.ts;
    } else {
      this.pendingOn = null;
      if (this.active && this.pendingOff === null) this.pendingOff = sample.ts;
    }
    return this.tick(sample.ts);
  }

  /** Applies delays and shelf expiry. Called on every sample and on a timer. */
  tick(now: number): Transition[] {
    const out: Transition[] = [];
    if (this.pendingOn !== null && now - this.pendingOn >= this.rule.onDelayMs) {
      this.pendingOn = null;
      this.active = true;
      this.onConditionChange(true, now, out);
    }
    if (this.pendingOff !== null && now - this.pendingOff >= this.rule.offDelayMs) {
      this.pendingOff = null;
      this.active = false;
      this.onConditionChange(false, now, out);
    }
    if (this._state === 'SHELVED' && now >= this.shelvedUntil) {
      this.restore(now, 'shelf_expired', out);
    }
    return out;
  }

  ack(userId: number, ts: number, comment?: string): Transition[] {
    const out: Transition[] = [];
    if (this._state === 'UNACK_ACTIVE') this.move('ACK_ACTIVE', ts, 'ack', out, userId, comment);
    else if (this._state === 'UNACK_RTN') this.move(this.rule.latching ? 'LATCHED' : 'NORMAL', ts, 'ack', out, userId, comment);
    else throw new AlarmError('NOT_ACKABLE', `alarm ${this.rule.id} is ${this._state}`);
    return out;
  }

  reset(userId: number, ts: number): Transition[] {
    if (this._state !== 'LATCHED') throw new AlarmError('NOT_RESETTABLE', `alarm ${this.rule.id} is ${this._state}`);
    const out: Transition[] = [];
    this.move('NORMAL', ts, 'reset', out, userId);
    return out;
  }

  shelve(userId: number, ts: number, until: number, reason: string): Transition[] {
    if (this.rule.priority === 'CRITICAL') throw new AlarmError('CRITICAL_NOT_SHELVABLE', 'CRITICAL alarms cannot be shelved');
    this.checkNotSuppressed();
    if (until <= ts || until - ts > MAX_SHELVE_MS) throw new AlarmError('BAD_SHELVE_EXPIRY', 'shelve expiry must be within 12 hours');
    if (reason.trim().length < 5) throw new AlarmError('REASON_REQUIRED', 'a reason of at least 5 characters is required');
    const out: Transition[] = [];
    this.suppressedFrom = this._state;
    this.shelvedUntil = until;
    this.move('SHELVED', ts, 'shelve', out, userId, reason);
    return out;
  }

  unshelve(userId: number, ts: number): Transition[] {
    if (this._state !== 'SHELVED') throw new AlarmError('NOT_SHELVED', `alarm ${this.rule.id} is ${this._state}`);
    const out: Transition[] = [];
    this.restore(ts, 'unshelve', out, userId);
    return out;
  }

  outOfService(userId: number, ts: number, changeRequestId: number): Transition[] {
    if (!Number.isSafeInteger(changeRequestId) || changeRequestId <= 0) {
      throw new AlarmError('CHANGE_REQUEST_REQUIRED', 'an approved change request is required');
    }
    this.checkNotSuppressed();
    const out: Transition[] = [];
    this.suppressedFrom = this._state;
    this.move('OUT_OF_SERVICE', ts, 'out_of_service', out, userId, `change request ${changeRequestId}`);
    return out;
  }

  returnToService(userId: number, ts: number): Transition[] {
    if (this._state !== 'OUT_OF_SERVICE') throw new AlarmError('NOT_OUT_OF_SERVICE', `alarm ${this.rule.id} is ${this._state}`);
    const out: Transition[] = [];
    this.restore(ts, 'return_to_service', out, userId);
    return out;
  }

  private condition(sample: SampleIn): Condition {
    switch (this.rule.type) {
      case 'HIGH':
      case 'HIGH_HIGH':
      case 'LOW':
      case 'LOW_LOW':
        return thresholdCondition(this.rule, sample, this.active);
      case 'QUALITY':
        return qualityCondition(this.rule, sample);
      case 'DISCRETE':
        return discreteCondition(this.rule, sample);
      case 'RATE':
        return (this.rate as RateWindow).evaluate(sample);
    }
  }

  /**
   * Invariant: outside SHELVED and OUT_OF_SERVICE, an inactive condition means
   * NORMAL, UNACK_RTN or LATCHED, and an active one means UNACK_ACTIVE or
   * ACK_ACTIVE. restore() keeps this true when suppression ends.
   */
  private onConditionChange(active: boolean, ts: number, out: Transition[]): void {
    if (this._state === 'SHELVED' || this._state === 'OUT_OF_SERVICE') return;
    if (active) {
      this.move('UNACK_ACTIVE', ts, 'condition', out);
    } else if (this._state === 'UNACK_ACTIVE') {
      this.move('UNACK_RTN', ts, 'condition', out);
    } else {
      this.move(this.rule.latching ? 'LATCHED' : 'NORMAL', ts, 'condition', out);
    }
  }

  /**
   * Leaving SHELVED or OUT_OF_SERVICE. An active condition needs a fresh
   * acknowledgment. Otherwise a latched or unacknowledged return-to-normal
   * is kept so the operator still sees it.
   */
  private restore(ts: number, cause: TransitionCause, out: Transition[], userId?: number): void {
    let to: AlarmState = 'NORMAL';
    if (this.active) to = 'UNACK_ACTIVE';
    else if (this.suppressedFrom === 'LATCHED' || this.suppressedFrom === 'UNACK_RTN') to = this.suppressedFrom;
    else if (this.rule.latching && (this.suppressedFrom === 'UNACK_ACTIVE' || this.suppressedFrom === 'ACK_ACTIVE')) to = 'LATCHED';
    this.move(to, ts, cause, out, userId);
  }

  private checkNotSuppressed(): void {
    if (this._state === 'SHELVED' || this._state === 'OUT_OF_SERVICE') {
      throw new AlarmError('ALREADY_SUPPRESSED', `alarm ${this.rule.id} is ${this._state}`);
    }
  }

  private move(to: AlarmState, ts: number, cause: TransitionCause, out: Transition[], userId?: number, comment?: string): void {
    const t: Transition = { ruleId: this.rule.id, from: this._state, to, ts, cause, value: this.lastValue };
    if (userId !== undefined) t.userId = userId;
    if (comment !== undefined) t.comment = comment;
    this._state = to;
    out.push(t);
  }
}
