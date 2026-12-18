// ============================================================================
// Payment ledger rules (P6.1)
//
// One order can have several Payment rows (instalments, retries, refunds).
// `Order.paymentStatus` is therefore NOT "the status of whichever row was last
// edited" — it is DERIVED from the whole history with the rules below. This
// file is dependency-free (string-literal statuses that match the Prisma
// `PaymentStatus` enum values) so the rules are unit-testable on their own and
// are the single definition used by PaymentsService and the invoice PDF.
//
// ROW MEANING (each Payment row = one transaction/attempt, `amount` in BDT):
//   PAID            money received            -> counts `amount` as received
//   PARTIALLY_PAID  part of the order received-> counts `amount` as received,
//                   EXCEPT a legacy row whose amount >= order total (see below)
//   REFUNDED        money returned            -> counts `amount` as refunded
//   UNPAID          pending / not yet collected -> counts nothing
//   FAILED          attempt failed             -> counts nothing
//
// LEGACY ROWS: the order-level endpoint (PATCH /orders/:id/payment-status)
// keeps ONE row per order (the COD row, amount = order total) and just writes
// a status onto it. A PARTIALLY_PAID status on such a row says "some money was
// collected" but not how much — `amount` is the full order total, not a
// receipt. Such a row cannot be quantified: it is flagged `unquantifiedPartial`
// and contributes 0 to `receivedCents`.
//
// DERIVED ORDER STATUS (first matching rule wins), net = received - refunded:
//   1. received > 0 and net >= total            -> PAID
//   2. net > 0, or an unquantified partial row  -> PARTIALLY_PAID
//   3. refunded > 0                             -> REFUNDED
//   4. at least one row and every row FAILED    -> FAILED
//   5. otherwise                                -> UNPAID
//
// INVARIANTS enforced on every write through /payments:
//   I1. net received never exceeds the order total.
//   I2. a refund cannot exceed the money received.
//   I3. money rows (PAID/PARTIALLY_PAID/REFUNDED) have amount > 0; a
//       PARTIALLY_PAID row must be strictly less than the order total.
//   I4. money already recorded cannot be set back to UNPAID/FAILED, an
//       existing row is never converted INTO a refund, and REFUNDED is final.
//       A refund is always recorded as its OWN new REFUNDED row for the amount
//       returned (so received and refunded are never subtracted twice).
// All arithmetic is in integer cents to avoid float drift.
// ============================================================================

export type LedgerStatus = 'UNPAID' | 'PAID' | 'PARTIALLY_PAID' | 'REFUNDED' | 'FAILED';

export interface LedgerRow {
  id?: string;
  amount: unknown; // number | string | Prisma.Decimal
  status: LedgerStatus | string;
}

export interface LedgerSummary {
  totalCents: number;
  receivedCents: number;
  refundedCents: number;
  netCents: number;
  dueCents: number;
  unquantifiedPartial: boolean;
  derivedStatus: LedgerStatus;
}

export const MONEY_STATUSES: readonly string[] = ['PAID', 'PARTIALLY_PAID', 'REFUNDED'];

