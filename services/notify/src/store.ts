import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, toSqlDateTime } from '@igpms/shared';
import { backoffMs, compose, composeIncident, dedupeKey, incidentDedupeKey, type AlarmFacts, type IncidentFacts, type IncidentSeverity, type Priority } from './message.js';

export type Channel = 'mail' | 'push';

/** A notification that should exist: one alarm or incident, one route, one person. */
export type Candidate = AlarmCandidate | IncidentCandidate;

interface Target {
  routeId: number;
  channel: Channel;
  userId: number;
  username: string;
  email: string | null;
}

export interface IncidentCandidate extends Target {
  incident: IncidentFacts;
}

export interface AlarmCandidate {
  alarm: AlarmFacts;
  routeId: number;
  channel: Channel;
  delayS: number;
  userId: number;
  username: string;
  email: string | null;
}

export interface QueuedNotification {
  id: number;
  channel: Channel;
  recipient: string;
  userId: number | null;
  subject: string;
  body: string;
  attempts: number;
  alarmId: number | null;
  incidentId?: number | null;
}

export interface NotifyStore {
  /** Alarms that routes say someone should hear about, and that nobody has been told about yet. */
  findCandidates(now: number): Promise<Candidate[]>;
  /** Stores new notifications. Duplicates (same alarm, route and person) are ignored. Returns how many were new. */
  enqueue(items: Candidate[], now: number): Promise<number>;
  due(now: number, limit: number): Promise<QueuedNotification[]>;
  markSent(id: number, now: number): Promise<void>;
  /** Records a failed try. Gives up after maxAttempts. Returns true if it gave up. */
  markFailed(id: number, attempts: number, error: string, now: number, maxAttempts: number): Promise<boolean>;
}

/** Notify on raise only for alarms this recent, so a restart after a long stop does not send old news. */
export const IMMEDIATE_WINDOW_MS = 15 * 60_000;
/** Escalations look back at most this far. */
export const ESCALATION_WINDOW_MS = 25 * 3_600_000;

interface CandidateRow extends RowDataPacket {
  alarm_id: number;
  priority: Priority;
  raised_at: string;
  raised_value: number | null;
  state: string;
  message: string;
  operator_action: string;
  tag: string | null;
  unit: string | null;
  zone_code: string | null;
  zone_name: string | null;
  route_id: number;
  channel: Channel;
  delay_s: number;
  user_id: number;
  username: string;
  email: string | null;
}

const RANK = "FIELD(%s, 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')";
/** Incident severity as the alarm priority routes are set by (message.ts SEVERITY_PRIORITY). */
const SEVERITY_RANK = "LEAST(FIELD(%s, 'minor', 'serious', 'major', 'emergency') + 1, 4)";

interface IncidentRow extends RowDataPacket {
  incident_id: number;
  code: string;
  title: string;
  severity: IncidentSeverity;
  status: string;
  facility_name: string;
  zones: string | null;
  opened_at: string;
  severity_at: string;
  route_id: number;
  channel: Channel;
  user_id: number;
  username: string;
  email: string | null;
}

export class MysqlNotifyStore implements NotifyStore {
  constructor(private readonly pool: Pool) {}

  async findCandidates(now: number): Promise<Candidate[]> {
    const nowSql = toSqlDateTime(now);
    const [rows] = await this.pool.query<CandidateRow[]>(
      `SELECT a.id AS alarm_id, a.priority, a.raised_at, a.raised_value, a.state, ru.message, ru.operator_action,
              c.tag, c.unit, z.code AS zone_code, z.name AS zone_name,
              nr.id AS route_id, nr.channel, nr.delay_s, u.id AS user_id, u.username, u.email
         FROM notification_routes nr
         JOIN alarms a ON ${RANK.replace('%s', 'a.priority')} >= ${RANK.replace('%s', 'nr.min_priority')}
                      AND (nr.zone_id IS NULL OR nr.zone_id = a.zone_id)
         JOIN alarm_rules ru ON ru.id = a.rule_id
         LEFT JOIN channels c ON c.id = a.channel_id
         LEFT JOIN zones z ON z.id = a.zone_id
         JOIN users u ON u.status = 'active'
                     AND (u.id = nr.user_id
                          OR (nr.role_id IS NOT NULL AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = nr.role_id)))
        WHERE nr.enabled = 1
          AND a.raised_at >= ?
          AND ((nr.delay_s = 0 AND a.raised_at >= ? AND a.state <> 'OUT_OF_SERVICE')
            OR (nr.delay_s > 0 AND a.acked_at IS NULL AND a.state IN ('UNACK_ACTIVE', 'UNACK_RTN', 'LATCHED')
                AND a.raised_at <= CAST(? AS DATETIME(3)) - INTERVAL nr.delay_s SECOND))
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = CONCAT('a', a.id, ':r', nr.id, ':u', u.id))
        ORDER BY a.id, nr.id, u.id
        LIMIT 1000`,
      [toSqlDateTime(now - ESCALATION_WINDOW_MS), toSqlDateTime(now - IMMEDIATE_WINDOW_MS), nowSql],
    );
    const alarms: AlarmCandidate[] = rows.map((r) => ({
      alarm: {
        alarmId: Number(r.alarm_id),
        priority: r.priority,
        message: r.message,
        operatorAction: r.operator_action,
        tag: r.tag,
        unit: r.unit,
        zoneCode: r.zone_code,
        zoneName: r.zone_name,
        raisedAt: fromSqlDateTime(r.raised_at),
        raisedValue: r.raised_value === null ? null : Number(r.raised_value),
        state: r.state,
      },
      routeId: r.route_id,
      channel: r.channel,
      delayS: r.delay_s,
      userId: r.user_id,
      username: r.username,
      email: r.email,
    }));
    return [...alarms, ...(await this.incidentCandidates(now))];
  }

