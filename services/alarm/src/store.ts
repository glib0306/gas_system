import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, toSqlDateTime } from '@igpms/shared';
import type { AlarmSnapshot } from './alarmPoint.js';
import type { AlarmRule, AlarmState, Priority, RuleType, Transition } from './types.js';

export interface StoredRule extends AlarmRule {
  zoneId: number | null;
}

export interface OpenAlarm {
  alarmId: number;
  ruleId: number;
  snapshot: AlarmSnapshot;
}

export interface AlarmStore {
  loadRules(): Promise<StoredRule[]>;
  loadOpenAlarms(): Promise<OpenAlarm[]>;
  /**
   * Stores the transitions of one rule, in order, and the state after them.
   * alarmId is the open alarm row, or null if none is open. Returns the open
   * alarm row after the transitions, or null when the alarm closed.
   */
  applyTransitions(rule: StoredRule, alarmId: number | null, transitions: Transition[], snapshot: AlarmSnapshot): Promise<number | null>;
}

interface RuleRow extends RowDataPacket {
  id: number;
  version: number;
  channel_id: number;
  zone_id: number | null;
  rule_type: RuleType;
  priority: Priority;
  latching: number;
  on_delay_ms: number;
  off_delay_ms: number;
  setpoint: number | null;
  deadband: number | null;
  rate_per_min: number | null;
  rate_window_s: number | null;
  quality_mask: number | null;
  discrete_value: number | null;
}

interface OpenRow extends RowDataPacket {
  id: number;
  rule_id: number;
  state: AlarmState;
  condition_active: number;
  suppressed_from: AlarmState | null;
  shelved_until: string | null;
}

const CLEARED_STATES: readonly AlarmState[] = ['UNACK_RTN', 'NORMAL', 'LATCHED'];

/** MySQL access for the alarm service. Needs migration 002. */
export class MysqlAlarmStore implements AlarmStore {
  constructor(private readonly pool: Pool) {}

  async loadRules(): Promise<StoredRule[]> {
    const [rows] = await this.pool.query<RuleRow[]>(
      `SELECT r.id, r.version, r.channel_id, d.zone_id, r.rule_type, r.priority, r.latching, r.on_delay_ms, r.off_delay_ms,
              r.setpoint, r.deadband, r.rate_per_min, r.rate_window_s, r.quality_mask, r.discrete_value
         FROM alarm_rules r
         JOIN channels c ON c.id = r.channel_id
         JOIN devices d ON d.id = c.device_id
        WHERE r.enabled = 1 AND r.rule_type <> 'SYSTEM'`,
    );
    return rows.map((r) => {
      const rule: StoredRule = {
        id: r.id,
        version: r.version,
        channelId: r.channel_id,
        zoneId: r.zone_id,
        type: r.rule_type,
        priority: r.priority,
        latching: r.latching === 1,
        onDelayMs: r.on_delay_ms,
        offDelayMs: r.off_delay_ms,
      };
      if (r.setpoint !== null) rule.setpoint = r.setpoint;
      if (r.deadband !== null) rule.deadband = r.deadband;
      if (r.rate_per_min !== null) rule.ratePerMin = r.rate_per_min;
      if (r.rate_window_s !== null) rule.rateWindowS = r.rate_window_s;
      if (r.quality_mask !== null) rule.qualityMask = r.quality_mask;
      if (r.discrete_value !== null) rule.discreteValue = r.discrete_value;
      return rule;
    });
  }

  async loadOpenAlarms(): Promise<OpenAlarm[]> {
    const [rows] = await this.pool.query<OpenRow[]>(
      `SELECT id, rule_id, state, condition_active, suppressed_from, shelved_until FROM alarms WHERE closed_at IS NULL`,
    );
    return rows.map((r) => ({
      alarmId: r.id,
      ruleId: r.rule_id,
      snapshot: {
        state: r.state,
        conditionActive: r.condition_active === 1,
        suppressedFrom: r.suppressed_from,
        shelvedUntil: r.shelved_until === null ? null : fromSqlDateTime(r.shelved_until),
      },
    }));
  }

  async applyTransitions(rule: StoredRule, alarmId: number | null, transitions: Transition[], snapshot: AlarmSnapshot): Promise<number | null> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      let id = alarmId;
      for (const t of transitions) {
        id ??= await this.openAlarm(conn, rule, t);
        await conn.query(
          `INSERT INTO alarm_events (alarm_id, ts, from_state, to_state, user_id, value, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, toSqlDateTime(t.ts), t.from, t.to, t.userId ?? null, t.value, t.comment ?? null],
        );
        const ts = toSqlDateTime(t.ts);
        await conn.query(
          `UPDATE alarms SET state = ?, state_changed_at = ?,
                  acked_at = IF(?, ?, acked_at), acked_by = IF(?, ?, acked_by),
                  cleared_at = IF(?, ?, cleared_at), closed_at = IF(?, ?, closed_at)
            WHERE id = ?`,
          [
            t.to,
            ts,
            t.cause === 'ack',
            ts,
            t.cause === 'ack',
            t.userId ?? null,
            t.cause === 'condition' && CLEARED_STATES.includes(t.to),
            ts,
            t.to === 'NORMAL',
            ts,
            id,
          ],
        );
        if (t.to === 'NORMAL') id = null;
      }
      if (id !== null) await this.saveSnapshot(conn, id, snapshot);
      await conn.commit();
      return id;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  private async openAlarm(conn: PoolConnection, rule: StoredRule, t: Transition): Promise<number> {
    const [res] = await conn.query<ResultSetHeader>(
      `INSERT INTO alarms (rule_id, rule_version, channel_id, zone_id, priority, state, raised_at, raised_value, state_changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [rule.id, rule.version, rule.channelId, rule.zoneId, rule.priority, t.from, toSqlDateTime(t.ts), t.value, toSqlDateTime(t.ts)],
    );
    return res.insertId;
  }

  private async saveSnapshot(conn: PoolConnection, id: number, s: AlarmSnapshot): Promise<void> {
    await conn.query(`UPDATE alarms SET condition_active = ?, suppressed_from = ?, shelved_until = ? WHERE id = ?`, [
      s.conditionActive,
      s.suppressedFrom,
      s.shelvedUntil === null ? null : toSqlDateTime(s.shelvedUntil),
      id,
    ]);
  }
}
