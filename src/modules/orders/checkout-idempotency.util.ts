/**
 * Pure helpers for checkout idempotency (no framework imports, so they are unit-testable with plain Node).
 */

/** Order-insensitive signature of a cart (product + variation + quantity), shared by every duplicate check. */
export const itemsSignature = (
  items: { productId: string; productVariationId?: string | null; quantity: number }[],
): string =>
  items
    .map((i) => `${i.productId}:${i.productVariationId ?? ''}:${i.quantity}`)
    .sort()
    .join('|');

/**
 * True when a Prisma unique-constraint error (P2002) was raised by the idempotencyKey unique index. Prisma reports the
 * violated target either as a field list (["idempotencyKey"]) or as the index name ("orders_idempotencyKey_key"),
 * depending on the driver, so both are recognised. Duck-typed on purpose (no @prisma/client import).
 */
export function isIdempotencyKeyViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; meta?: { target?: unknown } };
  if (e.code !== 'P2002') return false;
  const target = e.meta?.target;
  return Array.isArray(target)
    ? target.some((t) => String(t).includes('idempotencyKey'))
    : String(target ?? '').includes('idempotencyKey');
}

/** Same shape the DTO validates (16-100 URL-safe chars). Returns the trimmed key or null (no key / malformed). */
export function normalizeIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim();
  return /^[A-Za-z0-9_-]{16,100}$/.test(k) ? k : null;
}