export function toCents(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function formatCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function isMoneyStatus(status: string): boolean {
  return MONEY_STATUSES.includes(status);
}

export function summarisePayments(rows: LedgerRow[], orderTotal: unknown): LedgerSummary {
  const totalCents = toCents(orderTotal);
  let receivedCents = 0;
  let refundedCents = 0;
  let unquantifiedPartial = false;

  for (const row of rows) {
    const cents = toCents(row.amount);
    if (row.status === 'PAID') {
      receivedCents += cents;
    } else if (row.status === 'PARTIALLY_PAID') {
      if (cents >= totalCents) unquantifiedPartial = true;
      else receivedCents += cents;
    } else if (row.status === 'REFUNDED') {
      refundedCents += cents;
    }
  }

  const netCents = receivedCents - refundedCents;
  let derivedStatus: LedgerStatus;
  if (receivedCents > 0 && netCents >= totalCents) derivedStatus = 'PAID';
  else if (netCents > 0 || unquantifiedPartial) derivedStatus = 'PARTIALLY_PAID';
  else if (refundedCents > 0) derivedStatus = 'REFUNDED';
  else if (rows.length > 0 && rows.every((r) => r.status === 'FAILED')) derivedStatus = 'FAILED';
  else derivedStatus = 'UNPAID';

  return {
    totalCents,
    receivedCents,
    refundedCents,
    netCents,
    dueCents: Math.max(0, totalCents - Math.max(0, netCents)),
    unquantifiedPartial,
    derivedStatus,
  };
}

/** I3 — rules about a single row. Returns an error message or null. */
export function validateRow(row: LedgerRow, orderTotal: unknown): string | null {
  const cents = toCents(row.amount);
  const totalCents = toCents(orderTotal);
  if (cents < 0) return 'Payment amount cannot be negative';
  if (cents > totalCents) {
    return `Payment amount ${formatCents(cents)} exceeds the order total ${formatCents(totalCents)}`;
  }
  if (isMoneyStatus(row.status) && cents === 0) {
    return `A ${String(row.status).toLowerCase().replace('_', ' ')} payment must have an amount greater than zero`;
  }
  if (row.status === 'PARTIALLY_PAID' && cents >= totalCents) {
    return 'A partial payment must be less than the order total; use PAID for the full amount (or add a payment for the amount actually received)';
  }
  return null;
}

/**
 * I1 + I2 — rules about the whole ledger. `checkRefund` is true only when the
 * write being validated creates/marks a REFUNDED row, so a legacy order whose
 * single COD row was set to REFUNDED at order level is never blocked from
 * unrelated edits.
 */
export function validateLedger(
  rows: LedgerRow[],
  orderTotal: unknown,
  checkRefund: boolean,
  // Optional policy cap on TOTAL refunds (platform-fee refund policy, see
  // refund-policy.util.ts). Absent = only the "never more than received" rule.
  policyViolation?: (s: { receivedCents: number; refundedCents: number }) => string | null,
): string | null {
  const s = summarisePayments(rows, orderTotal);
  if (s.netCents > s.totalCents) {
    return `Recorded payments would exceed the order total by ${formatCents(s.netCents - s.totalCents)} (total ${formatCents(s.totalCents)}, already received ${formatCents(s.receivedCents - s.refundedCents)}); record only the remaining due amount instead`;
  }
  if (checkRefund && s.refundedCents > s.receivedCents) {
    return `Refund ${formatCents(s.refundedCents)} exceeds the money received ${formatCents(s.receivedCents)}`;
  }
  if (checkRefund && policyViolation) {
    return policyViolation({ receivedCents: s.receivedCents, refundedCents: s.refundedCents });
  }
  return null;
}

/** I4 — status transitions of an existing row. */
export function validateTransition(from: string, to: string): string | null {
  if (from === to) return null;
  if (from === 'REFUNDED') return 'A refunded payment is final and cannot be changed';
  if (to === 'REFUNDED') {
    return 'To refund, record a separate REFUNDED payment for the amount returned; an existing payment is not converted into a refund';
  }
  if ((from === 'PAID' || from === 'PARTIALLY_PAID') && (to === 'UNPAID' || to === 'FAILED')) {
    return 'Money already recorded cannot be reverted to unpaid/failed; record a refund instead';
  }
  return null;
}

/**
 * What an invoice should print for Paid / Due, from the LIVE payment state
 * (payment status is live on invoices by design; the issued figures are not).
 *  - amountKnown=false : the order is PARTIALLY_PAID but no quantified
 *    receipt exists (legacy order-level status) — print "not recorded"
 *    rather than a wrong "Paid 0 / Due <total>".
 */
export function computeInvoicePaymentSummary(args: {
  paymentStatus: string;
  total: unknown;
  payments: LedgerRow[];
}): { paidCents: number; dueCents: number; amountKnown: boolean } {
  const totalCents = toCents(args.total);
  const s = summarisePayments(args.payments, args.total);

  if (args.paymentStatus === 'PAID') {
    return { paidCents: totalCents, dueCents: 0, amountKnown: true };
  }
  if (args.paymentStatus === 'REFUNDED') {
    // Money went back to the customer: nothing is owed on the invoice.
    return { paidCents: 0, dueCents: 0, amountKnown: true };
  }
  if (args.paymentStatus === 'PARTIALLY_PAID') {
    if (s.netCents > 0) {
      return { paidCents: Math.min(s.netCents, totalCents), dueCents: s.dueCents, amountKnown: true };
    }
    return { paidCents: 0, dueCents: totalCents, amountKnown: false };
  }
  return { paidCents: 0, dueCents: totalCents, amountKnown: true };
}

// ============================================================================
// Order-level payment status (P9)
//
// PATCH /orders/:id/payment-status is the legacy "COD" control: it says "this
// order's payment status is X". It used to copy X onto the order AND onto
// `payments[0]`, with none of the ledger rules. It is now expressed as a PLAN of
// ledger operations that must satisfy the SAME invariants as /payments (I1–I4)
// and must leave Order.paymentStatus equal to the status DERIVED from the rows.
//
// SCOPE: orders with 0 or 1 payment rows (the legacy COD shape). With several
// rows the status follows the ledger and is managed through /payments.
//
// DECISIONS (each one follows from an invariant; the ambiguous ones are listed
// in the P9 report rather than guessed):
//  * -> PAID / PARTIALLY_PAID are refused on cancelled / failed-delivery /
//    returned orders (unchanged rule, shared with /payments).
//  * -> PARTIALLY_PAID from an unpaid row stamps the legacy "partially paid,
//    amount not recorded" marker (row amount = order total => `unquantified`).
//    This is the one place a PARTIALLY_PAID row may equal the total.
//  * -> REFUNDED never converts a row (I4): it ADDS a REFUNDED row for the money
//    actually received. Only a quantified PAID row can be refunded; a refund of
//    unpaid/failed/unquantified-partial is refused (nothing, or an unknown
//    amount, was received).
//  * Recorded money is never un-paid (PAID/PARTIALLY_PAID -> UNPAID/FAILED) and
//    PAID is never downgraded to the unquantified partial marker.
//  * REFUNDED is final.
//  * After applying the operations the derived status MUST equal the requested
//    status; otherwise the request contradicts the payment records and is refused.
// ============================================================================
export const COLLECTION_BLOCKED_STATUSES: readonly string[] = ['CANCELLED', 'FAILED_DELIVERY', 'RETURNED'];

/** null when the receipt is allowed; otherwise the user-facing reason. */
export function receiptBlockedMessage(orderStatus: string, requested: string): string | null {
  if ((requested === 'PAID' || requested === 'PARTIALLY_PAID') && COLLECTION_BLOCKED_STATUSES.includes(orderStatus)) {
    return `Cannot record a payment on an order that is ${orderStatus.toLowerCase().replace('_', ' ')}`;
  }
  return null;
}

export type OrderLevelOp =
  | { kind: 'updateRow'; id: string; status: LedgerStatus }
  | { kind: 'createRow'; status: LedgerStatus; amount: number; gateway?: string };

export interface OrderLevelPlan {
  error?: string;
  ops: OrderLevelOp[];
  /** what Order.paymentStatus will be after the ops (always the derived status) */
  resultStatus?: LedgerStatus;
}

export interface OrderLevelRow {
  id: string;
  amount: unknown;
  status: string;
  gateway?: string | null;
}

export function planOrderLevelChange(args: {
  orderStatus: string;
  orderTotal: unknown;
  rows: OrderLevelRow[];
  requested: LedgerStatus;
  // Set by the caller only when the order carries a platform fee: a non-null
  // message refuses the AUTOMATIC full refund (see refund-policy.util.ts).
  autoRefundBlocked?: string | null;
}): OrderLevelPlan {
  const { orderStatus, orderTotal, rows, requested } = args;
  const refuse = (error: string): OrderLevelPlan => ({ error, ops: [] });
  const totalCents = toCents(orderTotal);
  const totalAmount = totalCents / 100;

  if (rows.length > 1) {
    return refuse(
      'This order has multiple payment records; its payment status follows them. Record or adjust payments individually instead.',
    );
  }
  const blocked = receiptBlockedMessage(orderStatus, requested);
  if (blocked) return refuse(blocked);

  const ops: OrderLevelOp[] = [];
  const row = rows[0];
  const current: string = row ? row.status : 'UNPAID';

  if (current === 'REFUNDED' && requested !== 'REFUNDED') {
    return refuse('A refunded payment is final and cannot be changed');
  }
  if ((current === 'PAID' || current === 'PARTIALLY_PAID') && (requested === 'UNPAID' || requested === 'FAILED')) {
    return refuse(
      'Money already recorded cannot be reverted to unpaid/failed; record a refund instead',
    );
  }
  if (current === 'PAID' && requested === 'PARTIALLY_PAID') {
    return refuse(
      'A fully paid order cannot be downgraded to partially paid; record a refund for the amount returned instead',
    );
  }

  if (requested === 'REFUNDED') {
    if (!row) return refuse('Nothing has been received on this order, so there is nothing to refund');
    if (current === 'REFUNDED') return { ops: [], resultStatus: 'REFUNDED' };
    if (current === 'PAID') {
      if (args.autoRefundBlocked) return refuse(args.autoRefundBlocked);
      const received = toCents(row.amount);
      if (received <= 0) return refuse('There is no recorded amount to refund');
      ops.push({ kind: 'createRow', status: 'REFUNDED', amount: received / 100, gateway: row.gateway ?? undefined });
    } else if (current === 'PARTIALLY_PAID') {
      return refuse(
        'The amount received on this partially paid order was not recorded, so a refund amount cannot be validated. Record the amount received as a payment first, then record the refund.',
      );
    } else {
      return refuse('Nothing has been received on this order, so there is nothing to refund');
    }
  } else if (!row) {
    // no payment record yet: only creates one when something is being recorded
    if (requested !== 'UNPAID') ops.push({ kind: 'createRow', status: requested, amount: totalAmount });
  } else if (current !== requested) {
    ops.push({ kind: 'updateRow', id: row.id, status: requested });
  }

  // ---- validate the RESULTING ledger with the shared invariants -------------
  const after: LedgerRow[] = row ? [{ id: row.id, amount: row.amount, status: current }] : [];
  for (const op of ops) {
    if (op.kind === 'updateRow') {
      const r = after.find((x) => x.id === op.id)!;
      r.status = op.status;
    } else {
      after.push({ id: '__new__', amount: op.amount, status: op.status });
    }
  }
  for (const r of after) {
    // the unquantified partial marker (amount == total) is the documented legacy
    // exception to "a partial must be less than the total"
    const legacyMarker = r.status === 'PARTIALLY_PAID' && toCents(r.amount) >= totalCents;
    if (!legacyMarker) {
      const e = validateRow(r, orderTotal);
      if (e) return refuse(e);
    }
  }
  const ledgerError = validateLedger(after, orderTotal, ops.some((o) => o.kind === 'createRow' && o.status === 'REFUNDED'));
  if (ledgerError) return refuse(ledgerError);

  const derived = summarisePayments(after, orderTotal).derivedStatus;
  if (derived !== requested) {
    return refuse(
      `The payment records of this order say "${derived}", so it cannot be set to "${requested}" here. Record the missing payment(s) individually instead.`,
    );
  }
  return { ops, resultStatus: derived };
}
