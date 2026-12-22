import { promises as fsp } from 'fs';

const { mkdtemp, readdir, rmdir } = fsp;
import { tmpdir } from 'os';
import { join } from 'path';
import { Quality, type ProcessedSample } from '@igpms/shared';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { WriteBuffer, type SampleWriter } from '../src/writeBuffer.js';

class FakeWriter implements SampleWriter {
  rows: ProcessedSample[] = [];
  fail = false;
  calls = 0;
  async write(samples: ProcessedSample[]): Promise<void> {
    this.calls++;
    if (this.fail) throw new Error('database down');
    this.rows.push(...samples);
  }
}

const sample = (i: number): ProcessedSample => ({
  channelId: 1,
  ts: i,
  value: i,
  quality: Quality.GOOD,
  flags: 0,
  recvTs: i,
  source: 'live',
});
const samples = (from: number, n: number) => Array.from({ length: n }, (_, i) => sample(from + i));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'igpms-journal-'));
});
afterEach(async () => {
  await rmdir(dir, { recursive: true });
});

describe('WriteBuffer', () => {
  it('writes in batches of maxBatch', async () => {
    const w = new FakeWriter();
    const b = new WriteBuffer(w, { journalDir: dir, maxBatch: 3 });
    b.add(samples(0, 7));
    await b.flush();
    expect(w.rows.map((r) => r.ts)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(w.calls).toBe(3);
    expect(b.buffered).toBe(0);
  });

  it('keeps rows in memory while the database is down, then writes them', async () => {
    const w = new FakeWriter();
    const b = new WriteBuffer(w, { journalDir: dir });
    w.fail = true;
    b.add(samples(0, 4));
    await b.flush();
    expect(b.buffered).toBe(4);
    expect(b.stats.healthy).toBe(false);
    w.fail = false;
    await b.flush();
    expect(w.rows).toHaveLength(4);
    expect(b.stats.healthy).toBe(true);
  });

  it('spills the oldest rows to the journal past maxMemory, and replays them on recovery', async () => {
    const w = new FakeWriter();
    const b = new WriteBuffer(w, { journalDir: dir, maxMemory: 3, maxBatch: 2 });
    w.fail = true;
    b.add(samples(0, 8));
    await b.flush();
    expect(b.buffered).toBe(3);
    expect(b.stats.journaled).toBe(5);
    expect((await readdir(dir)).length).toBe(3);

    w.fail = false;
    await b.flush();
    expect(w.rows.map((r) => r.ts).sort((a, c) => a - c)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(b.stats.replayed).toBe(5);
    expect(await readdir(dir)).toEqual([]);
  });

  it('keeps memory bounded when the database works but is slower than the input', async () => {
    const w = new FakeWriter();
    const b = new WriteBuffer(w, { journalDir: dir, maxMemory: 4, maxBatch: 2 });
    // Every write lets 5 new rows arrive: input outruns the database.
    let next = 10;
    const write = w.write.bind(w);
    w.write = async (rows) => {
      await write(rows);
      if (next < 40) b.add(samples((next += 5) - 5, 5));
    };
    b.add(samples(0, 10));
    const peak: number[] = [];
    const tick = setInterval(() => peak.push(b.buffered), 0);
    await b.flush();
    clearInterval(tick);
    expect(b.stats.journaled).toBeGreaterThan(0);
    expect(Math.max(...peak, b.buffered)).toBeLessThanOrEqual(4 + 5 + 10);
    // Nothing lost, nothing written twice.
    expect(w.rows.map((r) => r.ts).sort((x, y) => x - y)).toEqual(samples(0, 40).map((r) => r.ts));
    expect(await readdir(dir)).toEqual([]);
  });

  it('stops replaying if the database fails again, and keeps the rest', async () => {
    const w = new FakeWriter();
    const b = new WriteBuffer(w, { journalDir: dir, maxMemory: 0, maxBatch: 2 });
    w.fail = true;
    b.add(samples(0, 4));
    await b.flush();
    expect((await readdir(dir)).length).toBe(2);
    // Memory is empty, so the next cycle goes straight to replay, which fails.
    await b.flush();
    expect((await readdir(dir)).length).toBe(2);
    w.fail = false;
    await b.flush();
    expect(w.rows).toHaveLength(4);
  });

  it('replays a journal left by an earlier run', async () => {
    const w = new FakeWriter();
    w.fail = true;
    const first = new WriteBuffer(w, { journalDir: dir });
    first.add(samples(0, 3));
    await first.stop();
    expect((await readdir(dir)).length).toBe(1);

    w.fail = false;
    const second = new WriteBuffer(w, { journalDir: dir });
    await second.flush();
    expect(w.rows).toHaveLength(3);
    expect(await readdir(dir)).toEqual([]);
  });

  it('flushes on its timer and writes everything on stop', async () => {
    const w = new FakeWriter();
    const b = new WriteBuffer(w, { journalDir: dir, flushMs: 10 });
    b.start();
    b.add(samples(0, 2));
    await new Promise((r) => setTimeout(r, 50));
    expect(w.rows).toHaveLength(2);
    b.add(samples(2, 1));
    await b.stop();
    expect(w.rows).toHaveLength(3);
  });
});
