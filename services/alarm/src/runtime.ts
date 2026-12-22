import { type IClientOptions, type MqttClient } from 'mqtt';
import { connectAsync, endAsync, subscribeAsync } from '@igpms/shared';
import { parseAlarmCommand, silentLogger, topics, type AlarmCommand, type AlarmCommandReply, type Logger, type ProcBatch } from '@igpms/shared';
import { AlarmError, AlarmPoint } from './alarmPoint.js';
import type { StoredRule, AlarmStore } from './store.js';
import type { Priority, Transition } from './types.js';

/** One alarm state change on the alarm topic. */
export interface AlarmEventMessage extends Transition {
  alarmId: number | null;
  channelId: number;
  zoneId: number | null;
  priority: Priority;
}

/** Payload on igpms/v1/<site>/alarm. Timing fields follow SDD 2.3. */
export interface AlarmMessage {
  /** Source send time of the batch that caused the change, or null for timer and operator changes. */
  sent: number | null;
  tIng: number | null;
  tAlm: number;
  events: AlarmEventMessage[];
}

export interface AlarmServiceOptions {
  site: string;
  mqttUrl: string;
  mqttOptions?: IClientOptions;
  store: AlarmStore;
  tickMs?: number;
  retryMs?: number;
  /** How often rules are read again even without a config notice. Default 60 s; 0 turns it off. */
  ruleReloadMs?: number;
  now?: () => number;
  logger?: Logger;
}

export interface AlarmServiceHandle {
  readonly client: MqttClient;
  point(ruleId: number): AlarmPoint | undefined;
  ack(ruleId: number, userId: number, comment?: string): Transition[];
  reset(ruleId: number, userId: number): Transition[];
  shelve(ruleId: number, userId: number, until: number, reason: string): Transition[];
  unshelve(ruleId: number, userId: number): Transition[];
  /** Reads the rules again and applies changes. Resolves when done. */
  reloadRules(): Promise<{ added: number; changed: number; removed: number; kept: number }>;
  /** Resolves when every queued database write has been stored. */
  drain(): Promise<void>;
  stop(): Promise<void>;
}

interface Entry {
  rule: StoredRule;
  point: AlarmPoint;
  alarmId: number | null;
  queue: { transitions: Transition[]; snapshot: ReturnType<AlarmPoint['snapshot']> }[];
  writing: Promise<void> | null;
}

/**
 * The alarm service (SDD 2.1, 5). Evaluates every rule on the proc topic,
 * publishes state changes at once, and stores them afterwards. Writes for one
 * rule are kept in order and retried until the database accepts them.
 */
