// Pure helpers for order offloading (PHASE 11EH): JSON-safe serialisation, canonical hashing, settings, eligibility.
// No I/O and no @prisma/client import, so everything here is unit-testable with plain Node.
import { createHash } from 'node:crypto';

export type Rec = Record<string, any>;

export const PACKAGE_FORMAT_VERSION = 1;
export const SETTINGS_KEY = 'order_offloading';

// ------------------------------------------------------------------------------------------------ serialisation
/**
 * Turns Prisma rows into plain JSON: Date -> ISO string, Decimal -> exact decimal string, BigInt -> string. Prisma's
 * Decimal is duck-typed (toFixed + a `d` digit array) so this module needs no Prisma import. Undefined keys are dropped.
 */
export function toJsonSafe(value: unknown): any {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === 'object') {
    const o = value as Rec;
    if (typeof o.toFixed === 'function' && typeof o.toString === 'function' && ('d' in o || 'e' in o || 's' in o) && !(o.constructor === Object)) {
      return o.toString();
    }
    const out: Rec = {};
    for (const k of Object.keys(o)) if (o[k] !== undefined) out[k] = toJsonSafe(o[k]);
    return out;
  }
  return value;
}

/** Stable JSON: object keys sorted recursively, so the same data always hashes the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(v: any): any {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out: Rec = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** Money string -> integer cents (exact: no floating point). "1234.50" -> 123450. Returns null if not a decimal. */
export function toCents(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) return null;
  const frac = ((m[3] ?? '') + '00').slice(0, 2);
  const cents = Number(m[2]) * 100 + Number(frac);
  return m[1] ? -cents : cents;
}

// ------------------------------------------------------------------------------------------------ core digest
/** Fields of the order row that change for reasons unrelated to the order's content (or because of offloading itself). */
const VOLATILE_ORDER_FIELDS = ['updatedAt', 'offloadedAt', 'offloadPackageId'];

/**
 * Digest of everything that offloading removes or that a restore must give back: the order row, its items, payments
 * and invoice. Computed from the live database right before removal and compared with the digest stored in the package,
 * so an order edited between export and removal is detected and left untouched. Computed again after a restore, so a
 * restore is proven to reproduce the packaged data exactly. Informational extras (audit log, stock ledger, reviews...)
 * are deliberately NOT part of it: they may legitimately grow.
 */
export function coreDigest(bundle: { order: Rec; items: Rec[]; payments: Rec[]; invoice: Rec | null }): string {
  const order: Rec = { ...bundle.order };
  for (const k of VOLATILE_ORDER_FIELDS) delete order[k];
  const byId = (a: Rec, b: Rec) => String(a.id).localeCompare(String(b.id));
  return sha256Hex(
    canonicalJson({
      order,
      items: [...bundle.items].sort(byId),
      payments: [...bundle.payments].sort(byId),
      invoice: bundle.invoice,
    }),
  );
}

// ------------------------------------------------------------------------------------------------ settings
export interface OffloadSettings {
  enabled: boolean;
  /** Auto-offload only orders last changed at least this many days ago. */
  minAgeDays: number;
  /** Orders per automatic package. */
  batchSize: number;
}
export const MANUAL_MIN_AGE_DAYS = 30; // hard floor for manual AND automatic offloading
export const MAX_PACKAGE_ORDERS = 500; // one package never holds more orders than this
export const DEFAULT_SETTINGS: OffloadSettings = { enabled: false, minAgeDays: 180, batchSize: 100 };

const clampInt = (v: unknown, min: number, max: number, dflt: number) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : dflt;
};

/** Reads whatever is stored (possibly missing or damaged) into valid settings. Disabled unless explicitly `true`. */
export function normalizeSettings(raw: unknown): OffloadSettings {
  const o = raw && typeof raw === 'object' ? (raw as Rec) : {};
  return {
    enabled: o.enabled === true,
    minAgeDays: clampInt(o.minAgeDays, MANUAL_MIN_AGE_DAYS, 3650, DEFAULT_SETTINGS.minAgeDays),
    batchSize: clampInt(o.batchSize, 1, MAX_PACKAGE_ORDERS, DEFAULT_SETTINGS.batchSize),
  };
}

// ------------------------------------------------------------------------------------------------ eligibility
export type EligibilityCode =
  | 'ALREADY_OFFLOADED'
  | 'SOFT_DELETED'
  | 'ACTIVE_STATUS'
  | 'FAILED_DELIVERY_NOT_RECEIVED'
  | 'PAYMENT_NOT_SETTLED'
  | 'TOO_RECENT'
  | 'ACTIVE_IMPORT'
  | 'ACTIVE_BULK_JOB';

export interface EligibilityFacts {
  status: string;
  paymentStatus: string;
  failedDeliveryStatus?: string | null;
  deletedAt?: Date | string | null;
  offloadedAt?: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  importSource?: string | null;
  /** The import batch that created the order is still PROCESSING. */
  importBatchActive?: boolean;
  /** A bulk-CSV job is currently PROCESSING this order. */
  bulkJobActive?: boolean;
}
export interface EligibilityVerdict {
  eligible: boolean;
  reasons: { code: EligibilityCode; message: string }[];
}

