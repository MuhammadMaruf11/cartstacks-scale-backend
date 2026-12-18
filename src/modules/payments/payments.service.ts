/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PaymentStatus } from '@prisma/client';
import { CreatePaymentDto } from './dto/create-payments.dto';
import { UpdatePaymentDto } from './dto/update-payments.dto';
import {
  isMoneyStatus,
  LedgerRow,
  summarisePayments,
  toCents,
  validateLedger,
  validateRow,
  validateTransition,
} from './payment-ledger.util';
import { assertCanReceive, loadLedger, lockOrder, refundPolicyCheck, syncOrderStatus, writeAuditTx } from './payment-ledger.tx';
import { allocateRefundFee } from './refund-allocation.util';
import { REFUND_POLICY_SETTING_KEY, resolveRefundPolicy } from './refund-policy.util';
import type { LockedOrder, Tx } from './payment-ledger.tx';
import { recordOrderEvent } from '../orders/order-foundation.util';
import { staffActor } from '../orders/order-history.util';

// See payment-ledger.util.ts for the full, documented rules. In short:
//  * Order.paymentStatus is DERIVED from every Payment row of the order, never
//    copied from the row that was just edited.
//  * Every write runs in ONE transaction that first locks the order row
//    (SELECT … FOR UPDATE). Concurrent writers for the same order are therefore
//    serialised, so each one validates against the committed result of the
//    previous one — two simultaneous "PAID 600" requests on a 1000 order cannot
//    both succeed.
//  * Money rows are never deleted; settled gateway evidence is never overwritten.

