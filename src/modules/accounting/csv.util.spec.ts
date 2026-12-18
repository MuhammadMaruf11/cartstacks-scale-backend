import { csvCell, csvRow, CSV_BOM } from './csv.util';

describe('csv writer', () => {
  it('quotes commas, quotes and newlines; leaves plain text and numbers', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(-3)).toBe('-3'); // real numbers stay numeric
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(NaN)).toBe('');
  });
  it('neutralises spreadsheet formulas in TEXT cells (CSV injection)', () => {
    for (const bad of ['=SUM(A1)', '+1', '-1+2', '@cmd', '\tx', '\rx']) {
      expect(csvCell(bad).replace(/^"/, '')[0]).toBe("'");
    }
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
  });
  it('rows end with CRLF; BOM is the UTF-8 marker', () => {
    expect(csvRow(['a', 1, null])).toBe('a,1,\r\n');
    expect(CSV_BOM).toBe('﻿');
  });
});
