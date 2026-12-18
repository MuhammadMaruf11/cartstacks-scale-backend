/** PHASE 09A — server-side validation of the archive selection (PURE). Nothing from the client is trusted. */
import { CsvArchiveError } from './csv-archive.engine';
import type { ArchiveSelection } from './csv-archive.engine';

export const MAX_SELECTED_ORDERS = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isRealDay(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = DAY_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return y >= 2000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const bad = (m: string) => new CsvArchiveError('BAD_REQUEST', m);

/** Returns the clean selection or throws BAD_REQUEST. `orderStatuses` is the application's own status list (the existing filter). */
export function validateSelection(raw: any, orderStatuses: readonly string[]): ArchiveSelection {
  if (!raw || typeof raw !== 'object') throw bad('A selection is required.');
  if (raw.mode === 'SELECTED') {
    if (raw.createdFrom || raw.createdTo || raw.status) throw bad('A selection of specific orders cannot also have date or status filters.');
    const ids = raw.orderIds;
    if (!Array.isArray(ids) || ids.length === 0) throw bad('Select at least one order.');
    if (ids.length > MAX_SELECTED_ORDERS) throw bad(`Select at most ${MAX_SELECTED_ORDERS} orders; use a date range for larger archives.`);
    if (!ids.every((i: unknown) => typeof i === 'string' && UUID_RE.test(i))) throw bad('Selected orders must be valid order ids.');
    return { mode: 'SELECTED', orderIds: [...new Set(ids.map((i: string) => i.toLowerCase()))].sort() };
  }
  if (raw.mode === 'FILTER') {
    if (raw.orderIds !== undefined && raw.orderIds !== null && !(Array.isArray(raw.orderIds) && raw.orderIds.length === 0)) throw bad('A filtered archive cannot also list specific orders.');
    const from = raw.createdFrom || undefined; const to = raw.createdTo || undefined;
    if (!from && !to) throw bad('Choose a start date, an end date, or both.');
    if (from !== undefined && !isRealDay(from)) throw bad('The start date must be a real date (YYYY-MM-DD).');
    if (to !== undefined && !isRealDay(to)) throw bad('The end date must be a real date (YYYY-MM-DD).');
    if (from && to && from > to) throw bad('The start date is after the end date.');
    const status = raw.status || undefined;
    if (status !== undefined && !orderStatuses.includes(status)) throw bad('Unknown order status.');
    return { mode: 'FILTER', ...(from ? { createdFrom: from } : {}), ...(to ? { createdTo: to } : {}), ...(status ? { status } : {}) };
  }
  throw bad('The selection mode must be SELECTED or FILTER.');
}
