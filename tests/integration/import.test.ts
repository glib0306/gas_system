import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createIgpmsPool } from '@igpms/shared';
import { MysqlImportStore, startImporter } from '../../services/import/src/index.js';
import { lockTestDatabase, resetDatabase } from '../support/db.js';

/**
 * Import service against real MySQL 8.4 and a real folder tree.
 * DESTRUCTIVE: empties igpms_db. Runs only with IGPMS_TEST_MYSQL_URL and
 * IGPMS_TEST_DB_DESTRUCTIVE=1. The importer connects with an account that
 * holds only igpms_import_role, so a missing grant fails the test.
 */
const url = process.env.IGPMS_TEST_MYSQL_URL;
const enabled = url !== undefined && process.env.IGPMS_TEST_DB_DESTRUCTIVE === '1';
const NOW = Date.parse('2026-12-20T12:00:00Z');
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

const DOCK_HEADER = 'record_type,serial_no,performed_at,gas,conc,unit,result,performed_by,cal_gas_lot,cal_gas_expiry,zero_before,zero_after,span_before,span_after,next_due';

(enabled ? describe : describe.skip)('import service', () => {
  let pool: Pool;
  let importPool: Pool;
  let unlock: (() => Promise<void>) | undefined;
  let root: string;
  let dirs: { inbox: string; archive: string; rejected: string };

  const importer = (settleMs = 0, now = () => NOW) =>
    startImporter({ store: new MysqlImportStore(importPool), ...dirs, scanMs: 0, settleMs, now, logger: quiet });
  const drop = (kind: 'dock' | 'access', source: string, name: string, text: string) => {
    const dir = join(dirs.inbox, kind, source);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, text);
    // Old enough to pass the settle time unless a test says otherwise.
    utimesSync(path, new Date(NOW - 60_000), new Date(NOW - 60_000));
    return path;
  };
  const q = async (sql: string) => (await pool.query<RowDataPacket[]>(sql))[0];
  const files = (dir: string): string[] =>
    existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)).map((f) => `${e.name}/${f}`) : [e.name])) : [];

  beforeAll(async () => {
    pool = createIgpmsPool(url as string);
    unlock = await lockTestDatabase(pool);
    await pool.query("CREATE USER IF NOT EXISTS 'igpms_test_import'@'%' IDENTIFIED BY 'test-only-password'");
    await pool.query("GRANT 'igpms_import_role' TO 'igpms_test_import'@'%'");
    await pool.query("SET DEFAULT ROLE ALL TO 'igpms_test_import'@'%'");
    const u = new URL(url as string);
    u.username = 'igpms_test_import';
    u.password = 'test-only-password';
    importPool = createIgpmsPool(u.toString(), { ssl: { rejectUnauthorized: false } });
  }, 620_000);
  afterAll(async () => {
    await importPool?.end();
    await pool?.query("DROP USER IF EXISTS 'igpms_test_import'@'%'");
    await unlock?.();
    await pool?.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Site','chemical_plant'), (2,'S02','Other site','warehouse')`);
    await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area'), (2,1,'A02','Tank farm'), (3,1,'M01','Muster point'), (4,2,'A01','Other A01')`);
    await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, serial_no, status) VALUES
      (1,'S01-A01-PT-001','PT',1,'SN-1','active'), (2,'S01-A01-PT-002','PT',1,'SN-DUP','active'), (3,'S01-A01-PT-003','PT',1,'SN-DUP','active'),
      (4,'S01-A01-PT-004','PT',1,'SN-OLD','retired')`);
    await pool.query(`INSERT INTO workers (id, employee_no, full_name, badge_id, facility_id) VALUES (1,'E1','Worker One','B1',1), (2,'E2','Worker Two','B2',1)`);
    root = mkdtempSync(join(tmpdir(), 'igpms-import-'));
    dirs = { inbox: join(root, 'inbox'), archive: join(root, 'archive'), rejected: join(root, 'rejected') };
  });
  afterEach(() => rmdirSync(root, { recursive: true }));

  it('imports a dock file, links each record to its job and device, and archives the file', async () => {
    drop(
      'dock',
      'DOCK-01',
      'export-1.csv',
      [
        DOCK_HEADER,
        'bump,SN-1,2026-12-20T08:00:00Z,H2S,25,ppm,pass,,,,,,,,',
        'calibration,SN-1,2026-12-19T08:00:00Z,H2S,25,ppm,adjusted,J. Smith,LOT9,2027-06-30,0.4,0,22.1,25,2027-06-19',
        'bump,SN-DUP,2026-12-20T08:00:00Z,H2S,25,ppm,pass,,,,,,,,',
        'bump,SN-OLD,2026-12-20T08:00:00Z,H2S,25,ppm,pass,,,,,,,,',
        'bump,SN-9,2026-12-20T08:00:00Z,H2S,25,ppm,pass,,,,,,,,',
        'bump,SN-1,yesterday,H2S,25,ppm,pass,,,,,,,,',
        'datalog,SN-1,2026-12-20T08:00:00Z,,,,,,,,,,,,',
      ].join('\n'),
    );
    const out = await importer().scanOnce();
    expect(out).toHaveLength(1);
    expect(out[0]?.result).toMatchObject({ status: 'partial', rowsOk: 2, rowsFailed: 4, already: 0 });

    const [job] = await q('SELECT * FROM import_jobs');
    expect(job).toMatchObject({ kind: 'dock', file_name: 'export-1.csv', source: 'DOCK-01', status: 'partial', rows_ok: 2, rows_failed: 4 });
    expect(job?.file_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(job?.finished_at).not.toBeNull();
    expect(String(job?.error_summary).split('\n')).toEqual([
      '1 datalog record(s) skipped: not stored by this version',
      'line 4: serial number SN-DUP matches 2 devices',
      'line 5: no device has serial number SN-OLD',
      'line 6: no device has serial number SN-9',
      'line 7: performed_at must be an ISO 8601 time with a zone, such as 2026-12-20T08:15:00Z',
    ]);
    expect(await q('SELECT device_id, gas, result, source, import_job_id FROM bump_tests')).toEqual([{ device_id: 1, gas: 'H2S', result: 'pass', source: 'dock_import', import_job_id: job?.id }]);
    const [cal] = await q('SELECT * FROM calibration_records');
    expect(cal).toMatchObject({ device_id: 1, performed_by: 'J. Smith', cal_gas: 'H2S', cal_gas_lot: 'LOT9', zero_before: 0.4, span_after: 25, result: 'adjusted', source: 'dock_import', import_job_id: job?.id });

    expect(files(dirs.inbox)).toEqual([]);
    const archived = files(dirs.archive);
    expect(archived).toEqual([expect.stringMatching(/^dock\/DOCK-01\/2026-12-20\/[0-9a-f]{12}-export-1\.csv$/)]);
  });

  it('skips a file it has seen and records repeated rows only once', async () => {
    const rows = [DOCK_HEADER, 'bump,SN-1,2026-12-20T08:00:00Z,CO,50,ppm,pass,,,,,,,,'];
    drop('dock', 'DOCK-01', 'a.csv', rows.join('\n'));
    await importer().scanOnce();
    drop('dock', 'DOCK-01', 'a-again.csv', rows.join('\n'));
    // Same records again plus one new: a dock that exports overlapping periods.
    drop('dock', 'DOCK-01', 'b.json', JSON.stringify([
      { record_type: 'bump', serial_no: 'SN-1', performed_at: '2026-12-20T08:00:00Z', gas: 'CO', conc: 50, unit: 'ppm', result: 'pass' },
      { record_type: 'bump', serial_no: 'SN-1', performed_at: '2026-12-20T09:00:00Z', gas: 'CO', conc: 50, unit: 'ppm', result: 'fail' },
    ]));
    const out = await importer().scanOnce();
    expect(out.map((o) => o.result.status)).toEqual(['duplicate', 'ok']);
    expect(out[1]?.result).toMatchObject({ rowsOk: 1, already: 1 });
    expect((await q('SELECT COUNT(*) AS n FROM bump_tests'))[0]?.n).toBe(2);
    expect((await q('SELECT COUNT(*) AS n FROM import_jobs'))[0]?.n).toBe(2);
    expect(files(dirs.archive).some((f) => /duplicate-of-job-\d+-a-again\.csv$/.test(f))).toBe(true);
  });

  it('rejects a file it cannot read, records why, and leaves files still being written', async () => {
    drop('dock', 'DOCK-01', 'broken.csv', `${DOCK_HEADER}\nbump,"SN-1`);
    drop('dock', 'DOCK-01', 'latin1.csv', '');
    writeFileSync(join(dirs.inbox, 'dock', 'DOCK-01', 'latin1.csv'), Buffer.from([0x61, 0x0a, 0xe9, 0x0a]));
    utimesSync(join(dirs.inbox, 'dock', 'DOCK-01', 'latin1.csv'), new Date(NOW - 60_000), new Date(NOW - 60_000));
    drop('dock', 'DOCK-01', 'copying.csv.part', 'x');
    drop('dock', 'bad name!', 'x.csv', 'x');
    const fresh = drop('dock', 'DOCK-01', 'fresh.csv', DOCK_HEADER);
    utimesSync(fresh, new Date(NOW), new Date(NOW));

    const out = await importer(10_000).scanOnce();
    expect(out.map((o) => [o.path.split(/[\\/]/).pop(), o.result.status])).toEqual([
      ['broken.csv', 'rejected'],
      ['latin1.csv', 'rejected'],
    ]);
    expect(await q('SELECT file_name, status, rows_ok, error_summary FROM import_jobs ORDER BY id')).toEqual([
      { file_name: 'broken.csv', status: 'failed', rows_ok: 0, error_summary: 'line 2: quoted field is not closed' },
      { file_name: 'latin1.csv', status: 'failed', rows_ok: 0, error_summary: 'the file is not UTF-8 text' },
    ]);
    const rejected = files(dirs.rejected).sort();
    expect(rejected).toHaveLength(4);
    const reason = rejected.find((f) => f.endsWith('broken.csv.reason.txt')) as string;
    expect(readFileSync(join(dirs.rejected, reason), 'utf8')).toBe('line 2: quoted field is not closed\n');
    expect(files(dirs.inbox).sort()).toEqual(['DOCK-01/copying.csv.part', 'DOCK-01/fresh.csv', 'bad name!/x.csv'].map((f) => `dock/${f}`));
  });

  it('tracks who is in which zone from badge events', async () => {
    drop(
      'access',
      'ACS-1',
      'events.csv',
      [
        'badge_id,event,zone_code,ts,reader',
        'B1,in,A01,2026-12-20T08:00:00Z,R1',
        'B1,in,A02,2026-12-20T09:00:00Z,R2', // closes the A01 entry
        'B2,in,A01,2026-12-20T08:30:00Z,R1',
        'B2,out,A01,2026-12-20T10:00:00Z,R1',
        'B2,out,A02,2026-12-20T10:05:00Z,R2', // never entered A02
        'B1,muster,M01,2026-12-20T11:00:00Z,MP1',
        'B9,in,A01,2026-12-20T08:00:00Z,R1',
        'B1,in,ZZ9,2026-12-20T08:00:00Z,R1',
      ].join('\n'),
    );
    const out = await importer().scanOnce();
    expect(out[0]?.result).toMatchObject({ status: 'partial', rowsOk: 5, rowsFailed: 3 });
    expect(await q('SELECT worker_id, zone_id, entered_at, exited_at, source FROM zone_presence ORDER BY worker_id, entered_at')).toEqual([
      { worker_id: 1, zone_id: 1, entered_at: '2026-12-20 08:00:00.000', exited_at: '2026-12-20 09:00:00.000', source: 'badge' },
      { worker_id: 1, zone_id: 2, entered_at: '2026-12-20 09:00:00.000', exited_at: '2026-12-20 11:00:00.000', source: 'badge' },
      { worker_id: 1, zone_id: 3, entered_at: '2026-12-20 11:00:00.000', exited_at: null, source: 'muster' },
      { worker_id: 2, zone_id: 1, entered_at: '2026-12-20 08:30:00.000', exited_at: '2026-12-20 10:00:00.000', source: 'badge' },
    ]);
    const [job] = await q('SELECT kind, error_summary FROM import_jobs');
    expect(job?.kind).toBe('access_control');
    expect(String(job?.error_summary).split('\n')).toEqual([
      'line 6: exit from zone A02 with no open entry for badge B2',
      'line 8: badge B9 is not registered to a worker',
      'line 9: zone ZZ9 does not exist at the worker\'s facility',
    ]);

    // The same events in a later export change nothing.
    drop('access', 'ACS-1', 'events-2.csv', 'badge_id,event,zone_code,ts\nB1,in,A01,2026-12-20T08:00:00Z\nB2,out,A01,2026-12-20T10:00:00Z');
    expect((await importer().scanOnce())[0]?.result).toMatchObject({ status: 'ok', rowsOk: 0, already: 2 });
    expect((await q('SELECT COUNT(*) AS n FROM zone_presence'))[0]?.n).toBe(4);
  });

  it('leaves the file in place when the database cannot be reached, and imports it later', async () => {
    const path = drop('dock', 'DOCK-01', 'a.csv', `${DOCK_HEADER}\nbump,SN-1,2026-12-20T08:00:00Z,CO,50,ppm,pass,,,,,,,,`);
    const errors: string[] = [];
    const deadPool = createIgpmsPool('mysql://nobody@127.0.0.1:1/igpms_db', { connectTimeout: 1000 });
    try {
      const dead = startImporter({ store: new MysqlImportStore(deadPool), ...dirs, scanMs: 0, settleMs: 0, now: () => NOW, logger: { ...quiet, error: (m: string) => errors.push(m) } });
      expect(await dead.scanOnce()).toEqual([]);
      expect(dead.totals().lastError).toMatch(/ECONNREFUSED|connect/);
    } finally {
      await deadPool.end();
    }
    expect(errors).toEqual(['import file failed; will retry']);
    expect(existsSync(path)).toBe(true);
    expect((await importer().scanOnce())[0]?.result.status).toBe('ok');
  });
});
