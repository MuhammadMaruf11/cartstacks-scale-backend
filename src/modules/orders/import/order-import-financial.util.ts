import type { NormalizedImportOrder } from './order-import.adapter';

// PHASE 11DK - financial invariants of ONE normalized import order, checked at the point where an order is written.
//
// PURE (no Prisma / Nest imports), so it runs under plain Node and in `npm run test:pure`.
//
// WHY THIS EXISTS: the generic-v1 adapter already enforces these rules when a CSV row is mapped, but the import service
// stores the adapter's figures verbatim ("source-provided figures, never recomputed") and the stored `normalized` JSON is
// what confirm / retry import. The adapter check there only runs while the raw row is still retained, and it is not part of
// the adapter contract, so a second adapter (or a row whose raw payload is gone) would write whatever numbers it was given.
// Order writes silently turned NaN / a missing figure into 0 (roundMoney) and let a total that disagrees with its lines
// reach the books. This check makes the invariant hold for every adapter at the single place orders are created.
//
// The rules are exactly the ones the Order model documents (total = subtotal - discountAmount + deliveryCharge + platformFee,
// platformFee is 0 for an import) and the DECIMAL(12,2) / INT column limits, so anything the generic adapter accepts passes.

/** DECIMAL(12,2): at most 10 integer digits, i.e. 9,999,999,999.99 expressed in cents. */
export const IMPORT_MAX_MONEY_CENTS = 999_999_999_999;
/** OrderItem.quantity is a 32-bit INT. */
export const IMPORT_MAX_QUANTITY = 2_147_483_647;

/** Exact integer cents of a non-negative amount with at most 2 decimals; null for anything else (NaN, negative, 3 decimals, too big, not a number). */
export function importCents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const scaled = value * 100;
  const cents = Math.round(scaled);
  if (Math.abs(scaled - cents) > 1e-6) return null; // a third decimal (float noise stays far below this)
  return cents <= IMPORT_MAX_MONEY_CENTS ? cents : null;
}

/**
 * Every reason the order's figures cannot be stored as they are. Empty = consistent. Messages are fixed text: they never
 * contain customer data, so they are safe to keep on the row and show in the UI.
 */
export function importFinancialProblems(order: Pick<
  NormalizedImportOrder,
  'lines' | 'subtotal' | 'discountAmount' | 'deliveryCharge' | 'total'
> | null | undefined): string[] {
  const problems: string[] = [];
  if (!order || !Array.isArray(order.lines) || order.lines.length === 0) {
    return ['Order has no item lines'];
  }

  const subtotal = importCents(order.subtotal);
  const discount = importCents(order.discountAmount);
  const delivery = importCents(order.deliveryCharge);
  const total = importCents(order.total);
  if (subtotal === null) problems.push('subtotal is not a valid amount');
  if (discount === null) problems.push('discount_amount is not a valid amount');
  if (delivery === null) problems.push('delivery_charge is not a valid amount');
  if (total === null) problems.push('total is not a valid amount');

  let lineSum = 0;
  let linesOk = true;
  for (const l of order.lines) {
    const unit = importCents(l?.unitPrice);
    const qty = l?.quantity;
    if (unit === null) {
      problems.push('an item unit price is not a valid amount');
      linesOk = false;
    } else if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > IMPORT_MAX_QUANTITY) {
      problems.push('an item quantity is not a whole number of at least 1');
      linesOk = false;
    } else {
      const lineCents = unit * qty;
      // the stored lineTotal is DECIMAL(12,2) too
      if (lineCents > IMPORT_MAX_MONEY_CENTS) {
        problems.push('an item line total is too large');
        linesOk = false;
      } else {
        lineSum += lineCents;
      }
    }
  }

  if (linesOk && subtotal !== null && lineSum !== subtotal) {
    problems.push('subtotal does not equal the sum of the item lines');
  }
  if (subtotal !== null && discount !== null && discount > subtotal) {
    problems.push('discount_amount is greater than subtotal');
  }
  if (subtotal !== null && discount !== null && delivery !== null && total !== null && total !== subtotal - discount + delivery) {
    problems.push('total must equal subtotal - discount_amount + delivery_charge');
  }
  return [...new Set(problems)];
}
