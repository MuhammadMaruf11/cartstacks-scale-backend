import { parse } from 'csv-parse/sync';
import { genericCsvAdapter } from './generic-csv.adapter';
import { missingColumns, parseImportCsv } from './order-import-file.util';
import {
  ORDER_IMPORT_ADAPTER_COLUMNS,
  ORDER_IMPORT_ADAPTER_KEY,
  ORDER_IMPORT_SAMPLE_ROWS,
  ORDER_IMPORT_TEMPLATE_COLUMNS,
  orderCsvCell,
  orderImportSampleCsv,
  orderImportTemplateCsv,
} from './order-import-template.util';

const records = (csv: string) =>
  parse(csv.replace(/^\uFEFF/, ''), { columns: false, skip_empty_lines: true, relax_column_count: false }) as string[][];

describe('order import template / sample (pure)', () => {
  it('targets the generic-v1 adapter', () => {
    expect(genericCsvAdapter.key).toBe(ORDER_IMPORT_ADAPTER_KEY);
  });

  it('template columns are exactly the adapter columns (no drift, no extras, no duplicates)', () => {
    expect([...ORDER_IMPORT_TEMPLATE_COLUMNS].sort()).toEqual([...ORDER_IMPORT_ADAPTER_COLUMNS].sort());
    expect(new Set(ORDER_IMPORT_TEMPLATE_COLUMNS).size).toBe(ORDER_IMPORT_TEMPLATE_COLUMNS.length);
    for (const c of ORDER_IMPORT_TEMPLATE_COLUMNS) expect(c).toBe(c.toLowerCase());
  });

  it('template is a BOM + CRLF header row only, with every required column', () => {
    const csv = orderImportTemplateCsv();
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const rows = records(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([...ORDER_IMPORT_TEMPLATE_COLUMNS]);
    expect(missingColumns(rows[0], genericCsvAdapter.requiredColumns)).toEqual([]);
  });

  it('sample has the same header as the template and one row per sample order, all with equal column counts', () => {
    const rows = records(orderImportSampleCsv());
    expect(rows[0]).toEqual(records(orderImportTemplateCsv())[0]);
    expect(rows).toHaveLength(1 + ORDER_IMPORT_SAMPLE_ROWS.length);
    for (const r of rows) expect(r).toHaveLength(ORDER_IMPORT_TEMPLATE_COLUMNS.length);
  });

  it('sample survives the real import parser: BOM stripped, quotes/commas/newlines/Bangla round-trip exactly', () => {
    const parsed = parseImportCsv(Buffer.from(orderImportSampleCsv(), 'utf8'));
    expect(parsed.headers).toEqual([...ORDER_IMPORT_TEMPLATE_COLUMNS]);
    expect(parsed.rows).toHaveLength(ORDER_IMPORT_SAMPLE_ROWS.length);
    parsed.rows.forEach((row, i) => expect(row).toEqual(ORDER_IMPORT_SAMPLE_ROWS[i]));
    // the escaping cases are really present in the sample
    expect(parsed.rows.some((r) => r.shipping_address.includes('"'))).toBe(true);
    expect(parsed.rows.some((r) => r.shipping_address.includes(','))).toBe(true);
    expect(parsed.rows.some((r) => r.shipping_address.includes('\n'))).toBe(true);
    expect(parsed.rows.some((r) => /[\u0980-\u09FF]/.test(r.customer_name))).toBe(true);
  });

  it('every sample row is accepted by the generic-v1 adapter', () => {
    const parsed = parseImportCsv(Buffer.from(orderImportSampleCsv(), 'utf8'));
    for (const row of parsed.rows) {
      const r = genericCsvAdapter.mapRow(row);
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error(r.errors.join('; '));
    }
  });

  it('sample external order ids are unique, and SKUs are unique within each order', () => {
    const ids = ORDER_IMPORT_SAMPLE_ROWS.map((r) => r.external_order_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ORDER_IMPORT_SAMPLE_ROWS) {
      const skus = r.items.split('|').map((p) => p.split('*')[0].toLowerCase());
      expect(new Set(skus).size).toBe(skus.length);
    }
  });

  it('sample exercises optional-empty cells, decimals, discount and delivery charge', () => {
    const rows = ORDER_IMPORT_SAMPLE_ROWS;
    expect(rows.some((r) => r.customer_email === '' && r.discount_amount === '' && r.delivery_charge === '')).toBe(true);
    expect(rows.some((r) => /\.\d{2}$/.test(r.total))).toBe(true);
    expect(rows.some((r) => Number(r.discount_amount) > 0 && Number(r.delivery_charge) > 0)).toBe(true);
    expect(rows.some((r) => r.items.includes('|'))).toBe(true);
  });

  it('no sample cell starts with a spreadsheet formula character (so nothing needs an apostrophe guard)', () => {
    for (const r of ORDER_IMPORT_SAMPLE_ROWS) {
      for (const v of Object.values(r)) expect(v).not.toMatch(/^[=+\-@\t\r]/);
    }
  });

  it('cell escaping follows RFC 4180', () => {
    expect(orderCsvCell('plain')).toBe('plain');
    expect(orderCsvCell('a,b')).toBe('"a,b"');
    expect(orderCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(orderCsvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(orderCsvCell('line1\r\nline2')).toBe('"line1\r\nline2"');
    expect(orderCsvCell('')).toBe('');
  });

  it('the template alone is not a valid upload (needs a data row), so it can never import anything by itself', () => {
    expect(() => parseImportCsv(Buffer.from(orderImportTemplateCsv(), 'utf8'))).toThrow(/at least one data row/);
  });
});
