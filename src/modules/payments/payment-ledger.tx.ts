/* eslint-disable @typescript-eslint/no-explicit-any */
import { assertNotHistoricalOrder } from '../orders/order-historical.guard';
import { redactAuditData } from '../rbac/audit-redact.util';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import {
  autoRefundBlockedMessage,
  refundPolicyViolation,
  REFUND_POLICY_SETTING_KEY,
  resolveRefundPolicy,
} from './refund-policy.util';
import {
  LedgerRow,
  LedgerStatus,
  planOrderLevelChange,
  receiptBlockedMessage,
  summarisePayments,
  toCents,
} from './payment-ledger.util';

// Transactional half of the payment ledger (P9). The pure rules live in
// payment-ledger.util.ts; THIS file is what both PaymentsService (/payments) and
// OrdersService (PATCH /orders/:id/payment-status) call, so the two entry points
// lock, read, validate and re-derive in exactly the same way.
//
// Every function takes the caller's interactive-transaction client (`tx`) —
// nothing here opens its own transaction.

export type Tx = any; // Prisma.TransactionClient (only the calls below are used)

export interface LockedOrder {
  id: string;
  /** shown in order-history events (optional: older callers / test doubles may omit it) */
  orderNumber?: string | null;
  status: OrderStatus;
  total: unknown;
  paymentStatus: PaymentStatus;
  /** customer-paid platform fee on the order (0 / absent on older orders) */
  platformFee?: unknown;
}

/** Same rule for every entry point: no money RECEIVED on cancelled/failed-delivery/returned orders. */
export function assertCanReceive(orderStatus: OrderStatus, status: PaymentStatus) {
  const message = receiptBlockedMessage(orderStatus, status);
  if (message) throw new BadRequestException(message);
}

/**
 * `SELECT … FOR UPDATE` on the order row, then (re)read it. Concurrent payment
 * writers for ONE order — from /payments or from the order-level endpoint — are
 * serialised here, and each sees the previous one's committed result.
 */
export async function lockOrder(tx: Tx, orderId: string): Promise<LockedOrder | null> {
  await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true, orderNumber: true, status: true, total: true, paymentStatus: true, platformFee: true, deletedAt: true, offloadedAt: true, importSource: true },
  });
  // 11ED-A: every payment writer (/payments and the order-level endpoint) funnels through this row lock, so a soft-deleted
  // order's payment records can never be changed. Checked AFTER the lock, so a delete that committed first is always seen.
  if (order && (order as any).deletedAt) {
    throw new ConflictException(`Order ${order.orderNumber ?? order.id} is deleted; its payment records cannot be changed. Restore the order first.`);
  }
  // PHASE 08A: historical imported orders are read-only history: no payment record may be added, changed or removed.
  await assertNotHistoricalOrder(order as any, tx as any);
  // 11EH: an offloaded order's items are in a package; money records stay as they are until the order is restored.
  if (order && (order as any).offloadedAt) {
    throw new ConflictException(`Order ${order.orderNumber ?? order.id} is offloaded; its payment records cannot be changed. Restore the order first.`);
  }
  return (order as LockedOrder) ?? null;
}

/**
 * Policy check for a REFUNDED write on an order that carries a platform fee:
 * returns the validator for validateLedger(), or undefined when the order has no
 * fee (then the policy is irrelevant and the setting is not even read).
 */
export async function refundPolicyCheck(tx: Tx, order: LockedOrder) {
  const feeCents = toCents(order.platformFee ?? 0);
  if (feeCents <= 0) return undefined;
  const setting = await tx.siteSetting.findUnique({ where: { key: REFUND_POLICY_SETTING_KEY } });
  const policy = resolveRefundPolicy(setting?.value);
  return (s: { receivedCents: number; refundedCents: number }) =>
    refundPolicyViolation({ ...s, platformFeeCents: feeCents, policy });
}

/**
 * Audit row written INSIDE the caller's transaction, so a financial change and
 * its history commit or roll back together. Never put customer personal data
 * here — ids, amounts, statuses and the admin-entered reason only.
 */
