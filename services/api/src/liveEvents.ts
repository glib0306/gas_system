/*
 * Change detection for the WebSocket events after telemetry, alarms and
 * incidents (SDD 7.4): sensor quality, gateway and controller links, plant
 * status, maintenance due and service health. ws.ts feeds these trackers from
 * the bus and from short database polls, and sends what they report.
 */

/** WebSocket channels for these events, and who may subscribe. null: anyone who may open the socket. */
export const LIVE_TOPICS = {
  sensors: null,
  plant: ['monitor.view'],
  ai: ['ai.view'],
  maintenance: ['maintenance.manage', 'device.manage', 'report.view'],
  system: ['system.admin', 'monitor.view'],
} as const satisfies Record<string, readonly string[] | null>;

export type LiveTopic = keyof typeof LIVE_TOPICS;

export const isLiveTopic = (x: unknown): x is LiveTopic => typeof x === 'string' && Object.prototype.hasOwnProperty.call(LIVE_TOPICS, x);

export function maySubscribe(topic: LiveTopic, perms: ReadonlySet<string>): boolean {
  const need = LIVE_TOPICS[topic];
  return need === null || need.some((p) => perms.has(p));
}

export interface StateChange<V> {
  key: string;
  from: V | null;
  to: V;
}

/**
 * Remembers the last state per key and reports changes. The first value seen
 * for a key is only remembered: after an API restart nothing is announced
 * for states that were already there, since clients load those through REST.
 */
export class StateTracker<V extends string> {
  private readonly last = new Map<string, V>();
  private primed = false;

  /** One update. Returns the change, or undefined if the state is the same or the key is new. */
  set(key: string, value: V): StateChange<V> | undefined {
    const prev = this.last.get(key);
    this.last.set(key, value);
    if (prev === undefined || prev === value) return undefined;
    return { key, from: prev, to: value };
  }

  /**
   * A full snapshot from a poll. Keys missing from it are forgotten. The
   * first snapshot only primes the tracker; after that a new key is a change
   * from null.
   */
  sync(entries: Iterable<[string, V]>): StateChange<V>[] {
    const out: StateChange<V>[] = [];
    const seen = new Set<string>();
    for (const [key, value] of entries) {
      seen.add(key);
      const prev = this.last.get(key);
      this.last.set(key, value);
      if (!this.primed || prev === value) continue;
      out.push({ key, from: prev ?? null, to: value });
    }
    for (const key of [...this.last.keys()]) if (!seen.has(key)) this.last.delete(key);
    this.primed = true;
    return out;
  }

  /** Forget everything; the next snapshot primes again. */
  reset(): void {
    this.last.clear();
    this.primed = false;
  }

  get size(): number {
    return this.last.size;
  }
}

export interface ServiceState {
  service: string;
  instance: string | null;
  state: 'up' | 'down';
  lastSeenAt: string;
}

/** Heartbeats every 5 s (shared startHeartbeat); a service is down after this long without one. */
export const HEARTBEAT_TIMEOUT_MS = 15_000;

/**
 * Service health from the heartbeats on the sys topic. Services are known
 * once they have sent a heartbeat since this API started.
 */
export class HealthTracker {
  private readonly services = new Map<string, { instance: string | null; lastSeen: number; state: 'up' | 'down' }>();

  constructor(private readonly timeoutMs = HEARTBEAT_TIMEOUT_MS) {}

  /** A heartbeat. Returns the change when a service that was down is back. */
  beat(service: string, instance: string | null, t: number): ServiceState | undefined {
    const cur = this.services.get(service);
    this.services.set(service, { instance, lastSeen: t, state: 'up' });
    if (cur === undefined || cur.state === 'up') return undefined;
    return this.view(service);
  }

  /** Marks services down whose heartbeat is overdue. Returns those changes. */
  check(t: number): ServiceState[] {
    const out: ServiceState[] = [];
    for (const [service, s] of this.services) {
      if (s.state === 'up' && t - s.lastSeen > this.timeoutMs) {
        s.state = 'down';
        out.push(this.view(service));
      }
    }
    return out;
  }

  list(): ServiceState[] {
    return [...this.services.keys()].sort().map((s) => this.view(s));
  }

  private view(service: string): ServiceState {
    const s = this.services.get(service) as { instance: string | null; lastSeen: number; state: 'up' | 'down' };
    return { service, instance: s.instance, state: s.state, lastSeenAt: new Date(s.lastSeen).toISOString() };
  }
}
