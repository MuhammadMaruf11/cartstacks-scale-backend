import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { genericCsvAdapter } from './generic-csv.adapter';
import {
  IMPORT_MAX_BYTES,
  IMPORT_MAX_RECORDS,
  IMPORT_MAX_ROWS,
  ImportFileError,
  parseImportCsv,
  validateImportUpload,
} from './order-import-file.util';

// PHASE 11DD - regression tests for the EXISTING order CSV parser (parseImportCsv). No second parser exists; these
// pin the behaviours the order import and the 11DC template/sample depend on.

const parse = (text: string) => parseImportCsv(Buffer.from(text, 'utf8'));
const H = 'external_order_id,customer_name,notes';

describe('parseImportCsv - encoding, line endings, quoting', () => {
  it('strips a UTF-8 BOM, also from a file with CRLF line ends', () => {
    const p = parse('\uFEFF' + [H, 'A1,Bob,hi'].join('\r\n') + '\r\n');
    expect(p.headers).toEqual(['external_order_id', 'customer_name', 'notes']);
    expect(p.rows).toEqual([{ external_order_id: 'A1', customer_name: 'Bob', notes: 'hi' }]);
  });

  it('CRLF and LF files give identical rows and row numbers', () => {
    const lf = parse([H, 'A1,Bob,x', 'A2,Ann,y'].join('\n') + '\n');
    const crlf = parse([H, 'A1,Bob,x', 'A2,Ann,y'].join('\r\n') + '\r\n');
    expect(crlf.rows).toEqual(lf.rows);
    expect(crlf.rowNumbers).toEqual(lf.rowNumbers);
    expect(lf.rowNumbers).toEqual([2, 3]);
  });

  it('a final row without a trailing newline is kept', () => {
    expect(parse(`${H}\nA1,Bob,x`).rows).toHaveLength(1);
  });

  it('quoted commas and escaped quotes round-trip exactly', () => {
    const p = parse(`${H}\nA1,"Rahim, Md.","He said ""hi"", twice"\n`);
    expect(p.rows[0].customer_name).toBe('Rahim, Md.');
    expect(p.rows[0].notes).toBe('He said "hi", twice');
  });

  it('a line break inside quotes stays in the cell (LF and CRLF) and the record is ONE row', () => {
    const p = parse(`${H}\r\nA1,Bob,"line1\nline2"\r\nA2,Ann,"l1\r\nl2"\r\nA3,Cy,z\r\n`);
    expect(p.rows.map((r) => r.notes)).toEqual(['line1\nline2', 'l1\r\nl2', 'z']);
    expect(p.rowNumbers).toEqual([2, 3, 4]);
  });

  it('empty cells are kept as empty strings, including a trailing one', () => {
    const p = parse(`${H}\nA1,,\nA2,Ann,\n`);
    expect(p.rows[0]).toEqual({ external_order_id: 'A1', customer_name: '', notes: '' });
    expect(p.rows[1].notes).toBe('');
  });

  it('Bangla text is preserved', () => {
    expect(parse(`${H}\nA1,করিম হোসেন,x\n`).rows[0].customer_name).toBe('করিম হোসেন');
  });
});

describe('parseImportCsv - original row numbers (blank lines no longer shift them)', () => {
  it('a blank line between rows is skipped but still counted', () => {
    const p = parse(`${H}\nA1,Bob,x\n\nA2,Ann,y\n`);
    expect(p.rows.map((r) => r.external_order_id)).toEqual(['A1', 'A2']);
    expect(p.rowNumbers).toEqual([2, 4]); // a spreadsheet shows A2 on row 4
  });

  it('several blank lines and CRLF blank lines are all counted', () => {
    const p = parse(`${H}\r\n\r\nA1,Bob,x\r\n\r\n\r\nA2,Ann,y\r\n`);
    expect(p.rowNumbers).toEqual([3, 6]);
  });

  it('blank lines before the header are counted too', () => {
    const p = parse(`\n\n${H}\nA1,Bob,x\n`);
    expect(p.headers).toEqual(['external_order_id', 'customer_name', 'notes']);
    expect(p.rowNumbers).toEqual([4]);
  });

  it('trailing blank lines are ignored and do not add rows', () => {
    const p = parse(`${H}\nA1,Bob,x\n\n\n`);
    expect(p.rows).toHaveLength(1);
    expect(p.rowNumbers).toEqual([2]);
  });

  it('a whitespace-only line is treated as blank', () => {
    const p = parse(`${H}\nA1,Bob,x\n   \nA2,Ann,y\n`);
    expect(p.rowNumbers).toEqual([2, 4]);
  });

  it('a row of only empty cells is NOT blank: it is kept so the importer reports it as invalid', () => {
    const p = parse(`${H}\n,,\nA1,Bob,x\n`);
    expect(p.rows).toHaveLength(2);
    expect(p.rowNumbers).toEqual([2, 3]);
  });

  it('a multi-line record counts once, and blank lines around it are counted', () => {
    const p = parse(`${H}\nA1,Bob,"a\nb\nc"\n\nA2,Ann,y\n`);
    expect(p.rowNumbers).toEqual([2, 4]);
  });

  it('a header-only file or one with only blank lines after the header is rejected', () => {
    expect(() => parse(`${H}\n`)).toThrow(/at least one data row/);
    expect(() => parse(`${H}\n\n\n`)).toThrow(/at least one data row/);
    expect(() => parse('\n\n')).toThrow(/header row/);
  });

  it('the service stores the parser\'s original row number', () => {
    const src = readFileSync(join(__dirname, 'order-import.service.ts'), 'utf8');
    expect(src.match(/rowNumber: parsed\.rowNumbers\?\.\[i\] \?\? i \+ 2/g)).toHaveLength(2);
  });
});