  /**
   * Incidents opened, or raised in severity, in the last 15 minutes and not
   * closed. Only routes without a delay apply: escalation waits on alarm
   * acknowledgment, which incidents do not have.
   */
  private async incidentCandidates(now: number): Promise<IncidentCandidate[]> {
    const rank = SEVERITY_RANK.split('%s').join('i.severity');
    const [rows] = await this.pool.query<IncidentRow[]>(
      `SELECT i.id AS incident_id, i.code, i.title, i.severity, i.status, i.opened_at, i.severity_at, f.name AS facility_name,
              (SELECT GROUP_CONCAT(z.code ORDER BY z.code SEPARATOR ',') FROM incident_zones iz JOIN zones z ON z.id = iz.zone_id WHERE iz.incident_id = i.id) AS zones,
              nr.id AS route_id, nr.channel, u.id AS user_id, u.username, u.email
         FROM notification_routes nr
         JOIN incidents i ON ${rank} >= ${RANK.replace('%s', 'nr.min_priority')}
                         AND (nr.zone_id IS NULL OR EXISTS (SELECT 1 FROM incident_zones iz WHERE iz.incident_id = i.id AND iz.zone_id = nr.zone_id))
         JOIN facilities f ON f.id = i.facility_id
         JOIN users u ON u.status = 'active'
                     AND (u.id = nr.user_id
                          OR (nr.role_id IS NOT NULL AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = nr.role_id)))
        WHERE nr.enabled = 1 AND nr.delay_s = 0
          AND i.status <> 'closed'
          AND i.severity_at >= ?
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = CONCAT('i', i.id, ':', i.severity, ':r', nr.id, ':u', u.id))
        ORDER BY i.id, nr.id, u.id
        LIMIT 1000`,
      [toSqlDateTime(now - IMMEDIATE_WINDOW_MS)],
    );
    return rows.map((r) => ({
      incident: {
        incidentId: Number(r.incident_id),
        code: r.code,
        title: r.title,
        severity: r.severity,
        status: r.status,
        facilityName: r.facility_name,
        zones: r.zones === null ? [] : r.zones.split(','),
        openedAt: fromSqlDateTime(r.opened_at),
        raised: fromSqlDateTime(r.severity_at) > fromSqlDateTime(r.opened_at),
      },
      routeId: r.route_id,
      channel: r.channel,
      userId: r.user_id,
      username: r.username,
      email: r.email,
    }));
  }

  async enqueue(items: Candidate[], now: number): Promise<number> {
    let added = 0;
    for (const c of items) {
      const isIncident = 'incident' in c;
      const { subject, body } = isIncident ? composeIncident(c.incident) : compose(c.alarm, c.delayS);
      const recipient = c.channel === 'mail' ? c.email : c.username;
      // A person without a mail address cannot get mail. That is a delivery failure, recorded at once (HRS 12.4).
      const missing = recipient === null || recipient === '';
      const [r] = await this.pool.query<ResultSetHeader>(
        `INSERT IGNORE INTO notifications
           (ts, channel, recipient, user_id, route_id, subject, body, related_alarm_id, related_incident_id, status, attempts, next_attempt_at, last_error, dedupe_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          toSqlDateTime(now),
          c.channel,
          missing ? '(none)' : recipient,
          c.userId,
          c.routeId,
          subject,
          body,
          isIncident ? null : c.alarm.alarmId,
          isIncident ? c.incident.incidentId : null,
          missing ? 'failed' : 'queued',
          missing ? null : toSqlDateTime(now),
          missing ? 'the user has no mail address' : null,
          isIncident ? incidentDedupeKey(c.incident.incidentId, c.incident.severity, c.routeId, c.userId) : dedupeKey(c.alarm.alarmId, c.routeId, c.userId),
        ],
      );
      added += r.affectedRows;
    }
    return added;
  }

  async due(now: number, limit: number): Promise<QueuedNotification[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, channel, recipient, user_id, subject, body, attempts, related_alarm_id, related_incident_id
         FROM notifications
        WHERE status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ORDER BY id
        LIMIT ?`,
      [toSqlDateTime(now), limit],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      channel: r.channel as Channel,
      recipient: r.recipient as string,
      userId: r.user_id as number | null,
      subject: (r.subject as string | null) ?? '',
      body: r.body as string,
      attempts: r.attempts as number,
      alarmId: r.related_alarm_id === null ? null : Number(r.related_alarm_id),
      incidentId: r.related_incident_id === null ? null : Number(r.related_incident_id),
    }));
  }

  async markSent(id: number, now: number): Promise<void> {
    await this.pool.query("UPDATE notifications SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?", [toSqlDateTime(now), id]);
  }

  async markFailed(id: number, attempts: number, error: string, now: number, maxAttempts: number): Promise<boolean> {
    const tries = attempts + 1;
    const giveUp = tries >= maxAttempts;
    await this.pool.query('UPDATE notifications SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?', [
      giveUp ? 'failed' : 'queued',
      tries,
      error.slice(0, 255),
      giveUp ? null : toSqlDateTime(now + backoffMs(tries)),
      id,
    ]);
    return giveUp;
  }
}