export async function writeAuditTx(
  tx: Tx,
  entry: { actorId?: string | null; action: string; module: string; entityId?: string | null; before?: unknown; after?: unknown },
) {
  await tx.auditLog.create({
    data: redactAuditData({
      actorId: entry.actorId ?? null,
      action: entry.action,
      module: entry.module,
      entityId: entry.entityId ?? null,
      before: (entry.before ?? undefined) as any,
      after: (entry.after ?? undefined) as any,
    }),
  });
}

export async function loadLedger(tx: Tx, orderId: string): Promise<LedgerRow[]> {
  return tx.payment.findMany({
    where: { orderId },
    select: { id: true, amount: true, status: true },
  });
}

/** Recomputes Order.paymentStatus from the full history; writes only on change. */
export async function syncOrderStatus(tx: Tx, order: LockedOrder, rows: LedgerRow[]): Promise<PaymentStatus> {
  const derived = summarisePayments(rows, order.total).derivedStatus as PaymentStatus;
  if (derived !== order.paymentStatus) {
    await tx.order.update({ where: { id: order.id }, data: { paymentStatus: derived } });
  }
  return derived;
}

export interface OrderLevelResult {
  before: PaymentStatus;
  after: PaymentStatus;
  changed: boolean;
}

/**
 * The order-level payment-status change, run inside the caller's transaction.
 * Locks the order, re-reads order + payments (so nothing stale from before the
 * transaction is trusted), builds the plan with the shared rules, executes it, and
 * sets Order.paymentStatus to the status DERIVED from the resulting records.
 * See planOrderLevelChange for the rules and the documented decisions.
 */
export async function applyOrderLevelPaymentStatus(
  tx: Tx,
  args: { orderId: string; status: PaymentStatus; codGateway: string; actorId?: string },
): Promise<OrderLevelResult> {
  const order = await lockOrder(tx, args.orderId);
  if (!order) throw new NotFoundException('Order not found');

  const rows: any[] = await tx.payment.findMany({
    where: { orderId: order.id },
    orderBy: { createdAt: 'desc' },
    select: { id: true, amount: true, status: true, gateway: true },
  });

  // Already consistent and already what was asked for (e.g. a concurrent request
  // got there first): nothing to do — and no duplicate row / audit noise.
  const derivedNow = summarisePayments(rows, order.total).derivedStatus;
  if (args.status === derivedNow && order.paymentStatus === derivedNow) {
    return { before: order.paymentStatus, after: order.paymentStatus, changed: false };
  }

  // The platform-fee refund policy is only read for a refund on an order that
  // actually carries a fee.
  const feeCents = toCents(order.platformFee ?? 0);
  let autoRefundBlocked: string | null = null;
  if (args.status === 'REFUNDED' && feeCents > 0) {
    const setting = await tx.siteSetting.findUnique({ where: { key: REFUND_POLICY_SETTING_KEY } });
    autoRefundBlocked = autoRefundBlockedMessage(feeCents, resolveRefundPolicy(setting?.value));
  }

  const plan = planOrderLevelChange({
    orderStatus: order.status,
    orderTotal: order.total,
    rows,
    requested: args.status as LedgerStatus,
    autoRefundBlocked,
  });
  if (plan.error) throw new BadRequestException(plan.error);

  for (const op of plan.ops) {
    if (op.kind === 'updateRow') {
      await tx.payment.update({ where: { id: op.id }, data: { status: op.status } });
    } else {
      const isRefund = op.status === 'REFUNDED';
      await tx.payment.create({
        data: {
          orderId: order.id,
          gateway: op.gateway || args.codGateway,
          amount: op.amount,
          status: op.status,
          recordedById: args.actorId ?? null,
          source: 'ADMIN_ORDER_STATUS',
          // The automatic order-level refund returns everything received, so the
          // whole fee (if the order carries one and the policy allowed this
          // path) is part of it; fee-less orders record an explicit 0.
          ...(isRefund && { platformFeeAmount: Math.min(feeCents, toCents(op.amount)) / 100, reason: 'Order-level payment status set to REFUNDED' }),
        },
      });
    }
  }

  const after = (plan.resultStatus ?? args.status) as PaymentStatus;
  if (after !== order.paymentStatus) {
    await tx.order.update({ where: { id: order.id }, data: { paymentStatus: after } });
  }
  return { before: order.paymentStatus, after, changed: after !== order.paymentStatus || plan.ops.length > 0 };
}
