// Minimal RFC-4180 CSV writer with spreadsheet-formula neutralisation.
export const CSV_BOM = '﻿'; // lets Excel open UTF-8 (Bangla names) correctly

/**
 * A text cell that starts with = + - @ TAB or CR is interpreted as a formula by
 * Excel/Sheets (CSV injection). It is prefixed with an apostrophe. Real numbers
 * are never touched, so negative amounts stay numeric.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(',') + '\r\n';
}