describe('parseImportCsv - malformed rows are rejected by row number, never by content', () => {
  it('rejects a row with too few columns', () => {
    expect(() => parse(`${H}\nA1,Bob,x\nA2,Ann\n`)).toThrow(/Row 3 has 2 column\(s\) but the header has 3/);
  });

  it('rejects a row with too many columns', () => {
    expect(() => parse(`${H}\nA1,Bob,x,extra\n`)).toThrow(/Row 2 has 4 column\(s\)/);
  });

  it('the row number in the error counts blank lines', () => {
    expect(() => parse(`${H}\nA1,Bob,x\n\n\nA2,Ann\n`)).toThrow(/Row 5 /);
  });

  it('the error never echoes the row content', () => {
    try {
      parse(`${H}\nSECRET-ID,SECRET-NAME\n`);
      throw new Error('should have thrown');
    } catch (e: any) {
      expect(e).toBeInstanceOf(ImportFileError);
      expect(String(e.message)).not.toContain('SECRET');
    }
  });

  it('an unclosed quote is rejected with a safe message (nothing is imported)', () => {
    expect(() => parse(`${H}\nA1,"Bob,x\nA2,Ann,y\n`)).toThrow(ImportFileError);
  });

  it('a field larger than the limit names the ORIGINAL row (blank lines counted)', () => {
    const big = 'x'.repeat(9000);
    expect(() => parse(`${H}\nA1,Bob,x\n\nA2,Ann,${big}\n`)).toThrow(/Row 4, column "notes"/);
  });
});

describe('parseImportCsv / validateImportUpload - size and row limits', () => {
  const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => `A${i},Bob,x`).join('\n');

  it('accepts exactly IMPORT_MAX_ROWS data rows and rejects one more', () => {
    expect(parse(`${H}\n${rowsOf(IMPORT_MAX_ROWS)}\n`).rows).toHaveLength(IMPORT_MAX_ROWS);
    expect(() => parse(`${H}\n${rowsOf(IMPORT_MAX_ROWS + 1)}\n`)).toThrow(/Too many rows/);
  });

  it('the last row keeps its original number at the limit', () => {
    const p = parse(`${H}\n${rowsOf(IMPORT_MAX_ROWS)}\n`);
    expect(p.rowNumbers![IMPORT_MAX_ROWS - 1]).toBe(IMPORT_MAX_ROWS + 1);
  });

  it('blank lines do not count towards the data-row limit', () => {
    const body = Array.from({ length: IMPORT_MAX_ROWS }, (_, i) => `A${i},Bob,x\n`).join('\n'); // a blank line between every row
    const p = parse(`${H}\n${body}`);
    expect(p.rows).toHaveLength(IMPORT_MAX_ROWS);
  });

  it('a file made of an enormous number of blank lines is rejected, not materialised', () => {
    const text = `${H}\nA1,Bob,x\n` + '\n'.repeat(IMPORT_MAX_RECORDS + 10);
    expect(() => parse(text)).toThrow(/Too many rows/);
  });

  it('upload size: exactly IMPORT_MAX_BYTES passes the size check, one byte more is refused', () => {
    const f = (n: number) => ({ originalname: 'o.csv', buffer: Buffer.alloc(n, 97) });
    expect(() => validateImportUpload(f(IMPORT_MAX_BYTES))).not.toThrow();
    expect(() => validateImportUpload(f(IMPORT_MAX_BYTES + 1))).toThrow(/larger than/);
  });
});

describe('spreadsheet formula injection', () => {
  // The parser/importer is the INBOUND side: it keeps source text verbatim (rewriting "+8801..." or "-5" on the way in
  // would corrupt real phones and amounts). Protection belongs where a CSV is WRITTEN; the importer writes none, and the
  // 11DC files contain no formula-leading cell (pinned in order-import-template.util.spec.ts).
  it('values that look like formulas are kept exactly as given', () => {
    const p = parse(`${H}\nA1,"=1+1","@SUM(A1)"\nA2,+8801712345678,-5\n`);
    expect(p.rows[0].customer_name).toBe('=1+1');
    expect(p.rows[0].notes).toBe('@SUM(A1)');
    expect(p.rows[1].customer_name).toBe('+8801712345678');
    expect(p.rows[1].notes).toBe('-5');
  });

  it('a real "+880..." phone is still accepted by the generic-v1 adapter (no apostrophe was injected)', () => {
    const r = genericCsvAdapter.mapRow({
      external_order_id: 'E1', customer_name: 'Ann', customer_phone: '+8801712345678',
      shipping_address: 'House 1, Road 2, Dhaka', items: 'SKU1*1*100', subtotal: '100', total: '100',
    });
    expect(r.ok).toBe(true);
  });
});
