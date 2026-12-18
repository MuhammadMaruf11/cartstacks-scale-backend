import { ImportFileError, IMPORT_MAX_FIELD_BYTES, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, parseImportCsv, validateImportUpload, missingColumns } from './order-import-file.util';

const file = (name: string, content: Buffer | string) => ({ originalname: name, buffer: Buffer.isBuffer(content) ? content : Buffer.from(content) });

describe('order import file validation (content based)', () => {
  it('accepts a plain csv', () => {
    expect(() => validateImportUpload(file('a.csv', 'a,b\n1,2\n'))).not.toThrow();
  });
  it('rejects a non-.csv name', () => {
    expect(() => validateImportUpload(file('a.xlsx', 'a,b\n1,2'))).toThrow(ImportFileError);
  });
  it('rejects a zip/xlsx disguised as .csv by its magic bytes', () => {
    expect(() => validateImportUpload(file('a.csv', Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])))).toThrow(/ZIP/);
  });
  it('rejects a PDF and a binary (NUL) file disguised as .csv', () => {
    expect(() => validateImportUpload(file('a.csv', '%PDF-1.7 ...'))).toThrow(ImportFileError);
    expect(() => validateImportUpload(file('a.csv', Buffer.from([0x61, 0x00, 0x62])))).toThrow(ImportFileError);
  });
  it('rejects empty and oversized files', () => {
    expect(() => validateImportUpload(file('a.csv', ''))).toThrow(ImportFileError);
    expect(() => validateImportUpload(file('a.csv', Buffer.alloc(IMPORT_MAX_BYTES + 1, 97)))).toThrow(ImportFileError);
  });
});

describe('parseImportCsv', () => {
  it('parses headers case-insensitively, strips a BOM and hashes the content', () => {
    const p = parseImportCsv(Buffer.from('\uFEFFExternal_Order_ID,Customer_Name\nA1,Bob\n'));
    expect(p.headers).toEqual(['external_order_id', 'customer_name']);
    expect(p.rows[0]).toEqual({ external_order_id: 'A1', customer_name: 'Bob' });
    expect(p.fileHash).toMatch(/^[0-9a-f]{64}$/);
    // same bytes -> same hash (basis of "re-upload of the same file" detection)
    expect(parseImportCsv(Buffer.from('\uFEFFExternal_Order_ID,Customer_Name\nA1,Bob\n')).fileHash).toBe(p.fileHash);
  });
  it('enforces the row limit', () => {
    const body = 'a\n' + Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => String(i)).join('\n');
    expect(() => parseImportCsv(Buffer.from(body))).toThrow(/Too many rows/);
  });
  it('rejects duplicate / empty headers, ragged rows, invalid UTF-8 and header-only files', () => {
    expect(() => parseImportCsv(Buffer.from('a,a\n1,2'))).toThrow(/Duplicate/);
    expect(() => parseImportCsv(Buffer.from('a,\n1,2'))).toThrow(/empty column/);
    expect(() => parseImportCsv(Buffer.from('a,b\n1'))).toThrow(ImportFileError);
    expect(() => parseImportCsv(Buffer.from([0xff, 0xfe, 0x41]))).toThrow(/UTF-8/);
    expect(() => parseImportCsv(Buffer.from('a,b\n'))).toThrow(ImportFileError);
  });
  it('missingColumns lists absent required headers', () => {
    expect(missingColumns(['a'], ['a', 'b'])).toEqual(['b']);
  });
});

describe('oversized fields are rejected, never truncated (regression)', () => {
  const header = 'external_order_id,items\n';
  it('rejects an items field above the byte limit instead of clipping it', () => {
    const items = Array.from({ length: 1200 }, (_, i) => `SKU${i}*1*10`).join('|'); // far above 8 KB
    expect(Buffer.byteLength(items)).toBeGreaterThan(IMPORT_MAX_FIELD_BYTES);
    expect(() => parseImportCsv(Buffer.from(`${header}A1,"${items}"\n`))).toThrow(/larger than/);
  });
  it('measures UTF-8 bytes, not characters', () => {
    const chars = Math.floor(IMPORT_MAX_FIELD_BYTES / 3) + 1; // 3-byte chars: few characters, too many bytes
    const v = '\u09e6'.repeat(chars);
    expect(v.length).toBeLessThanOrEqual(IMPORT_MAX_FIELD_BYTES);
    expect(() => parseImportCsv(Buffer.from(`${header}A1,${v}\n`))).toThrow(/larger than/);
  });
  it('accepts a field exactly at the limit and returns it unmodified', () => {
    const v = 'x'.repeat(IMPORT_MAX_FIELD_BYTES);
    expect(parseImportCsv(Buffer.from(`${header}A1,${v}\n`)).rows[0].items).toBe(v);
  });
  it('the error never echoes the field value', () => {
    const secret = 'SECRET-'.repeat(2000);
    try {
      parseImportCsv(Buffer.from(`${header}A1,${secret}\n`));
      throw new Error('should have thrown');
    } catch (e: any) {
      expect(e).toBeInstanceOf(ImportFileError);
      expect(String(e.message)).not.toContain('SECRET');
    }
  });
});
