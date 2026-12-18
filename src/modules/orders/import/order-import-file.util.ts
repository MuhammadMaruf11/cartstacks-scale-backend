import { createHash } from 'node:crypto';
import { parse } from 'csv-parse/sync';

export const IMPORT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const IMPORT_MAX_ROWS = 2000;
export const IMPORT_MAX_COLUMNS = 40;
export const IMPORT_MAX_FIELD_BYTES = 8 * 1024;
// Upper bound on physical records READ (data rows + blank lines + header). Blank lines no longer vanish inside the CSV
// library (11DD), so this keeps a file made of millions of empty lines from being materialised in memory.
export const IMPORT_MAX_RECORDS = 20000;
const MAX_FIELD_BYTES = IMPORT_MAX_FIELD_BYTES;

export class ImportFileError extends Error {}

export interface ParsedImportFile {
  headers: string[];
  rows: Record<string, string>[];
  // 11DD: the ORIGINAL row number of each entry of `rows` (same index): its 1-based position among the file's records,
  // as a spreadsheet shows it, so the header is row 1 and blank lines still count. A record that spans several lines
  // (a quoted cell with a line break) is one row. Always set by parseImportCsv; optional only so test doubles that
  // build a ParsedImportFile by hand keep compiling (consumers fall back to index + 2).
  rowNumbers?: number[];
  fileHash: string;
}

// Magic numbers of common non-CSV containers. A renamed .xlsx/.zip/.pdf/.exe/image is rejected by CONTENT, whatever
// its extension or the Content-Type the client claimed.
const BINARY_SIGNATURES: { name: string; bytes: number[] }[] = [
  { name: 'ZIP/XLSX', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { name: 'ZIP/XLSX', bytes: [0x50, 0x4b, 0x05, 0x06] },
  { name: 'PDF', bytes: [0x25, 0x50, 0x44, 0x46] },
  { name: 'legacy Excel (OLE)', bytes: [0xd0, 0xcf, 0x11, 0xe0] },
  { name: 'PNG', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { name: 'JPEG', bytes: [0xff, 0xd8, 0xff] },
  { name: 'GIF', bytes: [0x47, 0x49, 0x46, 0x38] },
  { name: 'Windows executable', bytes: [0x4d, 0x5a] },
  { name: 'gzip', bytes: [0x1f, 0x8b] },
];

export function validateImportUpload(file: { originalname?: string; size?: number; buffer?: Buffer } | undefined): Buffer {
  if (!file || !file.buffer) throw new ImportFileError('No file was uploaded');
  const buf = file.buffer;
  if (buf.length === 0) throw new ImportFileError('The file is empty');
  if (buf.length > IMPORT_MAX_BYTES) {
    throw new ImportFileError(`The file is larger than ${IMPORT_MAX_BYTES / (1024 * 1024)} MB`);
  }
  const name = (file.originalname ?? '').toLowerCase();
  if (!name.endsWith('.csv')) {
    throw new ImportFileError('Only .csv files are supported (XLSX is not supported yet)');
  }
  for (const sig of BINARY_SIGNATURES) {
    if (sig.bytes.every((b, i) => buf[i] === b)) {
      throw new ImportFileError(`This file is a ${sig.name} file, not a CSV text file`);
    }
  }
  if (buf.includes(0)) throw new ImportFileError('The file contains binary data and is not a valid CSV');
  return buf;
}

// Text decode (UTF-8, optional BOM) + CSV parse + structural limits. Every failure is a safe, user-readable message.
export function parseImportCsv(buf: Buffer): ParsedImportFile {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new ImportFileError('The file is not valid UTF-8 text. Save it as "CSV UTF-8" and try again');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  // 11DD: blank lines are NOT skipped by the parser (skip_empty_lines used to drop them, which silently shifted every
  // later row number). Every record is returned, rows may have any width at this stage, and both are checked below so
  // that a blank line is skipped but still counted, and a malformed row is rejected BY ROW NUMBER (never by content).
  let records: string[][];
  try {
    records = parse(text, {
      columns: false,
      relax_column_count: true,
      trim: false,
      max_record_size: MAX_FIELD_BYTES * IMPORT_MAX_COLUMNS,
      to: IMPORT_MAX_RECORDS + 1,
    }) as string[][];
  } catch {
    // Never echo the parser's message (it can include row content).
    throw new ImportFileError('The CSV could not be read: check quotes and that every row has the same number of columns');
  }
  if (records.length > IMPORT_MAX_RECORDS) {
    throw new ImportFileError(`Too many rows or blank lines (the limit is ${IMPORT_MAX_ROWS} data rows per file)`);
  }

  const isBlank = (cells: string[]) => cells.length <= 1 && (cells[0] ?? '').trim() === '';
  const headerIdx = records.findIndex((c) => !isBlank(c));
  const dataIdx: number[] = [];
  for (let i = headerIdx + 1; headerIdx >= 0 && i < records.length; i++) {
    if (!isBlank(records[i])) dataIdx.push(i);
  }
  if (headerIdx < 0 || dataIdx.length === 0) {
    throw new ImportFileError('The file needs a header row and at least one data row');
  }

  const headers = records[headerIdx].map((h) => h.trim().toLowerCase());
  if (headers.length > IMPORT_MAX_COLUMNS) throw new ImportFileError(`Too many columns (max ${IMPORT_MAX_COLUMNS})`);
  if (headers.some((h) => !h)) throw new ImportFileError('The header row contains an empty column name');
  const dup = headers.find((h, i) => headers.indexOf(h) !== i);
  if (dup) throw new ImportFileError(`Duplicate column "${dup.slice(0, 40)}"`);

  if (dataIdx.length > IMPORT_MAX_ROWS) {
    throw new ImportFileError(`Too many rows (${dataIdx.length}); the limit is ${IMPORT_MAX_ROWS} per file`);
  }
  // NEVER truncate: a clipped `items` value would silently drop order lines yet still pass validation. An oversized
  // field rejects the whole file with a safe message (row + column only, never the value). Size is measured in UTF-8
  // BYTES, not UTF-16 code units, so multi-byte text cannot slip past the limit.
  const rowNumbers: number[] = [];
  const rows = dataIdx.map((idx) => {
    const cells = records[idx];
    const rowNo = idx + 1; // 1-based position in the file, blank lines included
    if (cells.length !== headers.length) {
      throw new ImportFileError(
        `Row ${rowNo} has ${cells.length} column(s) but the header has ${headers.length}. Check quotes and commas; nothing was imported`,
      );
    }
    rowNumbers.push(rowNo);
    const o: Record<string, string> = {};
    headers.forEach((h, i) => {
      const v = cells[i] ?? '';
      if (Buffer.byteLength(v, 'utf8') > MAX_FIELD_BYTES) {
        throw new ImportFileError(
          `Row ${rowNo}, column "${h.slice(0, 40)}" is larger than ${MAX_FIELD_BYTES} bytes. Shorten it or split the order; nothing was imported`,
        );
      }
      o[h] = v;
    });
    return o;
  });
  const fileHash = createHash('sha256').update(buf).digest('hex');
  return { headers, rows, rowNumbers, fileHash };
}

export function missingColumns(headers: string[], required: readonly string[]): string[] {
  return required.filter((c) => !headers.includes(c));
}
