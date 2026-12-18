import {
  CLEAR_TOKEN, IGNORED_COLUMNS, PRODUCT_CSV_COLUMNS, SUPPORTED_COLUMNS, TEMPLATE_COLUMNS, assertCsvUpload, buildSampleRows, csvCell,
  fieldGuide, guardFormula, parseAttributePairs, parseCsvBuffer, readCell, safeFileName, sampleCsv, templateCsv, toCsv,
} from './product-import.util';

const buf = (s: string) => Buffer.from(s);

describe('product CSV utilities (Phase 12A)', () => {
  it('the template, guide and accepted columns all come from one registry', () => {
    expect(TEMPLATE_COLUMNS).toEqual(PRODUCT_CSV_COLUMNS.map((c) => c.name));
    expect(new Set(TEMPLATE_COLUMNS).size).toBe(TEMPLATE_COLUMNS.length);
    for (const c of TEMPLATE_COLUMNS) expect(SUPPORTED_COLUMNS.has(c)).toBe(true);
    expect(fieldGuide().columns.map((c) => c.name)).toEqual([...TEMPLATE_COLUMNS]);
    expect(TEMPLATE_COLUMNS).not.toContain('stock'); // inventory is not CSV-managed
    expect(IGNORED_COLUMNS).toContain('stock');
    expect(templateCsv().startsWith('\uFEFF')).toBe(true);
  });

  it('parses quotes, escaped quotes, embedded commas / line breaks, CRLF and a BOM; row numbers match the spreadsheet', () => {
    const p = parseCsvBuffer(buf('\uFEFFName, ProductSKU ,price\r\n"A, ""x""",S1,10\r\n\r\n"multi\nline",S2,5\r\n'));
    expect(p.header).toEqual(['name', 'productSku', 'price']);
    expect(p.records.map((r) => r.line)).toEqual([2, 4]); // the blank line 3 still counts as a row
    expect(p.records[0].cells.name).toBe('A, "x"');
    expect(p.records[1].cells.name).toBe('multi\nline');
  });

  it('rejects malformed, binary, UTF-16, non-UTF-8, semicolon and duplicate-header files with a clear code', () => {
    const code = (b: Buffer, l?: any) => { try { parseCsvBuffer(b, l); return 'none'; } catch (e: any) { return e.code; } };
    expect(code(buf('a,b\n1'))).toBe('MALFORMED');
    expect(code(buf('a,b\n"x,1'))).toBe('MALFORMED');
    expect(code(buf('a,b\n"x"y,1'))).toBe('MALFORMED');
    expect(code(Buffer.from([0x50, 0x4b, 0x00, 0x03]))).toBe('BINARY');
    expect(code(Buffer.from([0xff, 0xfe, 0x61, 0x00]))).toBe('ENCODING');
    expect(code(Buffer.from([0x61, 0x2c, 0xc3, 0x28]))).toBe('ENCODING');
    expect(code(buf('name;price\nA;1'))).toBe('DELIMITER');
    expect(code(buf('name,Name\nA,1'))).toBe('DUPLICATE_HEADER');
    expect(code(buf(''))).toBe('EMPTY');
    expect(code(buf('a\n1\n2\n3\n'), { maxRows: 2 })).toBe('TOO_MANY_ROWS');
    expect(code(buf('a,b,c\n1,2,3'), { maxColumns: 2 })).toBe('TOO_MANY_COLUMNS');
    expect(code(buf('a\n' + 'x'.repeat(50)), { maxCellChars: 10 })).toBe('CELL_TOO_LARGE');
    expect(code(buf('a,\n1,stray'))).toBe('MALFORMED'); // a value under a header-less column is not silently dropped
  });

  it('stops at the row limit instead of parsing the rest of an oversized file', () => {
    const big = 'a\n' + '1\n'.repeat(200_000);
    const t = Date.now();
    expect(() => parseCsvBuffer(buf(big), { maxRows: 500 })).toThrow('more than 500 data rows');
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('upload checks: .csv only, sane MIME, size, never a path', () => {
    expect(() => assertCsvUpload({ buffer: buf('a'), originalname: 'x.csv', mimetype: 'text/csv; charset=utf-8' })).not.toThrow();
    expect(() => assertCsvUpload({ buffer: buf('a'), originalname: 'x.csv', mimetype: 'application/vnd.ms-excel' })).not.toThrow(); // Windows Excel
    expect(() => assertCsvUpload({ buffer: buf('a'), originalname: 'x.xlsx' })).toThrow('Only .csv');
    expect(() => assertCsvUpload({ buffer: buf('a'), originalname: 'x.csv', mimetype: 'application/pdf' })).toThrow('not a CSV');
    expect(safeFileName('../../etc/passwd\u0000.csv')).toBe('passwd_.csv');
    expect(safeFileName('C:\\evil\\<a>.csv')).not.toMatch(/[\\/<>]/);
    expect(safeFileName(undefined)).toBe('products.csv');
  });

  it('formula guard: dangerous leading characters are neutralised, real numbers and ordinary text are not touched, reading undoes it', () => {
    for (const v of ['=1+1', '+SUM(A1)', '-cmd', '@x', '\tx', '\rx']) expect(guardFormula(v)).toBe(`'${v}`);
    for (const v of ['-5', '+12.5', '12', 'Helmet', '']) expect(guardFormula(v)).toBe(v);
    expect(readCell("'=1+1")).toBe('=1+1');
    expect(readCell("'plain")).toBe("'plain");
    expect(readCell('  ')).toBeUndefined();
    expect(readCell(CLEAR_TOKEN.toUpperCase())).toBeNull();
  });

  it('writes RFC 4180 CSV with BOM and CRLF and escapes every special character', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
    const out = toCsv(['name'], [{ name: '=x,"y"' }], true);
    expect(out).toBe('\uFEFFname\r\n"\'=x,""y"""\r\n');
  });

  it('attribute pairs: Name=Value separated by ; or |, with exact problems reported', () => {
    expect(parseAttributePairs('Color=Black; Size=M')).toEqual({ pairs: [{ name: 'Color', value: 'Black' }, { name: 'Size', value: 'M' }], errors: [] });
    expect(parseAttributePairs('Color=Black|Size=M').pairs).toHaveLength(2);
    expect(parseAttributePairs('Color').errors[0]).toContain('Name=Value');
    expect(parseAttributePairs('Color=A; color=B').errors[0]).toContain('twice');
    expect(parseAttributePairs('Formula=a=b').pairs[0].value).toBe('a=b');
  });

  it('sample rows use a real category/brand/attribute and only free SKUs', () => {
    const rows = buildSampleRows({
      category: { id: 'c', name: 'Helmets' }, brand: { id: 'b', name: 'Nike' },
      variationAttribute: { name: 'Color', options: ['Black', 'Red'] },
      skuTaken: (s) => s.startsWith('SMP-001'),
    });
    expect(rows).toHaveLength(3);
    expect(rows[0].productSku).toBe('SMP-002');
    expect(rows[1].productSku).toBe('SMP-003');
    expect(rows[1].variationAttributes).toBe('Color=Black');
    expect(rows[2].variationAttributes).toBe('Color=Red');
    expect(rows[0].categoryName).toBe('Helmets');
    const none = buildSampleRows({ skuTaken: () => false });
    expect(none.every((r) => !('categoryName' in r) && !('variationAttributes' in r))).toBe(true);
    expect(sampleCsv(rows).split('\r\n')[0].replace('\uFEFF', '')).toBe(TEMPLATE_COLUMNS.join(','));
  });
});
