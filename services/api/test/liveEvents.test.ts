import { describe, expect, it } from '@jest/globals';
import { HealthTracker, maySubscribe, StateTracker } from '../src/liveEvents.js';

describe('state tracker', () => {
  it('remembers the first value of a key and reports later changes', () => {
    const t = new StateTracker<string>();
    expect(t.set('101', 'GOOD')).toBeUndefined();
    expect(t.set('101', 'GOOD')).toBeUndefined();
    expect(t.set('101', 'STALE')).toEqual({ key: '101', from: 'GOOD', to: 'STALE' });
  });

  it('primes on the first snapshot, then reports changes, new keys and forgets missing ones', () => {
    const t = new StateTracker<string>();
    expect(t.sync([['1', 'running'], ['2', 'stopped']])).toEqual([]);
    expect(t.sync([['1', 'fault'], ['2', 'stopped'], ['3', 'running']])).toEqual([
      { key: '1', from: 'running', to: 'fault' },
      { key: '3', from: null, to: 'running' },
    ]);
    expect(t.sync([['1', 'fault']])).toEqual([]);
    expect(t.size).toBe(1);
    // Key 2 was forgotten, so it comes back as new.
    expect(t.sync([['1', 'fault'], ['2', 'stopped']])).toEqual([{ key: '2', from: null, to: 'stopped' }]);
    t.reset();
    expect(t.sync([['1', 'running']])).toEqual([]);
  });
});

describe('health tracker', () => {
  it('marks a service down after the timeout and up on its next heartbeat', () => {
    const h = new HealthTracker(15_000);
    expect(h.beat('ingest', 'app-1', 0)).toBeUndefined();
    expect(h.check(10_000)).toEqual([]);
    expect(h.check(15_001)).toEqual([{ service: 'ingest', instance: 'app-1', state: 'down', lastSeenAt: new Date(0).toISOString() }]);
    expect(h.check(20_000)).toEqual([]);
    expect(h.beat('ingest', 'app-2', 21_000)).toEqual({ service: 'ingest', instance: 'app-2', state: 'up', lastSeenAt: new Date(21_000).toISOString() });
    expect(h.list().map((s) => s.state)).toEqual(['up']);
  });
});

describe('topic permissions', () => {
  it('needs the right permission for each topic', () => {
    expect(maySubscribe('sensors', new Set())).toBe(true);
    expect(maySubscribe('ai', new Set(['monitor.view']))).toBe(false);
    expect(maySubscribe('ai', new Set(['ai.view']))).toBe(true);
    expect(maySubscribe('maintenance', new Set(['report.view']))).toBe(true);
    expect(maySubscribe('system', new Set(['alarm.view']))).toBe(false);
  });
});
