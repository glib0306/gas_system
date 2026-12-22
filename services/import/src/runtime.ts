import { createHash } from 'crypto';
import { promises as fsp } from 'fs';
import { basename, join } from 'path';
import type { Logger } from '@igpms/shared';
import { FileFormatError, parseAccessFile, parseDockFile } from './records.js';
import type { FileInfo, ImportKind, ImportStore, JobResult } from './store.js';

/**
 * Scans the inbox for files and imports them (SRS 7.3).
 *
 *   <inbox>/dock/<source>/<file>.csv|.json     docking station exports
 *   <inbox>/access/<source>/<file>.csv         access control exports
 *
 * <source> is the dock station or access control system ID, recorded on the
 * import job. A file is read only once it has not changed for settleMs, so a
 * copy in progress is not picked up. Afterwards it is moved to
 *   <archive>/<kind>/<source>/<YYYY-MM-DD>/<hash prefix>-<name>
 * or, if it could not be read at all, to the same path under <rejected> with a
 * <name>.reason.txt beside it. If the database is down the file stays where it
 * is and is tried again on the next scan.
 */
export interface ImporterOptions {
  store: ImportStore;
  inbox: string;
  archive: string;
  rejected: string;
  scanMs?: number;
  settleMs?: number;
  maxBytes?: number;
  now?: () => number;
  logger: Logger;
}

export interface ImportTotals {
  files: number;
  ok: number;
  partial: number;
  failed: number;
  duplicates: number;
  rowsOk: number;
  rowsFailed: number;
  lastScanAt: number | null;
  lastError: string | null;
}

export interface FileOutcome {
  path: string;
  kind: ImportKind;
  source: string;
  result: JobResult | { status: 'duplicate'; jobId: number | null } | { status: 'rejected'; jobId: number | null; reason: string };
}

const KIND_DIRS: [string, ImportKind][] = [
  ['dock', 'dock'],
  ['access', 'access_control'],
];
const SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Names a copying tool uses while it writes, and hidden files. */
const IN_PROGRESS = /^\.|\.(part|tmp|partial|crdownload)$/i;

async function moveFile(from: string, toDir: string, name: string): Promise<string> {
  await fsp.mkdir(toDir, { recursive: true });
  let to = join(toDir, name);
  for (let n = 1; await exists(to); n++) to = join(toDir, `${n}-${name}`);
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fsp.copyFile(from, to);
    await fsp.unlink(from);
  }
  return to;
}

async function exists(path: string): Promise<boolean> {
  try {
    await fsp.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listDirs(path: string): Promise<string[]> {
  try {
    return (await fsp.readdir(path, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export function startImporter(opts: ImporterOptions) {
  const now = opts.now ?? Date.now;
  const settleMs = opts.settleMs ?? 10_000;
  const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024;
  const log = opts.logger;
  const totals: ImportTotals = { files: 0, ok: 0, partial: 0, failed: 0, duplicates: 0, rowsOk: 0, rowsFailed: 0, lastScanAt: null, lastError: null };

  const day = () => new Date(now()).toISOString().slice(0, 10);

  async function processFile(path: string, kind: ImportKind, source: string): Promise<FileOutcome | null> {
    const name = basename(path);
    const stat = await fsp.stat(path);
    if (!stat.isFile() || now() - stat.mtimeMs < settleMs) return null;
    const kindDir = kind === 'dock' ? 'dock' : 'access';
    const reject = async (sha256: string, reason: string, record: boolean): Promise<FileOutcome> => {
      const file: FileInfo = { kind, fileName: name, sha256, source };
      const jobId = record ? await opts.store.recordFailed(file, reason) : null;
      const dir = join(opts.rejected, kindDir, source, day());
      const moved = await moveFile(path, dir, `${sha256.slice(0, 12)}-${name}`);
      await fsp.writeFile(`${moved}.reason.txt`, `${reason}\n`, 'utf8');
      totals.failed++;
      log.warn('import file rejected', { file: name, kind, source, reason });
      return { path, kind, source, result: { status: 'rejected', jobId: jobId === 'duplicate' ? null : jobId, reason } };
    };

    if (stat.size > maxBytes) return reject('size-' + String(stat.size).padStart(7, '0'), `the file is larger than ${maxBytes} bytes`, false);
    const bytes = await fsp.readFile(path);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const earlier = await opts.store.findJob(kind, sha256);
    if (earlier !== null) {
      await moveFile(path, join(opts.archive, kindDir, source, day()), `duplicate-of-job-${earlier}-${name}`);
      totals.duplicates++;
      log.info('import file already imported', { file: name, kind, source, jobId: earlier });
      return { path, kind, source, result: { status: 'duplicate', jobId: earlier } };
    }
    const text = bytes.toString('utf8');
    if (text.includes('�')) return reject(sha256, 'the file is not UTF-8 text', true);

    let result: JobResult | 'duplicate';
    try {
      const fileInfo: FileInfo = { kind, fileName: name, sha256, source };
      result =
        kind === 'dock'
          ? await opts.store.importDock(fileInfo, parseDockFile(text, name, now()))
          : await opts.store.importAccess(fileInfo, parseAccessFile(text, name, now()));
    } catch (err) {
      if (err instanceof FileFormatError) return reject(sha256, err.message, true);
      throw err;
    }
    if (result === 'duplicate') {
      await moveFile(path, join(opts.archive, kindDir, source, day()), `duplicate-${name}`);
      totals.duplicates++;
      return { path, kind, source, result: { status: 'duplicate', jobId: null } };
    }
    await moveFile(path, join(opts.archive, kindDir, source, day()), `${sha256.slice(0, 12)}-${name}`);
    totals[result.status]++;
    totals.rowsOk += result.rowsOk;
    totals.rowsFailed += result.rowsFailed;
    const level = result.status === 'ok' ? 'info' : 'warn';
    log[level]('import file done', { file: name, kind, source, jobId: result.jobId, status: result.status, rowsOk: result.rowsOk, rowsFailed: result.rowsFailed, already: result.already });
    return { path, kind, source, result };
  }

  /** One pass over the inbox. Files are taken oldest name first within a source. */
  async function scanOnce(): Promise<FileOutcome[]> {
    const outcomes: FileOutcome[] = [];
    for (const [dir, kind] of KIND_DIRS) {
      for (const source of await listDirs(join(opts.inbox, dir))) {
        if (!SOURCE_NAME.test(source)) {
          log.warn('import source folder name not allowed; skipped', { folder: source });
          continue;
        }
        const sourceDir = join(opts.inbox, dir, source);
        const entries = (await fsp.readdir(sourceDir, { withFileTypes: true })).filter((e) => e.isFile() && !IN_PROGRESS.test(e.name)).map((e) => e.name).sort();
        for (const name of entries) {
          try {
            const o = await processFile(join(sourceDir, name), kind, source);
            if (o !== null) {
              totals.files++;
              outcomes.push(o);
            }
          } catch (err) {
            // Most likely the database is down: leave the file for the next scan.
            totals.lastError = (err as Error).message;
            log.error('import file failed; will retry', { file: name, kind, source, err: (err as Error).message });
          }
        }
      }
    }
    totals.lastScanAt = now();
    return outcomes;
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const tick = () => {
    running = scanOnce()
      .catch((err) => {
        totals.lastError = (err as Error).message;
        log.error('import scan failed', { err: (err as Error).message });
      })
      .then(() => {
        if (!stopped) timer = setTimeout(tick, opts.scanMs ?? 30_000);
      });
  };
  if (opts.scanMs !== 0) tick();

  return {
    scanOnce,
    totals: () => ({ ...totals }),
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await running;
    },
  };
}
