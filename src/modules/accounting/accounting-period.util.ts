import { BadRequestException } from '@nestjs/common';

// All accounting days are Asia/Dhaka calendar days. Bangladesh has no DST
// (fixed UTC+06:00), so a day boundary is a constant offset from UTC.
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const MAX_RANGE_DAYS = 366;
export const DEFAULT_RANGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface Period {
  /** inclusive start instant (Dhaka 00:00 of `fromDate`) */
  from: Date;
  /** EXCLUSIVE end instant (Dhaka 00:00 of the day after `toDate`) */
  toExclusive: Date;
  fromDate: string;
  toDate: string;
}

/** True only for a real calendar date written YYYY-MM-DD (rejects 2026-02-30). */
export function isValidYmd(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const m = YMD.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** The instant at which this Dhaka calendar day begins. */
export function dhakaDayStart(ymd: string): Date {
  const [y, mo, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d) - DHAKA_OFFSET_MS);
}

export function addDays(ymd: string, n: number): string {
  const [y, mo, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Today's calendar date in Dhaka. */
export function todayDhaka(now: Date = new Date()): string {
  return new Date(now.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD HH:mm` in Dhaka time (used by CSV exports). */
export function formatDhaka(d: Date): string {
  return new Date(d.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * from/to are inclusive Dhaka dates. Defaults: the last 30 days ending today.
 * Rejects malformed/impossible dates, to < from, and ranges above 366 days.
 */
export function resolvePeriod(from?: string, to?: string, now: Date = new Date()): Period {
  const toDate = to ?? todayDhaka(now);
  const fromDate = from ?? addDays(toDate, -(DEFAULT_RANGE_DAYS - 1));
  if (!isValidYmd(fromDate) || !isValidYmd(toDate)) {
    throw new BadRequestException('from and to must be real dates in YYYY-MM-DD format');
  }
  if (fromDate > toDate) throw new BadRequestException('from must not be after to');
  const days = Math.round((dhakaDayStart(toDate).getTime() - dhakaDayStart(fromDate).getTime()) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) {
    throw new BadRequestException(`The date range may span at most ${MAX_RANGE_DAYS} days`);
  }
  return {
    from: dhakaDayStart(fromDate),
    toExclusive: dhakaDayStart(addDays(toDate, 1)),
    fromDate,
    toDate,
  };
}
