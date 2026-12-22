/**
 * A small RFC 4180 CSV reader: quoted fields, doubled quotes, CRLF or LF line
 * ends, and a leading byte order mark. Each record carries the line it starts
 * on, so errors can point at the right place in the file.
 */
export interface CsvRecord {
  line: number;
  fields: string[];
}

export class CsvError extends Error {
  constructor(readonly line: number, message: string) {
    super(`line ${line}: ${message}`);
    this.name = 'CsvError';
  }
}

export function parseCsv(text: string, maxRecords = 200_000): CsvRecord[] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const out: CsvRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let fieldStarted = false;
  let line = 1;
  let recordLine = 1;
  let i = 0;
  const endField = () => {
    fields.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRecord = () => {
    endField();
    // A blank line is not a record.
    if (!(fields.length === 1 && fields[0] === '')) {
      if (out.length >= maxRecords) throw new CsvError(recordLine, `more than ${maxRecords} records`);
      out.push({ line: recordLine, fields });
    }
    fields = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        const next = text[i];
        if (next !== undefined && next !== ',' && next !== '\r' && next !== '\n') throw new CsvError(line, 'text after a closing quote');
        continue;
      }
      if (ch === '\n') line++;
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      if (fieldStarted || field !== '') throw new CsvError(line, 'quote inside an unquoted field');
      quoted = true;
      fieldStarted = true;
      i++;
      continue;
    }
    if (ch === ',') {
      endField();
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRecord();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      line++;
      recordLine = line;
      continue;
    }
    field += ch;
    fieldStarted = true;
    i++;
  }
  if (quoted) throw new CsvError(recordLine, 'quoted field is not closed');
  if (field !== '' || fields.length > 0 || fieldStarted) endRecord();
  return out;
}

/** Rows as objects keyed by the lower-case header names. */
export function csvObjects(text: string, maxRecords?: number): { line: number; row: Record<string, string> }[] {
  const records = parseCsv(text, maxRecords === undefined ? undefined : maxRecords + 1);
  const first = records[0];
  if (first === undefined) throw new CsvError(1, 'the file is empty');
  const header = first.fields.map((h) => h.trim().toLowerCase());
  const seen = new Set<string>();
  for (const h of header) {
    if (h === '') throw new CsvError(1, 'empty column name in the header');
    if (seen.has(h)) throw new CsvError(1, `column ${h} appears twice`);
    seen.add(h);
  }
  return records.slice(1).map((r) => {
    if (r.fields.length !== header.length) throw new CsvError(r.line, `${r.fields.length} fields, the header has ${header.length}`);
    const row: Record<string, string> = {};
    header.forEach((h, k) => (row[h] = (r.fields[k] ?? '').trim()));
    return { line: r.line, row };
  });
}
