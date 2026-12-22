import { silentLogger, type Logger } from '@igpms/shared';
import type { Senders } from './senders.js';
import type { NotifyStore, QueuedNotification } from './store.js';

export interface NotifierOptions {
  store: NotifyStore;
  senders: Senders;
  /** How often to look for new alarms and due notifications. Default 2 s. */
  pollMs?: number;
  /** Tries before a notification is marked failed. Default 5. */
  maxAttempts?: number;
  /** Notifications sent per poll at most. Default 50. */
  batch?: number;
  now?: () => number;
  logger?: Logger;
}

export interface PollReport {
  queued: number;
  sent: number;
  retried: number;
  failed: number;
}

export interface NotifierHandle {
  /** One full cycle: find new notifications, then send what is due. */
  pollOnce(): Promise<PollReport>;
  /** Totals since start, for the heartbeat. */
  totals(): PollReport & { lastError: string | null };
  stop(): Promise<void>;
}

/**
 * The notification service (SDD 2.1, SRS FR-010 item 5). It reads alarms from
 * the database rather than the alarm topic: a new alarm's row ID is only known
 * once the alarm service has stored it, and polling picks up where it left
 * off after a restart or failover. Every notification is a row first, then a
 * delivery attempt, so a failure is always on record (HRS 12.4).
 */
export function startNotifier(opts: NotifierOptions): NotifierHandle {
  const now = opts.now ?? Date.now;
  const log = opts.logger ?? silentLogger;
  const maxAttempts = opts.maxAttempts ?? 5;
  const batch = opts.batch ?? 50;
  const totals = { queued: 0, sent: 0, retried: 0, failed: 0, lastError: null as string | null };

  const deliver = async (n: QueuedNotification): Promise<void> => {
    if (n.channel === 'mail') {
      if (opts.senders.mail === undefined) throw new Error('no mail server is configured (IGPMS_SMTP_URL)');
      await opts.senders.mail(n.recipient, n.subject, n.body);
    } else {
      await opts.senders.push(n.recipient, { id: n.id, alarmId: n.alarmId, incidentId: n.incidentId ?? null, subject: n.subject, body: n.body, ts: now() });
    }
  };

  const pollOnce = async (): Promise<PollReport> => {
    const r: PollReport = { queued: 0, sent: 0, retried: 0, failed: 0 };
    const t = now();
    const candidates = await opts.store.findCandidates(t);
    if (candidates.length > 0) r.queued = await opts.store.enqueue(candidates, t);
    for (const n of await opts.store.due(now(), batch)) {
      try {
        await deliver(n);
        await opts.store.markSent(n.id, now());
        r.sent++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        totals.lastError = message;
        const gaveUp = await opts.store.markFailed(n.id, n.attempts, message, now(), maxAttempts);
        if (gaveUp) {
          r.failed++;
          log.error('notification failed', { id: n.id, channel: n.channel, alarmId: n.alarmId, attempts: n.attempts + 1, error: message });
        } else {
          r.retried++;
          log.warn('notification not delivered, will retry', { id: n.id, channel: n.channel, attempts: n.attempts + 1, error: message });
        }
      }
    }
    totals.queued += r.queued;
    totals.sent += r.sent;
    totals.retried += r.retried;
    totals.failed += r.failed;
    return r;
  };

  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    running = running.then(async () => {
      if (stopped) return;
      try {
        const r = await pollOnce();
        if (r.queued + r.sent + r.retried + r.failed > 0) log.info('notifications', { ...r });
      } catch (err) {
        totals.lastError = String(err);
        log.error('notification poll failed', { error: String(err) });
      }
    });
  }, opts.pollMs ?? 2000);

  return {
    pollOnce: () => {
      const p = running.then(pollOnce);
      running = p.catch(() => {});
      return p;
    },
    totals: () => ({ ...totals }),
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
