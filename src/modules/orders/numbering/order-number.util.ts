// Pure helpers for the per-shop order-number system (no database, fully unit-testable).

export const ORDER_PREFIX_RE = /^[A-Z0-9]{1,12}$/;
export const ORDER_SEPARATORS = ['', '-', '_', '/'] as const;
export type OrderSeparator = (typeof ORDER_SEPARATORS)[number];
export const MIN_PADDING = 1;
export const MAX_PADDING = 12;

// Externally supplied numbers (Daraz, Facebook, ...) keep the exact characters the admin typed,
// within a conservative allow-list (letters, digits and . _ / # : + -; 1-64 characters, starting with a letter or
// digit): marketplace ids such as "FB-2024/0099", "123-4567890-1234567" or "DR:99812" pass; whitespace, quotes,
// angle brackets and control characters do not.
export const MANUAL_ORDER_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9._/#:+-]{0,63}$/;

export interface SequenceFormat {
  prefix: string;
  separator: string;
  padding: number;
}

/** Upper-cases and validates a prefix. Returns null when it is not a valid prefix. */
export function normalizePrefix(raw: unknown): string | null {
  const v = String(raw ?? '').trim().toUpperCase();
  return ORDER_PREFIX_RE.test(v) ? v : null;
}

/** Default prefix for a shop that has no explicit configuration: slug letters/digits, max 8 chars. */
export function defaultPrefixFromSlug(slug: string): string {
  const cleaned = String(slug ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return cleaned || 'SHOP';
}

/** Candidate prefixes tried in order when the default is already taken by another sequence. */
export function prefixCandidates(base: string, count = 20): string[] {
  const out = [base];
  for (let i = 2; out.length < count; i++) {
    const suffix = String(i);
    out.push(base.slice(0, 12 - suffix.length) + suffix);
  }
  return out;
}

export function formatOrderNumber(fmt: SequenceFormat, n: number | bigint): string {
  return `${fmt.prefix}${fmt.separator}${String(n).padStart(fmt.padding, '0')}`;
}

/** If `orderNumber` has exactly this sequence's shape, returns its numeric part. */
export function parseSequenceValue(orderNumber: string, fmt: SequenceFormat): bigint | null {
  const head = `${fmt.prefix}${fmt.separator}`;
  if (!orderNumber.startsWith(head)) return null;
  const rest = orderNumber.slice(head.length);
  if (!/^[0-9]{1,15}$/.test(rest)) return null;
  return BigInt(rest);
}

/** Thrown when an order-number unique index rejected the insert. `retryable` = it was a GENERATED number. */
export class OrderNumberCollisionError extends Error {
  constructor(
    message: string,
    readonly orderNumber: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'OrderNumberCollisionError';
  }
}

export type ManualValidation = { ok: true; value: string } | { ok: false; message: string };

export function validateManualOrderNumber(raw: unknown): ManualValidation {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, message: 'Enter an order number or choose automatic numbering' };
  if (!MANUAL_ORDER_NUMBER_RE.test(value)) {
    return {
      ok: false,
      message:
        'Order number must be 1-64 characters: letters, digits and . _ / # : + - only (no spaces), starting with a letter or digit',
    };
  }
  return { ok: true, value };
}

export function validateSequenceConfig(input: {
  prefix?: unknown;
  separator?: unknown;
  padding?: unknown;
  nextValue?: unknown;
}): { ok: true; value: Partial<SequenceFormat> & { nextValue?: bigint } } | { ok: false; message: string } {
  const value: Partial<SequenceFormat> & { nextValue?: bigint } = {};
  if (input.prefix !== undefined) {
    const p = normalizePrefix(input.prefix);
    if (!p) return { ok: false, message: 'Prefix must be 1-12 letters or digits (A-Z, 0-9)' };
    value.prefix = p;
  }
  if (input.separator !== undefined) {
    const s = String(input.separator);
    if (!(ORDER_SEPARATORS as readonly string[]).includes(s)) {
      return { ok: false, message: 'Separator must be empty, "-", "_" or "/"' };
    }
    value.separator = s;
  }
  if (input.padding !== undefined) {
    const n = Number(input.padding);
    if (!Number.isInteger(n) || n < MIN_PADDING || n > MAX_PADDING) {
      return { ok: false, message: `Digits must be a whole number between ${MIN_PADDING} and ${MAX_PADDING}` };
    }
    value.padding = n;
  }
  if (input.nextValue !== undefined) {
    const raw = String(input.nextValue);
    if (!/^[0-9]{1,15}$/.test(raw) || BigInt(raw) < 1n) {
      return { ok: false, message: 'Next number must be a positive whole number' };
    }
    value.nextValue = BigInt(raw);
  }
  return { ok: true, value };
}
