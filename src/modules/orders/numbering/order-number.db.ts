/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  defaultPrefixFromSlug,
  formatOrderNumber,
  parseSequenceValue,
  prefixCandidates,
  validateManualOrderNumber,
  type SequenceFormat,
} from './order-number.util';

// Order numbering inside the order-creation transaction (`tx` is a Prisma interactive transaction).
//
// Scopes
//  - SHOP   : orders that resolve to exactly one shop use that shop's own sequence
//             (table order_number_sequences, one row per shop, locked by UPDATE ... RETURNING).
//  - GLOBAL : orders with no shop association (legacy / mixed carts / shop-less) keep using the
//             original global counter (order_number_counters id=1) and the configurable global prefix
//             (site setting "order_numbering"). That counter is never reset or modified by this module.
//
// Concurrency: the counter increment is a row-level UPDATE inside the order transaction, so two
// simultaneous orders of the same shop serialise on that row and can never read the same value; a
// rolled-back order also rolls the counter back (no gaps, no duplicates). `orders.orderNumber`
// stays globally UNIQUE as the final safety net. Numbers are never reused or rewritten.

export const GLOBAL_DEFAULT_PREFIX = 'BK';
const GLOBAL_PREFIX_RE = /^[A-Z0-9]{1,8}$/;
const MAX_SKIPS = 50;

export type AllocatedOrderNumber = {
  orderNumber: string;
  source: 'GENERATED' | 'EXTERNAL';
  externalOrderNumber: string | null;
  scope: 'SHOP' | 'GLOBAL';
};

type SeqRow = { prefix: string; separator: string; padding: number; nextValue: bigint };

/**
 * Case-insensitive "which order already uses this number" lookup (index orders_orderNumber_ci_key). This is only
 * a friendly pre-check: the authority is the DATABASE unique index, which also stops two concurrent
 * transactions that both pass this check.
 */
export async function findTakenOrderNumber(tx: any, orderNumber: string): Promise<string | null> {
  const rows: Array<{ n: string }> = await tx.$queryRaw`
    SELECT "orderNumber" AS n FROM orders WHERE lower("orderNumber") = lower(${orderNumber}) LIMIT 1`;
  return rows[0]?.n ?? null;
}

export async function orderNumberTaken(tx: any, orderNumber: string): Promise<boolean> {
  return (await findTakenOrderNumber(tx, orderNumber)) !== null;
}

/** Creates the shop's sequence row if missing (idempotent, safe under concurrency). */
export async function ensureShopSequence(tx: any, storeId: string): Promise<void> {
  const existing: Array<{ id: string }> = await tx.$queryRaw`
    SELECT id FROM order_number_sequences WHERE "scopeKey" = ${storeId} LIMIT 1`;
  if (existing.length) return;
  const store = await tx.store.findUnique({ where: { id: storeId }, select: { slug: true } });
  if (!store) throw new BadRequestException('Shop not found');
  const base = defaultPrefixFromSlug(store.slug);
  for (const prefix of prefixCandidates(base)) {
    // ON CONFLICT DO NOTHING covers both the scope key and the unique prefix. The starting value
    // continues after any historical order that already uses this prefix, so a freed or reused
    // prefix can never produce a number that already exists.
    await tx.$executeRaw`
      INSERT INTO order_number_sequences (id, "scopeKey", "storeId", prefix, separator, padding, "nextValue", "updatedAt")
      VALUES (
        gen_random_uuid()::text, ${storeId}, ${storeId}, ${prefix}, '-', 6,
        COALESCE((SELECT MAX(substr("orderNumber", length(${prefix}) + 2)::bigint)
                    FROM orders WHERE "orderNumber" ~ ('^' || ${prefix} || '-[0-9]{1,15}$')), 0) + 1,
        now())
      ON CONFLICT DO NOTHING`;
    const mine: Array<{ id: string }> = await tx.$queryRaw`
      SELECT id FROM order_number_sequences WHERE "scopeKey" = ${storeId} LIMIT 1`;
    if (mine.length) return;
  }
  throw new ConflictException('Could not reserve an order-number prefix for this shop; configure one in Order Numbering');
}

async function globalNext(tx: any): Promise<string> {
  const rows: Array<{ n: bigint | number }> = await tx.$queryRaw`
    UPDATE order_number_counters SET "nextValue" = "nextValue" + 1, "updatedAt" = now()
     WHERE id = 1 RETURNING "nextValue" - 1 AS n`;
  if (!rows?.[0]) throw new Error('Order number counter is missing');
  return String(rows[0].n);
}

export async function globalPrefix(tx: any): Promise<string> {
  const setting = await tx.siteSetting.findUnique({ where: { key: 'order_numbering' }, select: { value: true } });
  const raw = String((setting?.value as { prefix?: string } | null)?.prefix ?? '').trim().toUpperCase();
  return GLOBAL_PREFIX_RE.test(raw) ? raw : GLOBAL_DEFAULT_PREFIX;
}

