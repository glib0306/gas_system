import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { MqttClient } from 'mqtt';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { connectAsync, createIgpmsPool, endAsync, subscribeAsync, toSqlDateTime, topics } from '@igpms/shared';
import { MysqlNotifyStore, mqttPush, smtpSender, startNotifier, type NotifierHandle } from '../../services/notify/src/index.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';
import { startBroker } from '../support/harness.js';
import { startSmtp } from '../support/smtp.js';

/**
 * Notification service against real MySQL 8.4, a real SMTP exchange and the
 * MQTT broker. DESTRUCTIVE: empties igpms_db. Runs only with
 * IGPMS_TEST_MYSQL_URL and IGPMS_TEST_DB_DESTRUCTIVE=1.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const SITE = 'S01';
const MIN = 60_000;

(enabled ? describe : describe.skip)('notification service', () => {
  let pool: Pool;
  let unlock: (() => Promise<void>) | undefined;
  let broker: Awaited<ReturnType<typeof startBroker>>;
  let smtp: Awaited<ReturnType<typeof startSmtp>>;
  let client: MqttClient;
  let listener: MqttClient;
  let pushes: { topic: string; body: any }[];
  let notifier: NotifierHandle | undefined;
  let mailer: ReturnType<typeof smtpSender>;
  let now: number;

  const start = (maxAttempts = 5) => {
    notifier = startNotifier({
      store: new MysqlNotifyStore(pool),
      senders: { mail: mailer.send, push: mqttPush(client, SITE) },
      pollMs: 3_600_000,
      maxAttempts,
      now: () => now,
    });
    return notifier;
  };

  let nextAlarm = 1;
  const alarm = async (o: { priority: string; raisedAgoMs: number; zoneId?: number; state?: string; acked?: boolean; ruleId?: number }) => {
    const id = nextAlarm++;
    await pool.query(
      `INSERT INTO alarms (id, rule_id, rule_version, channel_id, zone_id, priority, state, raised_at, raised_value, acked_at, state_changed_at)
       VALUES (?, ?, 1, 101, ?, ?, ?, ?, 23.5, ?, ?)`,
      [id, o.ruleId ?? 1, o.zoneId ?? 1, o.priority, o.state ?? 'UNACK_ACTIVE', toSqlDateTime(now - o.raisedAgoMs), o.acked ? toSqlDateTime(now - o.raisedAgoMs + 1000) : null, toSqlDateTime(now)],
    );
    return id;
  };
  const route = (o: { name: string; minPriority: string; channel: string; roleCode?: string; userId?: number; delayS?: number; zoneId?: number; enabled?: boolean }) =>
    pool.query(
      `INSERT INTO notification_routes (name, min_priority, zone_id, role_id, user_id, channel, delay_s, enabled)
       VALUES (?, ?, ?, (SELECT id FROM roles WHERE code = ?), ?, ?, ?, ?)`,
      [o.name, o.minPriority, o.zoneId ?? null, o.roleCode ?? null, o.userId ?? null, o.channel, o.delayS ?? 0, o.enabled ?? true],
    );
  const rows = async () =>
    (await pool.query<RowDataPacket[]>('SELECT channel, recipient, user_id, related_alarm_id, status, attempts, last_error, subject FROM notifications ORDER BY id'))[0];

  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
  }, 620_000);
  afterAll(async () => {
    await unlock?.();
    await pool?.end();
  });

  beforeEach(async () => {
    now = Date.now();
    nextAlarm = 1;
    await resetDatabase(pool);
    await pool.query(
      `INSERT INTO users (id, username, display_name, email, password_hash, status) VALUES
         (1,'op1','Operator 1','op1@site.local','x','active'), (2,'op2','Operator 2',NULL,'x','active'),
         (3,'op3','Operator 3','op3@site.local','x','disabled'), (4,'sm1','Safety Manager','sm1@site.local','x','active')`,
    );
    await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT u, (SELECT id FROM roles WHERE code = 'operator') FROM (SELECT 1 AS u UNION SELECT 2 UNION SELECT 3) x");
    await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT 4, id FROM roles WHERE code = 'safety_mgr'");
    await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Site','chemical_plant')`);
    await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area'), (2,1,'A02','Tank farm')`);
    await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, technology, status) VALUES (1,'S01-A01-GD-001','GD',1,'infrared','active')`);
    await pool.query(
      `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, lel_basis, source, source_address)
       VALUES (101,1,'PV','S01-A01-GD-001.PV','concentration','CH4','%LEL',0,100,'IEC 60079-20-1 (CH4 4.4 %vol)','gateway','AI1')`,
    );
    await pool.query(
      `INSERT INTO alarm_rules (id, channel_id, rule_type, source, setpoint, deadband, priority, message, operator_action)
       VALUES (1,101,'HIGH','igpms',20,2,'HIGH','CH4 high','Check the area with a portable detector')`,
    );
    broker = await startBroker();
    smtp = await startSmtp();
    mailer = smtpSender({ url: smtp.url, from: 'igpms@site.local', requireTls: false });
    client = await connectAsync(broker.url, { clientId: 'notify-test' });
    listener = await connectAsync(broker.url, { clientId: 'notify-listener' });
    pushes = [];
    listener.on('message', (topic: string, payload: Buffer) => pushes.push({ topic, body: JSON.parse(payload.toString('utf8')) }));
    await subscribeAsync(listener, topics(SITE).notifyAll, { qos: 1 });
  });

  afterEach(async () => {
    await notifier?.stop();
    notifier = undefined;
    mailer.close();
    await endAsync(client);
    await endAsync(listener);
    await smtp.close();
    await broker.close();
  });

  it('mails every active member of the role, records a missing address as failed, and sends nothing twice', async () => {
    await route({ name: 'Operators by mail', minPriority: 'HIGH', channel: 'mail', roleCode: 'operator' });
    const id = await alarm({ priority: 'CRITICAL', raisedAgoMs: 5000 });
    const n = start();
    expect(await n.pollOnce()).toEqual({ queued: 2, sent: 1, retried: 0, failed: 0 });
    const r = await rows();
    expect(r.map((x) => [x.recipient, x.status, x.last_error])).toEqual([
      ['op1@site.local', 'sent', null],
      ['(none)', 'failed', 'the user has no mail address'],
    ]);
    expect(r[0]).toMatchObject({ related_alarm_id: id, subject: '[IGPMS CRITICAL] CH4 high - S01-A01-GD-001.PV' });
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.mails[0]?.to).toEqual(['op1@site.local']);
    expect(smtp.mails[0]?.data).toContain('Value when raised: 23.5 %LEL');
    expect(smtp.mails[0]?.data).toContain('Operator action: Check the area with a portable detector');
    expect(await n.pollOnce()).toEqual({ queued: 0, sent: 0, retried: 0, failed: 0 });
  });

  it('pushes to one user over MQTT', async () => {
    await route({ name: 'Manager push', minPriority: 'MEDIUM', channel: 'push', userId: 4 });
    const id = await alarm({ priority: 'HIGH', raisedAgoMs: 1000 });
    expect((await start().pollOnce()).sent).toBe(1);
    for (let i = 0; i < 100 && pushes.length === 0; i++) await new Promise((res) => setTimeout(res, 20));
    expect(pushes[0]?.topic).toBe('igpms/v1/S01/notify/sm1');
    expect(pushes[0]?.body).toMatchObject({ alarmId: id, subject: '[IGPMS HIGH] CH4 high - S01-A01-GD-001.PV' });
  });

  it('filters by priority, zone and age', async () => {
    await route({ name: 'Tank farm only', minPriority: 'HIGH', channel: 'push', userId: 4, zoneId: 2 });
    await route({ name: 'All zones', minPriority: 'HIGH', channel: 'push', userId: 1 });
    await route({ name: 'Off', minPriority: 'LOW', channel: 'push', userId: 2, enabled: false });
    await alarm({ priority: 'MEDIUM', raisedAgoMs: 1000 });
    await alarm({ priority: 'HIGH', raisedAgoMs: 1000, zoneId: 1 });
    await alarm({ priority: 'HIGH', raisedAgoMs: 1000, zoneId: 2 });
    await alarm({ priority: 'CRITICAL', raisedAgoMs: 60 * MIN });
    await alarm({ priority: 'CRITICAL', raisedAgoMs: 1000, state: 'OUT_OF_SERVICE' });
    await start().pollOnce();
    expect((await rows()).map((x) => [x.recipient, Number(x.related_alarm_id)]).sort()).toEqual([
      ['op1', 2],
      ['op1', 3],
      ['sm1', 3],
    ]);
  });

  it('escalates only alarms still unacknowledged after the delay', async () => {
    await route({ name: 'Escalate to manager', minPriority: 'HIGH', channel: 'mail', userId: 4, delayS: 300 });
    await alarm({ priority: 'HIGH', raisedAgoMs: 2 * MIN });
    const late = await alarm({ priority: 'HIGH', raisedAgoMs: 6 * MIN });
    await alarm({ priority: 'HIGH', raisedAgoMs: 6 * MIN, acked: true, state: 'ACK_ACTIVE' });
    await alarm({ priority: 'CRITICAL', raisedAgoMs: 10 * MIN, state: 'SHELVED' });
    const n = start();
    await n.pollOnce();
    const r = await rows();
    expect(r.map((x) => Number(x.related_alarm_id))).toEqual([late]);
    expect(r[0]?.subject).toBe('[IGPMS HIGH] Not acknowledged after 5 min: CH4 high - S01-A01-GD-001.PV');
    expect(smtp.mails[0]?.data).toContain('ESCALATION');
    // Four more minutes: the first alarm is now due as well.
    now += 4 * MIN;
    expect((await n.pollOnce()).sent).toBe(1);
  });

  it('retries a refused mail with back-off and gives up after the limit', async () => {
    await route({ name: 'Ops', minPriority: 'HIGH', channel: 'mail', userId: 1 });
    await alarm({ priority: 'HIGH', raisedAgoMs: 1000 });
    smtp.fail = true;
    const n = start(2);
    expect(await n.pollOnce()).toMatchObject({ queued: 1, retried: 1 });
    let [r] = await rows();
    expect(r).toMatchObject({ status: 'queued', attempts: 1 });
    expect(r?.last_error).toContain('451');
    // Not due again until the back-off has passed.
    expect((await n.pollOnce()).retried).toBe(0);
    now += 31_000;
    expect((await n.pollOnce()).failed).toBe(1);
    [r] = await rows();
    expect(r).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('delivers a retried mail once the server is back', async () => {
    await route({ name: 'Ops', minPriority: 'HIGH', channel: 'mail', userId: 1 });
    await alarm({ priority: 'HIGH', raisedAgoMs: 1000 });
    const port = smtp.port;
    await smtp.close();
    const n = start();
    expect((await n.pollOnce()).retried).toBe(1);
    expect((await rows())[0]?.last_error).toMatch(/ECONNREFUSED|connect/i);
    smtp = await startSmtp();
    mailer.close();
    mailer = smtpSender({ url: smtp.url, from: 'igpms@site.local', requireTls: false });
    await n.stop();
    expect(port).not.toBe(smtp.port);
    const n2 = start();
    now += 31_000;
    expect((await n2.pollOnce()).sent).toBe(1);
    expect((await rows())[0]).toMatchObject({ status: 'sent', attempts: 2, last_error: null });
  });

  it('refuses a mail server URL that is not SMTP', () => {
    expect(() => smtpSender({ url: 'http://mail.site.local', from: 'a@b' })).toThrow('smtp://');
  });
});
