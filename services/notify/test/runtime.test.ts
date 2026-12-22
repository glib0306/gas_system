import { describe, expect, it } from '@jest/globals';
import { startNotifier } from '../src/runtime.js';
import type { Candidate, NotifyStore, QueuedNotification } from '../src/store.js';

class FakeStore implements NotifyStore {
  candidates: Candidate[] = [];
  rows: (QueuedNotification & { status: string; error?: string })[] = [];
  async findCandidates() {
    return this.candidates.splice(0);
  }
  async enqueue(items: Candidate[]) {
    for (const c of items) {
      this.rows.push({ id: this.rows.length + 1, channel: c.channel, recipient: c.channel === 'mail' ? (c.email as string) : c.username, userId: c.userId, subject: 's', body: 'b', attempts: 0, alarmId: 'alarm' in c ? c.alarm.alarmId : null, status: 'queued' });
    }
    return items.length;
  }
  async due() {
    return this.rows.filter((r) => r.status === 'queued');
  }
  async markSent(id: number) {
    const r = this.rows[id - 1]!;
    r.status = 'sent';
    r.attempts++;
  }
  async markFailed(id: number, attempts: number, error: string, _now: number, max: number) {
    const r = this.rows[id - 1]!;
    r.attempts = attempts + 1;
    r.error = error;
    if (r.attempts >= max) r.status = 'failed';
    return r.status === 'failed';
  }
}

const cand = (channel: 'mail' | 'push', userId: number): Candidate => ({
  alarm: { alarmId: 7, priority: 'HIGH', message: 'm', operatorAction: 'a', tag: null, unit: null, zoneCode: null, zoneName: null, raisedAt: 0, raisedValue: null, state: 'UNACK_ACTIVE' },
  routeId: 1,
  channel,
  delayS: 0,
  userId,
  username: `u${userId}`,
  email: `u${userId}@site.local`,
});

describe('notifier', () => {
  it('queues, sends by channel and counts', async () => {
    const store = new FakeStore();
    const mails: string[] = [];
    const pushes: string[] = [];
    const n = startNotifier({
      store,
      pollMs: 60_000,
      senders: { mail: async (to) => void mails.push(to), push: async (user) => void pushes.push(user) },
    });
    store.candidates = [cand('mail', 1), cand('push', 2)];
    expect(await n.pollOnce()).toEqual({ queued: 2, sent: 2, retried: 0, failed: 0 });
    expect(mails).toEqual(['u1@site.local']);
    expect(pushes).toEqual(['u2']);
    expect(n.totals()).toMatchObject({ queued: 2, sent: 2 });
    await n.stop();
  });

  it('retries a failed delivery and gives up after the limit', async () => {
    const store = new FakeStore();
    const n = startNotifier({
      store,
      pollMs: 60_000,
      maxAttempts: 2,
      senders: {
        mail: async () => {
          throw new Error('451 try again later');
        },
        push: async () => {},
      },
    });
    store.candidates = [cand('mail', 1)];
    expect(await n.pollOnce()).toEqual({ queued: 1, sent: 0, retried: 1, failed: 0 });
    expect(await n.pollOnce()).toEqual({ queued: 0, sent: 0, retried: 0, failed: 1 });
    expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 2, error: '451 try again later' });
    expect(n.totals().lastError).toBe('451 try again later');
    await n.stop();
  });

  it('records mail as failed when no mail server is configured', async () => {
    const store = new FakeStore();
    const n = startNotifier({ store, pollMs: 60_000, maxAttempts: 1, senders: { push: async () => {} } });
    store.candidates = [cand('mail', 1)];
    expect((await n.pollOnce()).failed).toBe(1);
    expect(store.rows[0]?.error).toContain('IGPMS_SMTP_URL');
    await n.stop();
  });

  it('keeps polling on its timer and survives a store error', async () => {
    const store = new FakeStore();
    let calls = 0;
    store.findCandidates = async () => {
      calls++;
      if (calls === 1) throw new Error('db down');
      return [];
    };
    const n = startNotifier({ store, pollMs: 20, senders: { push: async () => {} } });
    for (let i = 0; i < 100 && calls < 3; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(n.totals().lastError).toContain('db down');
    await n.stop();
  });
});
