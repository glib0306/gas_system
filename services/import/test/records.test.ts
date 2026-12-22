import { describe, expect, it } from '@jest/globals';
import { CsvError, csvObjects, parseCsv } from '../src/csv.js';
import { FileFormatError, parseAccessFile, parseDockFile } from '../src/records.js';
import { jobStatus, summarize } from '../src/store.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');

describe('parseCsv', () => {
  it('reads quoted fields, doubled quotes, line breaks inside quotes, CRLF and a BOM', () => {
    const text = '﻿a,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n\r\n1,,3';
    expect(parseCsv(text)).toEqual([
      { line: 1, fields: ['a', 'b', 'c'] },
      { line: 2, fields: ['x, y', 'say "hi"', 'two\nlines'] },
      { line: 5, fields: ['1', '', '3'] },
    ]);
  });

  it('keeps an empty last field and a final quoted field', () => {
    expect(parseCsv('a,\n"b"')).toEqual([
      { line: 1, fields: ['a', ''] },
      { line: 2, fields: ['b'] },
    ]);
  });

  it('refuses broken quoting and too many records', () => {
    expect(() => parseCsv('a,"b')).toThrow(new CsvError(1, 'quoted field is not closed'));
    expect(() => parseCsv('a,"b"c')).toThrow('text after a closing quote');
    expect(() => parseCsv('a,b"c"')).toThrow('quote inside an unquoted field');
    expect(() => parseCsv('a\nb\nc', 2)).toThrow('line 3: more than 2 records');
  });

  it('maps rows to header names and checks the header', () => {
    expect(csvObjects('Serial_No , Gas\nSN1, CO \n')).toEqual([{ line: 2, row: { serial_no: 'SN1', gas: 'CO' } }]);
    expect(() => csvObjects('')).toThrow('the file is empty');
    expect(() => csvObjects('a,a\n1,2')).toThrow('column a appears twice');
    expect(() => csvObjects('a,\n1,2')).toThrow('empty column name');
    expect(() => csvObjects('a,b\n1')).toThrow('line 2: 1 fields, the header has 2');
  });
});

describe('parseDockFile', () => {
  const header = 'record_type,serial_no,performed_at,gas,conc,unit,result,performed_by,cal_gas_lot,cal_gas_expiry,zero_before,zero_after,span_before,span_after,next_due';

  it('reads bump tests and calibrations, and counts record types it does not store', () => {
    const csv = [
      header,
      'bump,SN-1,2026-12-20T08:00:00+01:00,H2S,25,ppm,PASS,,,,,,,,',
      'calibration,SN-1,2026-12-20T07:30:00Z,H2S,25,ppm,adjusted,J. Smith,LOT9,2027-06-30,0.4,0,22.1,25,2027-06-20',
      'datalog,SN-1,2026-12-20T07:00:00Z,,,,,,,,,,,,',
      'alarm_event,SN-1,2026-12-20T07:00:00Z,,,,,,,,,,,,',
    ].join('\n');
    const p = parseDockFile(csv, 'dock.CSV', NOW);
    expect(p.errors).toEqual([]);
    expect(p.skipped).toEqual({ datalog: 1, alarm_event: 1 });
    expect(p.records).toEqual([
      { kind: 'bump', line: 2, serialNo: 'SN-1', performedAt: Date.parse('2026-12-20T07:00:00Z'), gas: 'H2S', conc: 25, unit: 'ppm', result: 'pass' },
      {
        kind: 'calibration',
        line: 3,
        serialNo: 'SN-1',
        performedAt: Date.parse('2026-12-20T07:30:00Z'),
        performedBy: 'J. Smith',
        gas: 'H2S',
        conc: 25,
        unit: 'ppm',
        result: 'adjusted',
        lot: 'LOT9',
        expiry: '2027-06-30',
        zeroBefore: 0.4,
        zeroAfter: 0,
        spanBefore: 22.1,
        spanAfter: 25,
        nextDue: '2027-06-20',
      },
    ]);
  });

  it('lists every problem on a bad row and keeps the good rows', () => {
    const csv = [
      header,
      'bump,,2026-12-20 08:00:00,H2S,abc,ppm,maybe,,,,,,,,',
      'calibration,SN-2,2026-12-20T08:00:00Z,CO,-1,ppm,pass,,,2027-02-30,x,,,,',
      'bump,SN-3,2026-12-21T08:00:00Z,CO,50,ppm,fail,,,,,,,,',
      'bump,SN-4,2026-12-20T08:00:00Z,CO\u0007,50,ppm,fail,,,,,,,,',
      'other,SN-4,2026-12-20T08:00:00Z,CO,50,ppm,fail,,,,,,,,',
      'bump,SN-5,2026-12-20T08:00:00.250Z,CO,1e2,ppm,fail,,,,,,,,',
    ].join('\n');
    const p = parseDockFile(csv, 'd.csv', NOW);
    expect(p.errors).toEqual([
      { line: 2, message: 'serial_no is missing; performed_at must be an ISO 8601 time with a zone, such as 2026-12-20T08:15:00Z; conc is not a number; result must be one of pass, fail' },
      { line: 3, message: 'conc cannot be negative; performed_by is missing; cal_gas_expiry must be a date, YYYY-MM-DD; zero_before is not a number' },
      { line: 4, message: 'performed_at is in the future' },
      { line: 5, message: 'gas contains control characters' },
      { line: 6, message: 'record_type must be one of bump, calibration, alarm_event, datalog' },
    ]);
    expect(p.records).toHaveLength(1);
    expect(p.records[0]).toMatchObject({ line: 7, conc: 100, performedAt: Date.parse('2026-12-20T08:00:00.250Z') });
  });

  it('reads JSON as an array or { records }, with numbers as numbers', () => {
    const rec = { record_type: 'bump', serial_no: 'SN-1', performed_at: '2026-12-20T08:00:00Z', gas: 'CO', conc: 50, unit: 'ppm', result: 'pass' };
    expect(parseDockFile(JSON.stringify([rec]), 'a.json', NOW).records).toHaveLength(1);
    const p = parseDockFile(JSON.stringify({ records: [rec, 'x', { ...rec, conc: true }, { ...rec, gas: 'x'.repeat(33) }] }), 'a.json', NOW);
    expect(p.records).toHaveLength(1);
    expect(p.errors).toEqual([
      { line: 2, message: 'record is not an object' },
      { line: 3, message: 'conc must be text or a number; conc is missing' },
      { line: 4, message: 'gas is longer than 32 characters' },
    ]);
  });

  it('refuses a file it cannot read as a whole', () => {
    expect(() => parseDockFile('{', 'a.json', NOW)).toThrow(FileFormatError);
    expect(() => parseDockFile('{"x":1}', 'a.json', NOW)).toThrow('JSON must be an array');
    expect(() => parseDockFile('[1,2,3]', 'a.json', NOW, 2)).toThrow('more than 2 records');
    expect(() => parseDockFile('a,"b', 'a.csv', NOW)).toThrow(FileFormatError);
    expect(() => parseDockFile('x', 'a.xlsx', NOW)).toThrow('only .csv and .json files are read');
  });
});

