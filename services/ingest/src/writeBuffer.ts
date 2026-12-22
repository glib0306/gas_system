import { promises as fsp } from 'fs';

const { mkdir, readFile, readdir, unlink, writeFile } = fsp;
import { join } from 'path';
import { silentLogger, type Logger, type ProcessedSample } from '@igpms/shared';

export interface SampleWriter {
  write(samples: ProcessedSample[]): Promise<void>;
}

export interface WriteBufferOptions {
  /** Directory for journal segments, on the application server's local disk. */
  journalDir: string;
  flushMs?: number;
  /** Rows per INSERT (SDD 6.3). */
  maxBatch?: number;
  /** Rows kept in memory while the database is down before spilling to the journal. */
  maxMemory?: number;
  logger?: Logger;
}

/**
 * Batched database writes for ingest (SDD 6.3).
 *
 * Live display and alarms never wait for this buffer. When the database is
 * unavailable, rows stay in memory up to maxMemory, and the oldest rows then
 * spill to journal segment files on local disk. Once a write succeeds again,
 * the journal is replayed oldest first. No row is dropped while the disk has
 * space.
 *
 * Gateways cannot hold the data for us here: they receive their MQTT
 * acknowledgment from the broker, not from ingest, so ingest has to keep it.
 */
export class WriteBuffer {
  private memory: ProcessedSample[] = [];
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private segment = 0;
  private journalReady = false;
  /** True at start-up (journal left by an earlier run) and after each spill. */
  private journalPending = true;
  /** Set once the "slower than the input" warning is logged, until the backlog clears. */
  private slowWarned = false;
  readonly stats = { written: 0, journaled: 0, replayed: 0, failures: 0, healthy: true };
  private readonly flushMs: number;
  private readonly maxBatch: number;
  private readonly maxMemory: number;
  private readonly log: Logger;

  constructor(
    private readonly writer: SampleWriter,
    private readonly opts: WriteBufferOptions,
  ) {
    this.flushMs = opts.flushMs ?? 500;
    this.maxBatch = opts.maxBatch ?? 5000;
    this.maxMemory = opts.maxMemory ?? 600_000;
    this.log = opts.logger ?? silentLogger;
  }

  get buffered(): number {
    return this.memory.length;
  }

  add(samples: readonly ProcessedSample[]): void {
    for (const s of samples) this.memory.push(s);
    if (this.memory.length >= this.maxBatch) void this.flush();
  }

  start(): void {
    this.timer ??= setInterval(() => void this.flush(), this.flushMs);
  }

  /** Stops the timer and writes everything. Rows that cannot be written go to the journal. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
    while (this.memory.length > 0 && this.stats.healthy) await this.flush();
    if (this.memory.length > 0) await this.spill(this.memory.length);
  }

  /** One flush cycle. Concurrent calls share the running cycle. */
  flush(): Promise<void> {
    this.flushing ??= this.flushCycle().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async flushCycle(): Promise<void> {
    while (this.memory.length > 0) {
      const batch = this.memory.slice(0, this.maxBatch);
      try {
        await this.writer.write(batch);
      } catch (err) {
        this.markFailure(err);
        if (this.memory.length > this.maxMemory) await this.spill(this.memory.length - this.maxMemory);
        return;
      }
      this.memory.splice(0, batch.length);
      this.stats.written += batch.length;
      this.markHealthy();
      // The database works but is slower than the input. Memory must stay
      // bounded here too, or ingest runs out of it and the live path stops
      // with it. Spilling only between writes keeps the in-flight batch safe.
      if (this.memory.length > this.maxMemory) {
        if (!this.slowWarned) this.log.warn('database writes are slower than the input; the backlog goes to the journal', { buffered: this.memory.length });
        this.slowWarned = true;
        await this.spill(this.memory.length - this.maxMemory);
      }
    }
    this.slowWarned = false;
    await this.replayJournal();
  }

  private markFailure(err: unknown): void {
    this.stats.failures++;
    if (this.stats.healthy) this.log.error('database write failed, buffering', { error: String(err) });
    this.stats.healthy = false;
  }

  private markHealthy(): void {
    if (!this.stats.healthy) this.log.info('database writes recovered');
    this.stats.healthy = true;
  }

  /** Moves the oldest `count` rows from memory to journal segments. */
  private async spill(count: number): Promise<void> {
    await this.ensureJournalDir();
    const rows = this.memory.splice(0, count);
    for (let i = 0; i < rows.length; i += this.maxBatch) {
      const chunk = rows.slice(i, i + this.maxBatch);
      const name = `${Date.now().toString().padStart(15, '0')}-${(this.segment++).toString().padStart(9, '0')}.json`;
      await writeFile(join(this.opts.journalDir, name), JSON.stringify(chunk));
      this.stats.journaled += chunk.length;
    }
    this.journalPending = true;
    this.log.warn('spilled rows to journal', { rows: rows.length });
  }

  private async replayJournal(): Promise<void> {
    if (!this.journalPending) return;
    await this.ensureJournalDir();
    const files = (await readdir(this.opts.journalDir)).filter((f) => f.endsWith('.json')).sort();
    for (const f of files) {
      const path = join(this.opts.journalDir, f);
      const rows = JSON.parse(await readFile(path, 'utf8')) as ProcessedSample[];
      try {
        await this.writer.write(rows);
      } catch (err) {
        this.markFailure(err);
        return;
      }
      await unlink(path);
      this.stats.replayed += rows.length;
      this.stats.written += rows.length;
    }
    this.journalPending = false;
  }

  private async ensureJournalDir(): Promise<void> {
    if (this.journalReady) return;
    await mkdir(this.opts.journalDir, { recursive: true });
    this.journalReady = true;
  }
}
