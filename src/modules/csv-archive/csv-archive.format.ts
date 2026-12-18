/**
 * PHASE 09A — CSV dialect for the order CSV archive (PURE: no Nest / Prisma / file-system imports).
 *
 * The archive must be readable in a spreadsheet AND reconstructable by a program, so every rule here is reversible:
 *   - UTF-8 with a BOM, CRLF line endings, RFC 4180 quoting (cells with comma, quote, CR or LF are quoted, quotes doubled);
 *   - NULL is an UNQUOTED empty cell, the empty STRING is a QUOTED empty cell ("") — a strict reader can tell them apart;
 *   - dates are ISO 8601 UTC with milliseconds; money is exact decimal text with the column's scale ("100.00"); Json is canonical
 *     (sorted keys) JSON text; booleans are true / false;
 *   - formula injection: a TEXT cell whose first character (after any leading apostrophes) is = + - @ TAB or CR gets ONE
 *     apostrophe prepended, so spreadsheets show text instead of running a formula. Undo with `unescapeFormula`: strip one
 *     leading apostrophe when the cell matches /^'+[=+\-@\t\r]/. A value that merely starts with an apostrophe is untouched
 *     unless a trigger character follows, so the mapping is one-to-one. Numeric, date, boolean columns are validated against
 *     strict patterns and written raw (a negative refund amount stays a number); anything that does not fit falls back to the
 *     text rules above, so a malformed value can never smuggle a formula through a numeric column.
 */
import { canonicalJson, toJsonSafe } from '../order-offloading/offload.util';

export const CSV_BOM = '\uFEFF';
export const CSV_EOL = '\r\n';

export type ColType = 'text' | 'int' | 'float' | 'bool' | 'datetime' | 'json' | { decimal: number };
export interface Column {
  /** header name = the Prisma field name (original naming, so a column maps one-to-one to the model) */
  name: string;
  type: ColType;
}

const TRIGGER = /^'*[=+\-@\t\r]/;
const UNESCAPE = /^'+[=+\-@\t\r]/;
const INT_RE = /^-?\d+$/;
const NUM_RE = /^-?\d+(?:\.\d+)?$/;
const FLOAT_RE = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// a UTF-16 surrogate that has no partner cannot be written as UTF-8 (it would silently become U+FFFD)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const escapeFormula = (s: string): string => (TRIGGER.test(s) ? `'${s}` : s);
export const unescapeFormula = (s: string): string => (UNESCAPE.test(s) ? s.slice(1) : s);

export interface EncodeStats {
  /** cells containing a lone surrogate (written with U+FFFD; reported as a warning, never silent) */
  lossyUnicodeCells: number;
  /** text cells that received the formula-protection apostrophe */
  formulaEscapedCells: number;
}
export const newEncodeStats = (): EncodeStats => ({ lossyUnicodeCells: 0, formulaEscapedCells: 0 });

const quote = (s: string): string => (s === '' || /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

function textCell(s: string, stats?: EncodeStats): string {
  if (stats && LONE_SURROGATE.test(s)) stats.lossyUnicodeCells++;
  const e = escapeFormula(s);
  if (stats && e !== s) stats.formulaEscapedCells++;
  return quote(e);
}

function decimalText(v: unknown, scale: number): string | null {
  let s: string | null = null;
  if (typeof v === 'number') s = Number.isFinite(v) ? v.toFixed(scale) : null;
  else if (typeof v === 'bigint') s = `${v.toString()}${scale > 0 ? `.${'0'.repeat(scale)}` : ''}`;
  else if (v && typeof v === 'object' && typeof (v as { toFixed?: unknown }).toFixed === 'function') s = (v as { toFixed(n: number): string }).toFixed(scale);
  else if (typeof v === 'string') s = v.trim();
  return s !== null && NUM_RE.test(s) ? s : null;
}

/** One cell. `null` / `undefined` -> empty (NULL). */
export function encodeCell(value: unknown, type: ColType, stats?: EncodeStats): string {
  if (value === null || value === undefined) return '';
  if (typeof type === 'object') {
    const d = decimalText(value, type.decimal);
    return d !== null ? d : textCell(String(value), stats);
  }
  switch (type) {
    case 'int': {
      const s = typeof value === 'number' || typeof value === 'bigint' ? String(value) : String(value).trim();
      return INT_RE.test(s) ? s : textCell(String(value), stats);
    }
    case 'float': {
      const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value).trim();
      return s !== '' && FLOAT_RE.test(s) ? s : textCell(String(value), stats);
    }
    case 'bool':
      return value === true || value === 'true' ? 'true' : value === false || value === 'false' ? 'false' : textCell(String(value), stats);
    case 'datetime': {
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? textCell('Invalid Date', stats) : value.toISOString();
      const s = String(value);
      return ISO_RE.test(s) ? s : textCell(s, stats);
    }
    case 'json':
      return textCell(canonicalJson(toJsonSafe(value)), stats);
    default:
      return textCell(typeof value === 'string' ? value : String(value), stats);
  }
}

