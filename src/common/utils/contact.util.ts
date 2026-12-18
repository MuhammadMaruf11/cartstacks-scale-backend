// Contact validation shared by the newsletter import, admin forms and the dispatcher.

const EMAIL_RE = /^[^\s@<>"',;:()[\]\\]+@[^\s@<>"',;:()[\]\\]+\.[^\s@<>"',;:()[\]\\]{2,}$/;

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

/**
 * International digits only (no '+'): "01712345678" / "+8801712345678" / "880 1712-345678" ->
 * "8801712345678". Bangladeshi mobiles must be 8801[3-9]XXXXXXXX; other countries are accepted when
 * they have 8-15 digits (E.164). Returns null when it cannot be a real number.
 */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let d = String(raw).replace(/[\s\-().]/g, '');
  const plus = d.startsWith('+');
  d = d.replace(/^\+/, '').replace(/^00/, '');
  if (!/^\d+$/.test(d)) return null;
  if (!plus && /^01[3-9]\d{8}$/.test(d)) d = '88' + d; // local BD mobile
  if (d.startsWith('880')) return /^8801[3-9]\d{8}$/.test(d) ? d : null;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

/**
 * Cell text coming from a spreadsheet is data, never a formula: strip a leading =, +, -, @ (and tab /
 * CR) so a value like "=HYPERLINK(...)" can never execute if the record is later exported to Excel.
 */
export function cleanCell(raw: unknown, max = 120): string {
  if (raw === null || raw === undefined) return '';
  let s = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  s = s.replace(/^[=+\-@\s]+/, '');
  return s.slice(0, max);
}
