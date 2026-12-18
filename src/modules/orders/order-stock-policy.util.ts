import { isStockNeutralOrder } from './order-stock-delta.util';
import type { StockNeutralSource } from './order-stock-delta.util';

/**
 * PHASE 11EC-A — ORDER STOCK POLICY (single source of truth). Pure: no Nest / Prisma imports, so it runs under plain
 * Node and is exhaustively testable. The full written rules live in docs/11EC-A-stock-rules.md; this file is their
 * executable form. Nothing here touches the database.
 *
 * THE MODEL. Inventory.quantity is the only stock figure (ProductVariation.stock is deprecated). For an order that
 * MANAGES stock (a Website order) every order is, at any moment, in exactly one of two stock states, decided by its
 * status alone:
 *
 *   HELD      its units are deducted from inventory         every status EXCEPT the three below
 *   RELEASED  its units are back in inventory                CANCELLED, RETURNED, FAILED_DELIVERY
 *
 * A status change moves stock only when it crosses that boundary, and moves it exactly once per crossing:
 *   HELD     -> RELEASED   restore the order's units (once)
 *   RELEASED -> HELD       deduct the order's units again (once, all-or-nothing, never below zero)
 *   same side              no stock movement at all (PENDING -> CONFIRMED, SHIPPED -> COMPLETED, ...)
 * Deriving the effect from the two ends of the move (rather than from the target status alone) is what makes a
 * RELEASED -> RELEASED move (which the transition table below does not allow today) impossible to double-restore even
 * if a future change to the table ever allowed it.
 *
 * REFUNDED is HELD on purpose (unchanged business rule): it is only reachable from PROCESSING, a refund decided on
 * without re-shipping, so it never restocks. An order that was RETURNED / FAILED_DELIVERY was restocked at that step.
 *
 * Orders that do NOT manage stock (third-party orders: CSV import and the third-party API) never deducted anything, so
 * no status change, edit or cancellation may restore or deduct anything for them: every effect is NEUTRAL.
 */

export type OrderStatusName =
  | 'PENDING'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'READY_TO_SHIP'
  | 'SHIPPED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'RETURNED'
  | 'REFUNDED'
  | 'FAILED_DELIVERY';

export const ORDER_STATUSES: readonly OrderStatusName[] = [
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'SHIPPED',
  'COMPLETED',
  'CANCELLED',
  'RETURNED',
  'REFUNDED',
  'FAILED_DELIVERY',
];

/**
 * Statuses in which an order's units are back in inventory (the RELEASED side). This is the former RESTOCK_ON /
 * DESTOCK_ON_REVERSAL pair of OrdersService: both lists were always identical, so they are one list now.
 */
export const STOCK_RELEASED_STATUSES: readonly OrderStatusName[] = ['CANCELLED', 'RETURNED', 'FAILED_DELIVERY'];

/** True while the order's units are deducted from inventory (every status that is not RELEASED). */
export function holdsStock(status: OrderStatusName): boolean {
  return !STOCK_RELEASED_STATUSES.includes(status);
}

/**
 * Which statuses an order may move to next. Moved here UNCHANGED (edges and per-edge comments) from OrdersService so the
 * stock rules and the transition table live side by side and can be verified together; OrdersService imports it.
 */