export async function startAlarmService(opts: AlarmServiceOptions): Promise<AlarmServiceHandle> {
  const now = opts.now ?? Date.now;
  const log = opts.logger ?? silentLogger;
  const t = topics(opts.site);
  const retryMs = opts.retryMs ?? 1000;

  const [rules, open] = await Promise.all([opts.store.loadRules(), opts.store.loadOpenAlarms()]);
  const openByRule = new Map(open.map((o) => [o.ruleId, o]));
  const entries = new Map<number, Entry>();
  const byChannel = new Map<number, Entry[]>();
  const indexChannels = () => {
    byChannel.clear();
    for (const entry of entries.values()) {
      const list = byChannel.get(entry.rule.channelId) ?? [];
      list.push(entry);
      byChannel.set(entry.rule.channelId, list);
    }
  };
  for (const rule of rules) {
    const o = openByRule.get(rule.id);
    entries.set(rule.id, {
      rule,
      point: o === undefined ? new AlarmPoint(rule) : AlarmPoint.restore(rule, o.snapshot),
      alarmId: o?.alarmId ?? null,
      queue: [],
      writing: null,
    });
  }
  indexChannels();

  const client = await connectAsync(opts.mqttUrl, { clientId: `igpms-alarm-${opts.site}`, ...opts.mqttOptions });
  let stopping = false;

  const persist = (e: Entry): Promise<void> => {
    e.writing ??= (async () => {
      while (e.queue.length > 0) {
        const job = e.queue[0] as Entry['queue'][number];
        try {
          e.alarmId = await opts.store.applyTransitions(e.rule, e.alarmId, job.transitions, job.snapshot);
          e.queue.shift();
        } catch (err) {
          log.error('alarm write failed, retrying', { ruleId: e.rule.id, error: String(err) });
          if (stopping) return;
          await new Promise((r) => setTimeout(r, retryMs));
        }
      }
    })().finally(() => {
      e.writing = null;
      if (e.queue.length > 0 && !stopping) void persist(e);
    });
    return e.writing;
  };

  const emit = (changes: { e: Entry; transitions: Transition[] }[], sent: number | null, tIng: number | null) => {
    const real = changes.filter((c) => c.transitions.length > 0);
    if (real.length === 0) return;
    const events: AlarmEventMessage[] = real.flatMap(({ e, transitions }) =>
      transitions.map((tr) => ({ ...tr, alarmId: e.alarmId, channelId: e.rule.channelId, zoneId: e.rule.zoneId, priority: e.rule.priority })),
    );
    const msg: AlarmMessage = { sent, tIng, tAlm: now(), events };
    client.publish(t.alarm, JSON.stringify(msg), { qos: 1 });
    for (const { e, transitions } of real) {
      e.queue.push({ transitions, snapshot: e.point.snapshot() });
      void persist(e);
    }
  };

  /*
   * Rule changes (SDD 7.3). A changed rule keeps its alarm state: the point is
   * rebuilt from its snapshot with the new settings, and the next sample is
   * judged against them. A removed or disabled rule is dropped only once it is
   * back to NORMAL with nothing left to store, so an open alarm never vanishes
   * from the list without being cleared; it is kept until a later reload.
   */
  let reloading: Promise<{ added: number; changed: number; removed: number; kept: number }> = Promise.resolve({ added: 0, changed: 0, removed: 0, kept: 0 });
  const reloadRules = () => {
    reloading = reloading.then(async () => {
      const fresh = await opts.store.loadRules();
      const freshIds = new Set(fresh.map((r) => r.id));
      const r = { added: 0, changed: 0, removed: 0, kept: 0 };
      for (const rule of fresh) {
        const e = entries.get(rule.id);
        if (e === undefined) {
          entries.set(rule.id, { rule, point: new AlarmPoint(rule), alarmId: null, queue: [], writing: null });
          r.added++;
        } else if (e.rule.version !== rule.version || e.rule.channelId !== rule.channelId || e.rule.zoneId !== rule.zoneId) {
          e.point = AlarmPoint.restore(rule, e.point.snapshot());
          e.rule = rule;
          r.changed++;
        }
      }
      for (const [id, e] of entries) {
        if (freshIds.has(id)) continue;
        if (e.point.state === 'NORMAL' && e.queue.length === 0 && e.writing === null) {
          entries.delete(id);
          r.removed++;
        } else {
          r.kept++;
        }
      }
      indexChannels();
      if (r.added + r.changed + r.removed + r.kept > 0) log.info('alarm rules reloaded', { ...r, rules: entries.size });
      return r;
    });
    const result = reloading;
    // A failed reload must not block the next one.
    reloading = reloading.catch((err) => {
      log.error('alarm rule reload failed', { error: String(err) });
      return { added: 0, changed: 0, removed: 0, kept: 0 };
    });
    return result;
  };

  client.on('message', (topic: string, payload: Buffer) => {
    if (topic === t.alarmCmd) {
      handleCommand(payload);
      return;
    }
    if (topic === t.config) {
      let entity: unknown;
      try {
        entity = (JSON.parse(payload.toString('utf8')) as { entity?: unknown }).entity;
      } catch {
        entity = undefined;
      }
      if (entity === 'alarm_rules' || entity === 'channels' || entity === 'devices') reloadRules().catch(() => {});
      return;
    }
    let batch: ProcBatch;
    try {
      batch = JSON.parse(payload.toString('utf8')) as ProcBatch;
    } catch {
      log.warn('proc message is not JSON');
      return;
    }
    if (!Array.isArray(batch.samples)) return;
    const changes: { e: Entry; transitions: Transition[] }[] = [];
    for (const s of batch.samples) {
      for (const e of byChannel.get(s.channelId) ?? []) {
        changes.push({ e, transitions: e.point.evaluate({ ts: s.ts, value: s.value, quality: s.quality }) });
      }
    }
    emit(changes, batch.sent, batch.tIng);
  });

  await subscribeAsync(client, { [t.proc]: { qos: 0 }, [t.alarmCmd]: { qos: 1 }, [t.config]: { qos: 1 } });
  const ruleReloadMs = opts.ruleReloadMs ?? 60_000;
  const reloadTimer = ruleReloadMs > 0 ? setInterval(() => reloadRules().catch(() => {}), ruleReloadMs) : undefined;
  const ticker = setInterval(() => {
    const ts = now();
    emit(
      [...entries.values()].map((e) => ({ e, transitions: e.point.tick(ts) })),
      null,
      null,
    );
  }, opts.tickMs ?? 250);

  const action = (ruleId: number, fn: (p: AlarmPoint) => Transition[]): Transition[] => {
    const e = entries.get(ruleId);
    if (e === undefined) throw new Error(`unknown alarm rule ${ruleId}`);
    const transitions = fn(e.point);
    emit([{ e, transitions }], null, null);
    return transitions;
  };

  const runCommand = (cmd: AlarmCommand): Transition[] => {
    switch (cmd.op) {
      case 'ack':
        return action(cmd.ruleId, (p) => p.ack(cmd.userId, now(), cmd.comment));
      case 'reset':
        return action(cmd.ruleId, (p) => p.reset(cmd.userId, now()));
      case 'shelve':
        return action(cmd.ruleId, (p) => p.shelve(cmd.userId, now(), cmd.until, cmd.reason));
      case 'unshelve':
        return action(cmd.ruleId, (p) => p.unshelve(cmd.userId, now()));
    }
  };

  function handleCommand(payload: Buffer): void {
    let cmd: AlarmCommand | undefined;
    try {
      cmd = parseAlarmCommand(JSON.parse(payload.toString('utf8')));
    } catch {
      cmd = undefined;
    }
    if (cmd === undefined) {
      log.warn('invalid alarm command');
      return;
    }
    let reply: AlarmCommandReply;
    try {
      runCommand(cmd);
      reply = { requestId: cmd.requestId, ok: true, state: entries.get(cmd.ruleId)?.point.state as string };
    } catch (err) {
      const code = err instanceof AlarmError ? err.code : 'UNKNOWN_RULE';
      reply = { requestId: cmd.requestId, ok: false, error: { code, message: (err as Error).message } };
    }
    client.publish(cmd.replyTo, JSON.stringify(reply), { qos: 1 });
  }

  log.info('alarm service started', { rules: rules.length, restored: open.length });
  return {
    client,
    point: (id) => entries.get(id)?.point,
    ack: (id, user, comment) => action(id, (p) => p.ack(user, now(), comment)),
    reset: (id, user) => action(id, (p) => p.reset(user, now())),
    shelve: (id, user, until, reason) => action(id, (p) => p.shelve(user, now(), until, reason)),
    unshelve: (id, user) => action(id, (p) => p.unshelve(user, now())),
    reloadRules,
    async drain() {
      await Promise.all([...entries.values()].map((e) => (e.queue.length > 0 ? persist(e) : Promise.resolve())));
    },
    async stop() {
      clearInterval(ticker);
      if (reloadTimer !== undefined) clearInterval(reloadTimer);
      await endAsync(client);
      stopping = true;
      await Promise.all([...entries.values()].map((e) => e.writing ?? Promise.resolve()));
    },
  };
}