describe('parseAccessFile', () => {
  it('reads badge events and sorts them by time, keeping file order for equal times', () => {
    const csv = [
      'badge_id,event,zone_code,ts,reader',
      'B2,out,A01,2026-12-20T09:00:00Z,R1',
      'B1,in,A01,2026-12-20T08:00:00Z,',
      'B1,MUSTER,M01,2026-12-20T08:00:00Z,MP1',
      'B3,enter,A01,2026-12-20T08:00:00Z,',
    ].join('\r\n');
    const p = parseAccessFile(csv, 'access.csv', NOW);
    expect(p.records.map((r) => [r.line, r.badgeId, r.event, r.reader])).toEqual([
      [3, 'B1', 'in', null],
      [4, 'B1', 'muster', 'MP1'],
      [2, 'B2', 'out', 'R1'],
    ]);
    expect(p.errors).toEqual([{ line: 5, message: 'event must be one of in, out, muster' }]);
  });

  it('refuses other file types, broken CSV and times in the future', () => {
    expect(() => parseAccessFile('', 'a.json', NOW)).toThrow('access control files must be .csv');
    expect(() => parseAccessFile('a\n"', 'a.csv', NOW)).toThrow(FileFormatError);
    expect(parseAccessFile('badge_id,event,zone_code,ts\nB1,in,A01,2026-12-21T00:00:00Z', 'a.csv', NOW).errors).toEqual([{ line: 2, message: 'ts is in the future' }]);
  });
});

describe('job summary', () => {
  it('sets the status from the counts', () => {
    expect(jobStatus(3, 0, 0)).toBe('ok');
    expect(jobStatus(0, 0, 0)).toBe('ok');
    expect(jobStatus(1, 1, 0)).toBe('partial');
    expect(jobStatus(0, 1, 2)).toBe('partial');
    expect(jobStatus(0, 2, 0)).toBe('failed');
  });

  it('lists skipped types, repeats and errors in line order, with a limit', () => {
    expect(summarize([], {}, 0)).toBeNull();
    expect(summarize([{ line: 9, message: 'b' }, { line: 2, message: 'a' }], { datalog: 4 }, 3)).toBe(
      '4 datalog record(s) skipped: not stored by this version\n3 record(s) were already recorded\nline 2: a\nline 9: b',
    );
    const many = Array.from({ length: 205 }, (_, k) => ({ line: k + 1, message: 'bad' }));
    const s = summarize(many, {}, 0) as string;
    expect(s.split('\n')).toHaveLength(201);
    expect(s.endsWith('... and 5 more errors')).toBe(true);
  });
});