// Two identical money rows (same order, gateway, status, amount) with no reference
// and no idempotency key inside this window are treated as a double submit.
const DUPLICATE_WINDOW_MS = 60_000;

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  private fail(message: string | null) {
    if (message) throw new BadRequestException(message);
  }

  /**
   * Runs `fn` inside a transaction holding a row lock on the order. The order
   * is (re)read AFTER the lock is acquired so status/total/paymentStatus are
   * the committed values.
   */
  private async withLockedOrder<T>(
    orderId: string,
    onMissing: () => Error,
    fn: (tx: Tx, order: LockedOrder) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx: Tx) => {
        const order = await lockOrder(tx, orderId);
        if (!order) throw onMissing();
        return fn(tx, order);
      });
    } catch (err) {
      // txnId / idempotencyKey are @unique: a duplicate gateway callback or a
      // double submit that slipped past the in-transaction replay check lands here.
      if ((err as { code?: string })?.code === 'P2002') {
        const target = JSON.stringify((err as { meta?: { target?: unknown } })?.meta?.target ?? '');
        throw new ConflictException(
          target.includes('idempotencyKey')
            ? 'This request was already submitted (idempotency key already used)'
            : 'A payment with this transaction id already exists',
        );
      }
      throw err;
    }
  }

  async create(dto: CreatePaymentDto, actorId?: string) {
    const status = dto.status ?? PaymentStatus.UNPAID;
    return this.withLockedOrder(
      dto.orderId,
      () => new BadRequestException('Order not found'),
      async (tx, order) => {
        // ---- replay / duplicate protection (all under the order lock) --------
        if (dto.idempotencyKey) {
          const prior = await tx.payment.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
          if (prior) {
            const same =
              prior.orderId === order.id &&
              prior.status === status &&
              prior.gateway === dto.gateway &&
              toCents(prior.amount) === toCents(dto.amount);
            if (same) return prior; // retry of an already-recorded request
            throw new ConflictException('This idempotency key was already used for a different payment');
          }
        } else if (!dto.txnId && isMoneyStatus(status)) {
          const recent = await tx.payment.findFirst({
            where: {
              orderId: order.id,
              gateway: dto.gateway,
              status,
              amount: dto.amount,
              createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
            },
            select: { id: true },
          });
          if (recent) {
            throw new ConflictException(
              'An identical payment was recorded for this order in the last minute. If this is a genuine second payment, add a transaction reference.',
            );
          }
        }

        assertCanReceive(order.status, status);
        const candidate: LedgerRow = { id: '__new__', amount: dto.amount, status };
        this.fail(validateRow(candidate, order.total));

        const rows = await loadLedger(tx, order.id);
        const isRefund = status === PaymentStatus.REFUNDED;
        this.fail(
          validateLedger(
            [...rows, candidate],
            order.total,
            isRefund,
            // platform-fee refund policy (only read for a refund on an order with a fee)
            isRefund ? await refundPolicyCheck(tx, order) : undefined,
          ),
        );

        // ---- refund accounting: fee portion, explicit per policy -------------
        let platformFeeAmount: number | undefined;
        if (isRefund) {
          const feeCents = toCents(order.platformFee ?? 0);
          let policy = resolveRefundPolicy(undefined);
          if (feeCents > 0) {
            const setting = await tx.siteSetting.findUnique({ where: { key: REFUND_POLICY_SETTING_KEY } });
            policy = resolveRefundPolicy(setting?.value);
          }
          const prior = await tx.payment.aggregate({
            where: { orderId: order.id, status: PaymentStatus.REFUNDED },
            _sum: { amount: true, platformFeeAmount: true },
          });
          const allocation = allocateRefundFee({
            policy,
            orderTotalCents: toCents(order.total),
            feeCents,
            alreadyRefundedCents: toCents(prior._sum.amount ?? 0),
            alreadyFeeRefundedCents: toCents(prior._sum.platformFeeAmount ?? 0),
            refundCents: toCents(dto.amount),
            requestedFeeCents: dto.platformFeeAmount === undefined ? undefined : toCents(dto.platformFeeAmount),
          });
          this.fail(allocation.error ?? null);
          platformFeeAmount = allocation.feeCents / 100;
        }

        const created = await tx.payment.create({
          data: {
            orderId: order.id,
            gateway: dto.gateway,
            amount: dto.amount,
            status,
            txnId: dto.txnId,
            rawResponse: dto.rawResponse as any,
            recordedById: actorId ?? null,
            source: 'ADMIN_PAYMENTS',
            reason: dto.reason,
            idempotencyKey: dto.idempotencyKey,
            ...(platformFeeAmount !== undefined && { platformFeeAmount }),
          },
        });
        const derived = await syncOrderStatus(tx, order, [...rows, created]);

        if (isMoneyStatus(status)) {
          // ORDER HISTORY (11CB/11DA): money receipt / refund, same transaction as the payment row. dedupeKey = the new
          // payment row, so a replay can never record it twice. Metadata: ids, money and flags only (no free text).
          await recordOrderEvent(tx as any, {
            orderId: order.id,
            orderNumber: order.orderNumber,
            type: 'PAYMENT_RECORDED',
            ...staffActor(actorId),
            fromPaymentStatus: order.paymentStatus,
            toPaymentStatus: derived,
            metadata: {
              kind: isRefund ? 'REFUND' : 'RECEIPT',
              paymentId: created.id,
              gateway: dto.gateway,
              amount: dto.amount,
              status,
              ...(platformFeeAmount !== undefined ? { platformFeeAmount } : {}),
              hasReference: Boolean(dto.txnId),
            },
            dedupeKey: `payment:${created.id}:recorded`,
          });
          await writeAuditTx(tx, {
            actorId,
            action: isRefund ? 'payment.refund_recorded' : 'payment.receipt_recorded',
            module: 'payments',
            entityId: created.id,
            before: { orderId: order.id, paymentStatus: order.paymentStatus },
            after: {
              orderId: order.id,
              gateway: dto.gateway,
              amount: dto.amount,
              status,
              platformFeeAmount: platformFeeAmount ?? null,
              reason: dto.reason ?? null,
              hasReference: Boolean(dto.txnId),
              paymentStatus: derived,
            },
          });
        }
        return created;
      },
    );
  }

  async findAll(params?: {
    page?: number;
    limit?: number;
    orderId?: string;
    status?: PaymentStatus;
  }) {
    // P6: bounded paging (was passed straight to Prisma `take`).
    const page = Math.max(1, Math.floor(Number(params?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(params?.limit) || 20)));
    const skip = (page - 1) * limit;

    const where = {
      ...(params?.orderId && { orderId: params.orderId }),
      ...(params?.status && { status: params.status }),
    };

    const [data, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        include: {
          order: { select: { id: true, orderNumber: true, total: true } },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.payment.count({ where }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const record = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        order: { select: { id: true, orderNumber: true, total: true } },
      },
    });
    if (!record) throw new NotFoundException('Payment not found');
    return record;
  }

  async update(id: string, dto: UpdatePaymentDto, actorId?: string) {
    const existing = await this.findOne(id); // 404 before taking any lock
    return this.withLockedOrder(
      existing.orderId,
      () => new NotFoundException('Order not found'),
      async (tx, order) => {
        // Re-read under the lock: another request may have changed this row.
        const current = await tx.payment.findUnique({ where: { id } });
        if (!current) throw new NotFoundException('Payment not found');

        const nextStatus: PaymentStatus = dto.status ?? current.status;
        const statusChanges = nextStatus !== current.status;

        if (statusChanges) {
          this.fail(validateTransition(current.status, nextStatus));
          assertCanReceive(order.status, nextStatus);
        }

        // Settled money keeps its gateway evidence: set once, never rewritten.
        if (isMoneyStatus(current.status)) {
          if (dto.txnId !== undefined && current.txnId && dto.txnId !== current.txnId) {
            throw new BadRequestException('The transaction id of a settled payment cannot be changed');
          }
          if (dto.rawResponse !== undefined && current.rawResponse != null) {
            throw new BadRequestException('The gateway response of a settled payment cannot be overwritten');
          }
        }

        const rows = await loadLedger(tx, order.id);
        const next = rows.map((r) => (r.id === id ? { ...r, status: nextStatus } : r));

        if (statusChanges) {
          this.fail(validateRow({ id, amount: current.amount, status: nextStatus }, order.total));
          // Refund rows only come from create() (validateTransition forbids
          // converting a row into REFUNDED), so no refund check is needed here.
          this.fail(validateLedger(next, order.total, false));
        }

        const data: Record<string, unknown> = {};
        if (dto.status !== undefined) data.status = dto.status;
        // A row turning into recorded money (e.g. the COD row UNPAID -> PAID) is the
        // receipt: remember who recorded it and where from. Evidence set earlier is
        // never overwritten.
        const becomesMoney = statusChanges && isMoneyStatus(nextStatus) && !isMoneyStatus(current.status);
        if (becomesMoney) {
          if (!current.recordedById) data.recordedById = actorId ?? null;
          if (!current.source) data.source = 'ADMIN_PAYMENTS';
        }
        if (dto.txnId !== undefined) data.txnId = dto.txnId;
        if (dto.rawResponse !== undefined) data.rawResponse = dto.rawResponse;

        const updated = Object.keys(data).length
          ? await tx.payment.update({ where: { id }, data })
          : current;
        const derived = await syncOrderStatus(tx, order, next);
        if (statusChanges && isMoneyStatus(nextStatus)) {
          // ORDER HISTORY (11CB/11DA): a payment row turning into (or moving between) recorded-money statuses is a
          // receipt change; recorded in the same transaction as the row update.
          await recordOrderEvent(tx as any, {
            orderId: order.id,
            orderNumber: order.orderNumber,
            type: 'PAYMENT_RECORDED',
            ...staffActor(actorId),
            fromPaymentStatus: order.paymentStatus,
            toPaymentStatus: derived,
            metadata: {
              kind: 'RECEIPT',
              paymentId: id,
              gateway: current.gateway,
              amount: Number(current.amount),
              status: nextStatus,
              previousStatus: current.status,
              hasReference: Boolean(updated.txnId ?? current.txnId),
            },
            dedupeKey: `payment:${id}:${current.status}:${nextStatus}`,
          });
        }
        if (becomesMoney) {
          await writeAuditTx(tx, {
            actorId,
            action: 'payment.receipt_recorded',
            module: 'payments',
            entityId: id,
            before: { orderId: order.id, status: current.status, paymentStatus: order.paymentStatus },
            after: {
              orderId: order.id,
              gateway: current.gateway,
              amount: Number(current.amount),
              status: nextStatus,
              hasReference: Boolean(updated.txnId ?? current.txnId),
              paymentStatus: derived,
            },
          });
        }
        return updated;
      },
    );
  }

  async remove(id: string) {
    const existing = await this.findOne(id);
    return this.withLockedOrder(
      existing.orderId,
      () => new NotFoundException('Order not found'),
      async (tx, order) => {
        const current = await tx.payment.findUnique({ where: { id } });
        if (!current) throw new NotFoundException('Payment not found');

        // Financial records are never deleted: money rows (PAID / PARTIALLY_PAID /
        // REFUNDED) and anything carrying gateway evidence (txnId / rawResponse,
        // including FAILED attempts) are the audit trail. Only a bare, never-
        // settled placeholder (UNPAID / FAILED without evidence) may be removed.
        if (
          isMoneyStatus(current.status) ||
          current.txnId ||
          current.rawResponse != null
        ) {
          throw new BadRequestException(
            'A payment that records money or gateway activity cannot be deleted; change its status (e.g. record a refund) instead',
          );
        }

        await tx.payment.delete({ where: { id } });
        const rows = (await loadLedger(tx, order.id)).filter((r) => r.id !== id);
        await syncOrderStatus(tx, order, rows);
        return current;
      },
    );
  }
}
