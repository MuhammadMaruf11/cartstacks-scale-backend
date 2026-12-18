import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateExpenseDto, UpdateExpenseDto, VoidExpenseDto } from './dto/expense.dto';
import { CollectionsQueryDto, ExpensesQueryDto, PeriodQueryDto, TransactionsQueryDto } from './dto/accounting-query.dto';
import { CreatePaymentDto } from '../payments/dto/create-payments.dto';

// Needs the real class-validator / class-transformer (npm test). Mirrors the
// app's global ValidationPipe: whitelist + forbidNonWhitelisted + transform.
async function errors<T extends object>(cls: new () => T, plain: object) {
  const inst = plainToInstance(cls, plain);
  const errs = await validate(inst, { whitelist: true, forbidNonWhitelisted: true });
  return errs.map((e) => e.property).sort();
}
const okExpense = { amount: 100, expenseDate: '2026-10-01', category: 'OTHER', method: 'CASH', description: 'x' };

describe('expense DTO validation', () => {
  it('accepts a valid expense', async () => expect(await errors(CreateExpenseDto, okExpense)).toEqual([]));
  it.each([
    ['zero amount', { amount: 0 }, 'amount'],
    ['negative amount', { amount: -5 }, 'amount'],
    ['3 decimal places', { amount: 1.234 }, 'amount'],
    ['amount above the cap', { amount: 100_000_001 }, 'amount'],
    ['non-numeric amount', { amount: 'abc' }, 'amount'],
    ['bad date format', { expenseDate: '01/10/2026' }, 'expenseDate'],
    ['unknown category', { category: 'GAMBLING' }, 'category'],
    ['unknown method', { method: 'CHEQUE' }, 'method'],
    ['blank description', { description: '   ' }, 'description'],
    ['description too long', { description: 'x'.repeat(501) }, 'description'],
    ['short idempotency key', { idempotencyKey: 'abc' }, 'idempotencyKey'],
  ])('rejects %s', async (_n, patch, prop) => {
    expect(await errors(CreateExpenseDto, { ...okExpense, ...patch })).toContain(prop);
  });
  it('rejects unknown fields (forbidNonWhitelisted)', async () => {
    expect(await errors(CreateExpenseDto, { ...okExpense, status: 'VOIDED' })).toContain('status');
  });
  it('an edit requires expectedVersion and a reason; a void requires a reason', async () => {
    expect(await errors(UpdateExpenseDto, { amount: 5 })).toEqual(['expectedVersion', 'reason']);
    expect(await errors(UpdateExpenseDto, { expectedVersion: 1, reason: 'typo', amount: 5 })).toEqual([]);
    expect(await errors(VoidExpenseDto, {})).toEqual(['reason']);
    expect(await errors(VoidExpenseDto, { reason: ' ' })).toEqual(['reason']);
  });
});

describe('report query DTO validation', () => {
  it('dates must be YYYY-MM-DD; paging is bounded', async () => {
    expect(await errors(PeriodQueryDto, { from: '2026-10-01', to: '2026-10-31' })).toEqual([]);
    expect(await errors(PeriodQueryDto, { from: '2026/10/01' })).toEqual(['from']);
    expect(await errors(TransactionsQueryDto, { limit: '500' })).toEqual(['limit']);
    expect(await errors(TransactionsQueryDto, { page: '0' })).toEqual(['page']);
    expect(await errors(TransactionsQueryDto, { type: 'EVERYTHING' })).toEqual(['type']);
    expect(await errors(CollectionsQueryDto, { view: 'LATE' })).toEqual(['view']);
    expect(await errors(ExpensesQueryDto, { category: 'NOPE' })).toEqual(['category']);
  });
});

describe('payment DTO: refund requirements', () => {
  const base = { orderId: 'o1', gateway: 'cod', amount: 100 };
  it('a refund needs a reason and an idempotency key', async () => {
    expect(await errors(CreatePaymentDto, { ...base, status: 'REFUNDED' })).toEqual(['idempotencyKey', 'reason']);
    expect(await errors(CreatePaymentDto, { ...base, status: 'REFUNDED', reason: 'returned', idempotencyKey: 'refund-0001' })).toEqual([]);
  });
  it('a plain receipt needs neither; the fee portion must be a non-negative 2-decimal number', async () => {
    expect(await errors(CreatePaymentDto, { ...base, status: 'PAID' })).toEqual([]);
    expect(await errors(CreatePaymentDto, { ...base, status: 'REFUNDED', reason: 'r', idempotencyKey: 'refund-0001', platformFeeAmount: -1 })).toEqual(['platformFeeAmount']);
    expect(await errors(CreatePaymentDto, { ...base, status: 'REFUNDED', reason: 'r', idempotencyKey: 'refund-0001', platformFeeAmount: 1.234 })).toEqual(['platformFeeAmount']);
  });
});
