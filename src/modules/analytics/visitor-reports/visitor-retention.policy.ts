import { createHash } from 'node:crypto';

export const DEFAULT_VISITOR_RETENTION_DAYS = 365;
export const MIN_VISITOR_RETENTION_DAYS = 30;
export const MAX_VISITOR_RETENTION_DAYS = 3650;
export const MAX_SESSION_TIMEOUT_MINUTES = 240;

export function visitorRetentionDays(raw = process.env.VISITOR_TRACKING_RETENTION_DAYS): number {
  if (raw === undefined || raw === '') return DEFAULT_VISITOR_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_VISITOR_RETENTION_DAYS || n > MAX_VISITOR_RETENTION_DAYS) {
    throw new Error(`VISITOR_TRACKING_RETENTION_DAYS must be between ${MIN_VISITOR_RETENTION_DAYS} and ${MAX_VISITOR_RETENTION_DAYS}`);
  }
  return n;
}

/** Retention cutoff is operator-configured by age; callers may request a stricter, older cutoff, never a newer one. */
export function resolveVisitorRetentionCutoff(raw: unknown, now = new Date(), days = visitorRetentionDays()): Date {
  const policyCutoff = new Date(now.getTime() - days * 86_400_000);
  const cutoff = raw === undefined || raw === null || raw === '' ? policyCutoff : parseStrictUtcDateTime(raw);
  if (!Number.isFinite(cutoff.getTime())) throw new Error('before must be a valid ISO date-time');
  if (cutoff > policyCutoff) throw new Error('before must be at least the configured retention age');
  if (cutoff > new Date(now.getTime() - MAX_SESSION_TIMEOUT_MINUTES * 60_000)) throw new Error('before must exclude active sessions');
  return cutoff;
}

function parseStrictUtcDateTime(raw: unknown): Date {
  if (typeof raw !== 'string') throw new Error('before must be a valid ISO date-time');
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(raw);
  if (!match) throw new Error('before must be a valid ISO date-time');
  const [, year, month, day, hour, minute, second, fraction = '0'] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, '0'))));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day)
    || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    throw new Error('before must be a valid ISO date-time');
  }
  return date;
}

export function normalizeCampaignFilter(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('campaign must be text');
  const value = raw.trim();
  if (!value || value.length > 100 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('campaign must contain 1 to 100 safe characters');
  return value.toLowerCase();
}

export function visitorRetentionConfirmation(cutoff: Date, campaign: string | null, counts: { visitors: number; sessions: number; pageViews: number; events: number }): string {
  return createHash('sha256').update(JSON.stringify({ cutoff: cutoff.toISOString(), campaign, counts })).digest('hex');
}