/** Statuses an order can end in. Everything else is operationally active and is NEVER offloaded. */
export const TERMINAL_STATUSES = ['COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The single rule set behind manual and automatic offloading (a manual run applies the same rules, with the same 30-day
 * floor as the lowest allowed automatic age). An order is eligible only when ALL hold:
 *  - live (not soft-deleted) and not already offloaded;
 *  - in a terminal status; FAILED_DELIVERY only after the returned parcel was RECEIVED;
 *  - its money is settled: COMPLETED needs PAID/REFUNDED; CANCELLED/RETURNED/REFUNDED/FAILED_DELIVERY must not still hold
 *    received-but-unrefunded money (PAID/PARTIALLY_PAID). Third-party imported orders are exempt from the payment rule
 *    (their payment state is the platform's report, not a Bikubuy ledger);
 *  - older than `minAgeDays` by BOTH creation and last change;
 *  - no import batch or bulk job is working on it right now.
 */
export function evaluateEligibility(f: EligibilityFacts, now: Date, minAgeDays: number): EligibilityVerdict {
  const reasons: EligibilityVerdict['reasons'] = [];
  const add = (code: EligibilityCode, message: string) => reasons.push({ code, message });
  const age = Math.max(MANUAL_MIN_AGE_DAYS, minAgeDays);

  if (f.offloadedAt) add('ALREADY_OFFLOADED', 'Already offloaded.');
  if (f.deletedAt) add('SOFT_DELETED', 'The order is in Deleted orders; restore or manage it there first.');

  if (!(TERMINAL_STATUSES as readonly string[]).includes(f.status)) {
    add('ACTIVE_STATUS', `Status ${f.status} is still active; only completed, cancelled, returned, refunded or failed-delivery orders can be offloaded.`);
  } else {
    if (f.status === 'FAILED_DELIVERY' && f.failedDeliveryStatus !== 'RECEIVED') {
      add('FAILED_DELIVERY_NOT_RECEIVED', 'The returned parcel has not been marked as received yet.');
    }
    if (!f.importSource) {
      const ps = f.paymentStatus;
      if (f.status === 'COMPLETED' && ps !== 'PAID' && ps !== 'REFUNDED') {
        add('PAYMENT_NOT_SETTLED', `A completed order must be fully paid first (payment is ${ps}).`);
      }
      if (f.status !== 'COMPLETED' && (ps === 'PAID' || ps === 'PARTIALLY_PAID')) {
        add('PAYMENT_NOT_SETTLED', `Money was received (${ps}) and not refunded; settle the refund first.`);
      }
    }
  }

  const cutoff = now.getTime() - age * DAY_MS;
  const created = new Date(f.createdAt).getTime();
  const updated = new Date(f.updatedAt).getTime();
  if (!(created < cutoff) || !(updated < cutoff)) {
    add('TOO_RECENT', `Must be untouched for at least ${age} days.`);
  }
  if (f.importBatchActive) add('ACTIVE_IMPORT', 'The import batch that created this order is still processing.');
  if (f.bulkJobActive) add('ACTIVE_BULK_JOB', 'A bulk job is processing this order right now.');
  return { eligible: reasons.length === 0, reasons };
}

export const ageCutoff = (now: Date, minAgeDays: number): Date => new Date(now.getTime() - Math.max(MANUAL_MIN_AGE_DAYS, minAgeDays) * DAY_MS);

// ------------------------------------------------------------------------------------------------ package status
export type EntryStatus = 'PACKAGED' | 'OFFLOADED' | 'RESTORED' | 'SKIPPED';
export type PackageStatus = 'BUILDING' | 'FAILED' | 'EXPORTED' | 'PARTIALLY_OFFLOADED' | 'OFFLOADED' | 'PARTIALLY_RESTORED' | 'RESTORED';

/** Package status derived from its entries (never stored independently of them, except BUILDING / FAILED). */
export function derivePackageStatus(entries: { status: EntryStatus }[]): Exclude<PackageStatus, 'BUILDING' | 'FAILED'> {
  const n = entries.length;
  const c = (s: EntryStatus) => entries.filter((e) => e.status === s).length;
  const restored = c('RESTORED');
  const off = c('OFFLOADED');
  if (n > 0 && restored === n) return 'RESTORED';
  if (restored > 0) return 'PARTIALLY_RESTORED';
  if (off === 0) return 'EXPORTED';
  return off === n ? 'OFFLOADED' : 'PARTIALLY_OFFLOADED';
}

export const isRestorableStatus = (s: PackageStatus) => s === 'OFFLOADED' || s === 'PARTIALLY_OFFLOADED' || s === 'PARTIALLY_RESTORED';

/** A safe, short package code, e.g. OFF-20261121-3F9A1C. */
export function makePackageCode(now: Date, id: string): string {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `OFF-${d}-${id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
}
export const SAFE_PACKAGE_CODE = /^OFF-\d{8}-[0-9A-F]{6}$/;