/**
 * Allocates the number for a new order.
 *  - `manual` given  -> validated, preserved exactly as typed (source EXTERNAL), must be unused.
 *  - otherwise       -> next generated number of the shop's (or the global) sequence.
 */
export async function allocateOrderNumber(
  tx: any,
  opts: { storeId: string | null; manual?: string | null },
): Promise<AllocatedOrderNumber> {
  const scope: 'SHOP' | 'GLOBAL' = opts.storeId ? 'SHOP' : 'GLOBAL';

  if (opts.manual !== undefined && opts.manual !== null && String(opts.manual).trim() !== '') {
    const v = validateManualOrderNumber(opts.manual);
    if (!v.ok) throw new BadRequestException(v.message);
    const clash = await findTakenOrderNumber(tx, v.value);
    if (clash) {
      throw new ConflictException(
        clash === v.value
          ? `Order number "${v.value}" is already used by another order`
          : `Order number "${v.value}" is already used by another order ("${clash}"; order numbers are not case-sensitive)`,
      );
    }
    if (opts.storeId) {
      // A manual number that has the shape of the shop's own sequence moves the counter past it, so
      // the generator can never hand the same number out later.
      await ensureShopSequence(tx, opts.storeId);
      const rows: SeqRow[] = await tx.$queryRaw`
        SELECT prefix, separator, padding, "nextValue" FROM order_number_sequences WHERE "scopeKey" = ${opts.storeId}`;
      const fmt = rows[0] as SequenceFormat | undefined;
      const n = fmt ? parseSequenceValue(v.value.toUpperCase(), fmt) : null;
      if (n !== null) {
        await tx.$executeRaw`
          UPDATE order_number_sequences SET "nextValue" = GREATEST("nextValue", ${n + 1n}), "updatedAt" = now()
           WHERE "scopeKey" = ${opts.storeId}`;
      }
    }
    return { orderNumber: v.value, source: 'EXTERNAL', externalOrderNumber: v.value, scope };
  }

  if (!opts.storeId) {
    const prefix = await globalPrefix(tx);
    for (let i = 0; i < MAX_SKIPS; i++) {
      const candidate = `${prefix}${(await globalNext(tx)).padStart(6, '0')}`;
      if (!(await orderNumberTaken(tx, candidate))) {
        return { orderNumber: candidate, source: 'GENERATED', externalOrderNumber: null, scope };
      }
    }
    throw new ConflictException('Could not generate a free order number, please retry');
  }

  await ensureShopSequence(tx, opts.storeId);
  for (let i = 0; i < MAX_SKIPS; i++) {
    const rows: Array<SeqRow & { n: bigint }> = await tx.$queryRaw`
      UPDATE order_number_sequences SET "nextValue" = "nextValue" + 1, "updatedAt" = now()
       WHERE "scopeKey" = ${opts.storeId}
       RETURNING prefix, separator, padding, "nextValue", "nextValue" - 1 AS n`;
    if (!rows[0]) throw new Error('Order number sequence is missing');
    const candidate = formatOrderNumber(rows[0], rows[0].n);
    // Skips numbers a manual entry or another prefix owner already took (extremely rare).
    if (!(await orderNumberTaken(tx, candidate))) {
      return { orderNumber: candidate, source: 'GENERATED', externalOrderNumber: null, scope };
    }
  }
  throw new ConflictException('Could not generate a free order number, please retry');
}

/**
 * Decides which shop's sequence numbers an order. Orders carry no shop of their own, so the scope is derived
 * from the products (a product may belong to several shops):
 *  1. `requestedStoreId` (admin choice / storefront shop context) is honoured when EVERY product in the cart
 *     belongs to that shop. Admin callers pass `strict` and get an error instead of a silent fallback.
 *  2. Otherwise, if exactly ONE shop carries every product, that shop.
 *  3. Otherwise (mixed-shop cart, or several shops carry all the products and none was chosen, or no shop at
 *     all) -> null = the GLOBAL sequence. No shop is guessed by name, order or activity.
 * Historical orders keep storeId = null.
 */
export async function resolveOrderStoreId(
  tx: any,
  productIds: string[],
  requestedStoreId?: string | null,
  strict = false,
): Promise<string | null> {
  const ids = [...new Set(productIds)];
  if (!ids.length) return null;
  const links: Array<{ productId: string; storeId: string }> = await tx.productStore.findMany({
    where: { productId: { in: ids } },
    select: { productId: true, storeId: true },
  });
  const counts = new Map<string, number>();
  for (const l of links) counts.set(l.storeId, (counts.get(l.storeId) ?? 0) + 1);
  const common = [...counts.entries()].filter(([, c]) => c === ids.length).map(([id]) => id);
  if (requestedStoreId) {
    if (common.includes(requestedStoreId)) return requestedStoreId;
    if (strict) throw new BadRequestException('Every product in the order must belong to the selected shop');
    // storefront hint that does not fit the cart: ignore it, apply the rules below
  }
  return common.length === 1 ? common[0] : null;
}