export const encodeHeader = (cols: Column[]): string => CSV_BOM + cols.map((c) => c.name).join(',') + CSV_EOL;

export function encodeRow(cols: Column[], rec: Record<string, unknown>, stats?: EncodeStats): string {
  let out = '';
  for (let i = 0; i < cols.length; i++) out += (i ? ',' : '') + encodeCell(rec[cols[i].name], cols[i].type, stats);
  return out + CSV_EOL;
}

// ------------------------------------------------------------------------------------------------ strict reader
export class CsvParseError extends Error {}

/**
 * Strict RFC 4180 reader used by tests and by later verification phases. Accepts an optional BOM; CRLF or LF row ends; every row must
 * have the header's width. Returns `null` for an unquoted empty cell and '' for a quoted empty cell.
 */
export function parseCsv(text: string): { header: string[]; rows: (string | null)[][] } {
  let s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: (string | null)[][] = [];
  let row: (string | null)[] = [];
  let i = 0;
  const n = s.length;
  let atRowStart = true;
  while (i < n) {
    atRowStart = false;
    let cell: string | null;
    if (s[i] === '"') {
      i++;
      let buf = '';
      for (;;) {
        if (i >= n) throw new CsvParseError('unterminated quoted cell');
        const ch = s[i];
        if (ch === '"') {
          if (s[i + 1] === '"') { buf += '"'; i += 2; continue; }
          i++;
          break;
        }
        buf += ch; i++;
      }
      if (i < n && s[i] !== ',' && s[i] !== '\r' && s[i] !== '\n') throw new CsvParseError('unexpected character after a quoted cell');
      cell = buf;
    } else {
      let j = i;
      while (j < n && s[j] !== ',' && s[j] !== '\r' && s[j] !== '\n') {
        if (s[j] === '"') throw new CsvParseError('a quote inside an unquoted cell');
        j++;
      }
      cell = j === i ? null : s.slice(i, j);
      i = j;
    }
    row.push(cell);
    if (i >= n) break;
    if (s[i] === ',') { i++; if (i >= n) { row.push(null); } continue; }
    // row end
    if (s[i] === '\r') { if (s[i + 1] !== '\n') throw new CsvParseError('a bare CR is not a row end'); i += 2; } else i++;
    records.push(row);
    row = [];
    atRowStart = true;
  }
  if (!atRowStart || row.length) records.push(row);
  if (records.length === 0) throw new CsvParseError('empty file');
  const header = records[0].map((h) => h ?? '');
  const rows = records.slice(1);
  rows.forEach((r, idx) => { if (r.length !== header.length) throw new CsvParseError(`row ${idx + 2} has ${r.length} cells, expected ${header.length}`); });
  return { header, rows };
}

/** Inverse of encodeCell for tests / reconstruction: NULL stays null, text is un-escaped, typed columns are parsed. */
export function decodeCell(raw: string | null, type: ColType): unknown {
  if (raw === null) return null;
  if (typeof type === 'object') return NUM_RE.test(raw) ? raw : unescapeFormula(raw);
  switch (type) {
    case 'int': return INT_RE.test(raw) ? Number(raw) : unescapeFormula(raw);
    case 'float': return FLOAT_RE.test(raw) ? Number(raw) : unescapeFormula(raw);
    case 'bool': return raw === 'true' ? true : raw === 'false' ? false : unescapeFormula(raw);
    case 'datetime': return ISO_RE.test(raw) ? raw : unescapeFormula(raw);
    case 'json': return JSON.parse(unescapeFormula(raw));
    default: return unescapeFormula(raw);
  }
}
