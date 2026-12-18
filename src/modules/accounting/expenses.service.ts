/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { writeAuditTx } from '../payments/payment-ledger.tx';
import { isValidYmd, resolvePeriod, todayDhaka } from './accounting-period.util';
import { CreateExpenseDto, UpdateExpenseDto, VoidExpenseDto } from './dto/expense.dto';
import { ExpensesQueryDto } from './dto/accounting-query.dto';

// EDIT / AUDIT POLICY (see docs/ACCOUNTING_DESIGN.md)
//  * never hard-deleted — a wrong entry is VOIDED (kept, excluded from totals);
//  * only ACTIVE expenses can be edited; VOIDED is final;
//  * every edit needs a reason, bumps `version` (optimistic check) and writes an
//    AuditLog row with before/after in the SAME transaction;
//  * the row is locked (SELECT … FOR UPDATE) so concurrent edits serialise.

const SELECT = {
  id: true, amount: true, expenseDate: true, category: true, method: true, description: true,
  reference: true, status: true, version: true, createdAt: true, updatedAt: true, voidedAt: true, voidReason: true,
  createdBy: { select: { id: true, name: true } },
  voidedBy: { select: { id: true, name: true } },
} as const;

const asDate = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`); // @db.Date is a UTC calendar date
const ymdOf = (d: Date) => d.toISOString().slice(0, 10);

export function assertExpenseDate(ymd: string, now: Date = new Date()) {
  if (!isValidYmd(ymd)) throw new BadRequestException('expenseDate must be a real date in YYYY-MM-DD format');
  if (ymd > todayDhaka(now)) throw new BadRequestException('An expense cannot be dated in the future');
}

const snapshot = (e: any) => ({
  amount: Number(e.amount), expenseDate: ymdOf(e.expenseDate), category: e.category, method: e.method,
  description: e.description, reference: e.reference ?? null, status: e.status, version: e.version,
});

@Injectable()
export class ExpensesService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateExpenseDto, actorId: string) {
    assertExpenseDate(dto.expenseDate);
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (dto.idempotencyKey) {
          const prior = await tx.expense.findUnique({ where: { idempotencyKey: dto.idempotencyKey }, select: SELECT });
          if (prior) {
            const same =
              Number(prior.amount) === dto.amount && ymdOf(prior.expenseDate) === dto.expenseDate &&
              prior.category === dto.category && prior.method === dto.method && prior.description === dto.description;
            if (same) return prior; // retry of an already-recorded request
            throw new ConflictException('This idempotency key was already used for a different expense');
          }
        }
        const created = await tx.expense.create({
          data: {
            amount: dto.amount, expenseDate: asDate(dto.expenseDate), category: dto.category, method: dto.method,
            description: dto.description, reference: dto.reference || null,
            idempotencyKey: dto.idempotencyKey ?? null, createdById: actorId,
          },
          select: SELECT,
        });
        await writeAuditTx(tx, { actorId, action: 'expense.created', module: 'accounting', entityId: created.id, after: snapshot(created) });
        return created;
      });
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002') {
        throw new ConflictException('This request was already submitted (idempotency key already used)');
      }
      throw e;
    }
  }

  async update(id: string, dto: UpdateExpenseDto, actorId: string) {
    if (dto.expenseDate !== undefined) assertExpenseDate(dto.expenseDate);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "expenses" WHERE "id" = ${id} FOR UPDATE`);
      const current = await tx.expense.findUnique({ where: { id } });
      if (!current) throw new NotFoundException('Expense not found');
      if (current.status !== 'ACTIVE') throw new BadRequestException('A voided expense cannot be edited');
      if (current.version !== dto.expectedVersion) {
        throw new ConflictException('This expense was changed by someone else. Reload it and try again.');
      }
      const data: Record<string, unknown> = {};
      if (dto.amount !== undefined && dto.amount !== Number(current.amount)) data.amount = dto.amount;
      if (dto.expenseDate !== undefined && dto.expenseDate !== ymdOf(current.expenseDate)) data.expenseDate = asDate(dto.expenseDate);
      if (dto.category !== undefined && dto.category !== current.category) data.category = dto.category;
      if (dto.method !== undefined && dto.method !== current.method) data.method = dto.method;
      if (dto.description !== undefined && dto.description !== current.description) data.description = dto.description;
      if (dto.reference !== undefined && (dto.reference || null) !== current.reference) data.reference = dto.reference || null;
      if (Object.keys(data).length === 0) throw new BadRequestException('Nothing was changed');

      const updated = await tx.expense.update({
        where: { id },
        data: { ...data, version: { increment: 1 } },
        select: SELECT,
      });
      await writeAuditTx(tx, {
        actorId, action: 'expense.updated', module: 'accounting', entityId: id,
        before: snapshot(current),
        after: { ...snapshot(updated), reason: dto.reason },
      });
      return updated;
    });
  }

  async void(id: string, dto: VoidExpenseDto, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "expenses" WHERE "id" = ${id} FOR UPDATE`);
      const current = await tx.expense.findUnique({ where: { id } });
      if (!current) throw new NotFoundException('Expense not found');
      // Repeating the request is harmless: no second audit row, no change.
      if (current.status === 'VOIDED') return tx.expense.findUnique({ where: { id }, select: SELECT });
      const updated = await tx.expense.update({
        where: { id },
        data: { status: 'VOIDED', voidedAt: new Date(), voidedById: actorId, voidReason: dto.reason, version: { increment: 1 } },
        select: SELECT,
      });
      await writeAuditTx(tx, {
        actorId, action: 'expense.voided', module: 'accounting', entityId: id,
        before: snapshot(current), after: { ...snapshot(updated), reason: dto.reason },
      });
      return updated;
    });
  }

  private where(q: ExpensesQueryDto, p: ReturnType<typeof resolvePeriod>) {
    const status = q.status ?? 'ACTIVE';
    return {
      expenseDate: { gte: asDate(p.fromDate), lte: asDate(p.toDate) },
      ...(status !== 'ALL' && { status }),
      ...(q.category && { category: q.category }),
      ...(q.method && { method: q.method }),
    } as Prisma.ExpenseWhereInput;
  }

  async list(q: ExpensesQueryDto) {
    const p = resolvePeriod(q.from, q.to);
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const where = this.where(q, p);
    const [data, total, sum, byCategory] = await Promise.all([
      this.prisma.expense.findMany({
        where, select: SELECT, orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }], skip: (page - 1) * limit, take: limit,
      }),
      this.prisma.expense.count({ where }),
      // totals ALWAYS exclude voided rows, whatever the list filter shows
      this.prisma.expense.aggregate({ where: { ...where, status: 'ACTIVE' }, _sum: { amount: true } }),
      this.prisma.expense.groupBy({ by: ['category'], where: { ...where, status: 'ACTIVE' }, _sum: { amount: true }, _count: { _all: true } }),
    ]);
    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      period: { from: p.fromDate, to: p.toDate },
      totals: {
        activeAmount: Number(sum._sum.amount ?? 0),
        byCategory: byCategory
          .map((r) => ({ category: r.category, amount: Number(r._sum.amount ?? 0), count: r._count._all }))
          .sort((a, b) => b.amount - a.amount),
      },
    };
  }

  /** Active expenses grouped by method for a Dhaka-date period (cash/bank + dashboard). */
  async totalsByMethod(p: ReturnType<typeof resolvePeriod>) {
    const rows = await this.prisma.expense.groupBy({
      by: ['method'],
      where: { status: 'ACTIVE', expenseDate: { gte: asDate(p.fromDate), lte: asDate(p.toDate) } },
      _sum: { amount: true },
      _count: { _all: true },
    });
    return rows.map((r) => ({ method: r.method, amount: Number(r._sum.amount ?? 0), count: r._count._all }));
  }

  /** Keyset-paged batch for CSV export (same filters as list()). */
  async exportBatch(q: ExpensesQueryDto, afterId: string | undefined, take: number) {
    const p = resolvePeriod(q.from, q.to);
    return this.prisma.expense.findMany({
      where: this.where(q, p), select: SELECT, take,
      orderBy: [{ expenseDate: 'desc' }, { id: 'desc' }],
      ...(afterId && { cursor: { id: afterId }, skip: 1 }),
    });
  }

  countForExport(q: ExpensesQueryDto) {
    return this.prisma.expense.count({ where: this.where(q, resolvePeriod(q.from, q.to)) });
  }
}