export const ALLOWED_STATUS_TRANSITIONS: Record<OrderStatusName, OrderStatusName[]> = {
  PENDING: ['CONFIRMED', 'PROCESSING', 'CANCELLED'],
  CONFIRMED: [
    'PROCESSING',
    'PENDING',
    'CANCELLED',
  ],
  // REFUNDED is reachable from here (not from COMPLETED/RETURNED anymore —
  // see below) so it stays reachable at all under the new final-outcome
  // rule: an order reopened to PROCESSING can be refunded outright instead
  // of re-entering the shipping pipeline.
  PROCESSING: [
    'READY_TO_SHIP',
    'CONFIRMED',
    'CANCELLED',
    'REFUNDED',
  ],
  READY_TO_SHIP: [
    'SHIPPED',
    'PROCESSING',
    'CANCELLED',
  ],
  // FAILED_DELIVERY: delivery was attempted (order was SHIPPED) but the
  // customer couldn't receive the product.
  SHIPPED: [
    'COMPLETED',
    'PROCESSING',
    'RETURNED',
    'FAILED_DELIVERY',
  ],
  // Terminal (displayed as "Delivered") — single exit back to PROCESSING.
  // No longer allowed to go directly to RETURNED/REFUNDED/SHIPPED: those
  // are each final outcomes in their own right, and one final outcome must
  // never transition directly into another (see comment above).
  COMPLETED: ['PROCESSING'],
  // Not one of the four final outcomes — unchanged.
  CANCELLED: ['PENDING'],
  // Terminal — single exit back to PROCESSING (was previously also able to
  // go to REFUNDED/COMPLETED directly; no longer allowed — see above).
  RETURNED: ['PROCESSING'],
  // Terminal — single exit back to PROCESSING (was previously only able to
  // go to COMPLETED, which is itself a final outcome — no longer allowed).
  // Note: this only corrects the ORDER status — it does not reverse any
  // actual money movement, which is a separate, manual admin
  // responsibility (payment status is tracked independently; see
  // updatePaymentStatus).
  REFUNDED: ['PROCESSING'],
  // Terminal — single exit back to PROCESSING. Deliberately not also
  // CANCELLED directly: FAILED_DELIVERY and CANCELLED are both RESTOCK_ON
  // states (see below), and the restock/destock logic below only knows how
  // to handle active<->restock transitions, not restock-to-restock — going
  // FAILED_DELIVERY -> CANCELLED directly would restock the same units a
  // second time. Routing back through PROCESSING first (which correctly
  // destocks on the way out of FAILED_DELIVERY) keeps every transition an
  // active<->restock pair; cancelling after a retry is then an ordinary
  // PROCESSING -> CANCELLED transition, already handled correctly today.
  FAILED_DELIVERY: ['PROCESSING'],
};

export type OrderStockKind = 'WEBSITE' | 'THIRD_PARTY';

/** Third-party orders (CSV import / third-party API) are stock-neutral; everything else is a Website order. */
export function orderStockKind(o: StockNeutralSource | null | undefined): OrderStockKind {
  return isStockNeutralOrder(o) ? 'THIRD_PARTY' : 'WEBSITE';
}

export type StockEffect =
  /** Units go back into inventory (once). */
  | 'RESTORE'
  /** Units are taken out of inventory again (once, all-or-nothing). */
  | 'DEDUCT'
  /** Stock-managing order, the move stays on one side of the boundary: nothing moves. */
  | 'NONE'
  /** Order does not manage stock (third-party): nothing may ever move. */
  | 'NEUTRAL';

/**
 * The stock effect of moving an order from `from` to `to`. `stockNeutral` is isStockNeutralOrder(order).
 * Every stock-moving path (single status change, bulk status change via the same service) asks this one function.
 */
export function stockEffectOfStatusChange(
  from: OrderStatusName,
  to: OrderStatusName,
  opts?: { stockNeutral?: boolean },
): StockEffect {
  if (opts?.stockNeutral) return 'NEUTRAL';
  const before = holdsStock(from);
  const after = holdsStock(to);
  if (before && !after) return 'RESTORE';
  if (!before && after) return 'DEDUCT';
  return 'NONE';
}

/** Sort comparator for variation ids: every stock-moving path locks inventory rows in this one order (no deadlocks). */
export function compareVariationIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The rule matrix as data (what docs/11EC-A-stock-rules.md describes). Tests assert the code against it, and a later
 * phase that gives third-party orders their own stock behaviour changes THIS table and orderStockKind() — nowhere else.
 */
export const ORDER_STOCK_RULES = {
  WEBSITE: {
    create: 'DEDUCT every line once, guarded (quantity >= requested) in the order transaction; one OUT ledger row per line',
    itemEdit: 'PENDING only; deduct/restore only the net per-variation difference (planOrderStockDelta); replay-safe',
    cancelFromHeld: 'RESTORE once (PENDING/CONFIRMED/PROCESSING/READY_TO_SHIP -> CANCELLED; SHIPPED -> RETURNED / FAILED_DELIVERY)',
    reopenFromReleased: 'DEDUCT once, full quantity or nothing (CANCELLED -> PENDING; RETURNED / FAILED_DELIVERY -> PROCESSING)',
    otherTransitions: 'no stock movement',
    refund: 'no stock movement (REFUNDED is a HELD status)',
  },
  THIRD_PARTY: {
    create: 'NEUTRAL - no inventory change, no ledger row',
    itemEdit: 'NEUTRAL - items are the source platform\'s record; edited through /orders/third-party only',
    cancelFromHeld: 'NEUTRAL - status change only',
    reopenFromReleased: 'NEUTRAL - status change only',
    otherTransitions: 'NEUTRAL',
    refund: 'NEUTRAL',
  },
} as const;
