import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { assertExpenseDate, ExpensesService } from './expenses.service';

// In-memory stand-in for the Prisma calls ExpensesService makes. $transaction
// restores a snapshot when the callback throws, so "rolled back" is observable
// (an expense and its audit row commit or fail together).
function harness() {
  let db = { expenses: [] as any[], audits: [] as any[] };
  let seq = 0;
  const pick = (e: any) => (e ? { ...e, createdBy: { id: e.createdById, name: 'Admin' }, voidedBy: null } : null);
  const tx: any = {
    $queryRaw: async () => [],
    expense: {
      findUnique: async ({ where }: any) =>
        pick(where.id ? db.expenses.find((e) => e.id === where.id) : db.expenses.find((e) => e.idempotencyKey === where.idempotencyKey)),
      create: async ({ data }: any) => {
        if (data.idempotencyKey && db.expenses.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = { id: `e${++seq}`, status: 'ACTIVE', version: 1, reference: null, voidedAt: null, voidReason: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        db.expenses.push(row);
        return pick(row);
      },
      update: async ({ where, data }: any) => {
        const row = db.expenses.find((e) => e.id === where.id)!;
        const { version, ...rest } = data;
        Object.assign(row, rest);
        if (version?.increment) row.version += version.increment;
        return pick(row);
      },
    },
    auditLog: { create: async ({ data }: any) => { db.audits.push(data); } },
  };
  const prisma: any = {
    $transaction: async (cb: any) => {
      const snap = JSON.stringify(db);
      try { return await cb(tx); }
      catch (e) { db = JSON.parse(snap, (k, v) => (k === 'expenseDate' || k === 'createdAt' || k === 'updatedAt' || k === 'voidedAt') && v ? new Date(v) : v); throw e; }
    },
  };
  return { service: new ExpensesService(prisma), get db() { return db; } };
}

const dto = (over: any = {}) => ({ amount: 1250.5, expenseDate: '2026-10-01', category: 'PACKAGING', method: 'CASH', description: 'Boxes', ...over });
async function rejects(p: Promise<unknown>, type: any, msg?: RegExp) {
  try { await p; } catch (e: any) {
    if (!(e instanceof type)) throw new Error(`expected ${type.name}, got ${e?.constructor?.name}: ${e?.message}`);
    if (msg && !msg.test(e.message)) throw new Error(`message ${e.message} !~ ${msg}`);
    return;
  }
  throw new Error('expected rejection');
}

describe('expenses — create', () => {
  it('records the expense with the actor and writes one audit row in the same transaction', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    expect(e).toMatchObject({ amount: 1250.5, category: 'PACKAGING', status: 'ACTIVE', version: 1, createdById: 'admin1' });
    expect(h.db.audits).toHaveLength(1);
    expect(h.db.audits[0]).toMatchObject({ action: 'expense.created', module: 'accounting', actorId: 'admin1', entityId: e.id });
  });
  it('a future date is refused; a real past/today date is fine; impossible dates are refused', () => {
    const now = new Date('2026-10-28T03:00:00Z'); // 09:00 on 28 Oct in Dhaka
    expect(() => assertExpenseDate('2026-10-28', now)).not.toThrow();
    expect(() => assertExpenseDate('2026-10-29', now)).toThrow(/future/);
    expect(() => assertExpenseDate('2026-02-30', now)).toThrow(/real date/);
    // 23:30 UTC on the 27th is already the 28th in Dhaka
    expect(() => assertExpenseDate('2026-10-28', new Date('2026-10-27T23:30:00Z'))).not.toThrow();
  });
  it('a double submit with the same key records ONE expense and returns the original', async () => {
    const h = harness();
    const a = await h.service.create(dto({ idempotencyKey: 'exp-key-001' }) as any, 'admin1');
    const b = await h.service.create(dto({ idempotencyKey: 'exp-key-001' }) as any, 'admin1');
    expect(b.id).toBe(a.id);
    expect(h.db.expenses).toHaveLength(1);
    expect(h.db.audits).toHaveLength(1);
  });
  it('the same key with different content is a conflict', async () => {
    const h = harness();
    await h.service.create(dto({ idempotencyKey: 'exp-key-002' }) as any, 'admin1');
    await rejects(h.service.create(dto({ idempotencyKey: 'exp-key-002', amount: 99 }) as any, 'admin1'), ConflictException, /different expense/);
  });
});

describe('expenses — edit policy', () => {
  it('an edit needs the current version, bumps it, and audits before/after with the reason', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    const u = await h.service.update(e.id, { expectedVersion: 1, reason: 'typo in amount', amount: 1520.5 } as any, 'admin2');
    expect(u.version).toBe(2);
    expect(Number(u.amount)).toBe(1520.5);
    const audit = h.db.audits.find((a) => a.action === 'expense.updated');
    expect(audit.before.amount).toBe(1250.5);
    expect(audit.after).toMatchObject({ amount: 1520.5, reason: 'typo in amount', version: 2 });
    expect(audit.actorId).toBe('admin2');
  });
  it('a stale version is refused (two admins editing) and nothing changes', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    await h.service.update(e.id, { expectedVersion: 1, reason: 'r', amount: 5 } as any, 'admin1');
    await rejects(h.service.update(e.id, { expectedVersion: 1, reason: 'r', amount: 7 } as any, 'admin2'), ConflictException, /changed by someone else/);
    expect(Number(h.db.expenses[0].amount)).toBe(5);
  });
  it('an edit that changes nothing is refused (no empty audit rows)', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    await rejects(h.service.update(e.id, { expectedVersion: 1, reason: 'r', amount: 1250.5 } as any, 'admin1'), BadRequestException, /Nothing was changed/);
    expect(h.db.audits).toHaveLength(1);
  });
  it('a future date on edit is refused; an unknown expense is a 404', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    await rejects(h.service.update(e.id, { expectedVersion: 1, reason: 'r', expenseDate: '2999-01-01' } as any, 'a'), BadRequestException, /future/);
    await rejects(h.service.update('missing', { expectedVersion: 1, reason: 'r', amount: 1 } as any, 'a'), NotFoundException);
  });
});

describe('expenses — void', () => {
  it('voiding keeps the row, records who/why, audits it, and makes it final', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    const v = await h.service.void(e.id, { reason: 'entered twice' } as any, 'admin3');
    expect(v).toMatchObject({ status: 'VOIDED', voidReason: 'entered twice', voidedById: 'admin3' });
    expect(h.db.expenses).toHaveLength(1); // never hard-deleted
    expect(h.db.audits.map((a) => a.action)).toEqual(['expense.created', 'expense.voided']);
    await rejects(h.service.update(e.id, { expectedVersion: 2, reason: 'r', amount: 1 } as any, 'a'), BadRequestException, /voided expense cannot be edited/);
  });
  it('repeating the void changes nothing and adds no audit row', async () => {
    const h = harness();
    const e = await h.service.create(dto() as any, 'admin1');
    await h.service.void(e.id, { reason: 'dup' } as any, 'admin3');
    await h.service.void(e.id, { reason: 'dup again' } as any, 'admin3');
    expect(h.db.audits.filter((a) => a.action === 'expense.voided')).toHaveLength(1);
    expect(h.db.expenses[0].voidReason).toBe('dup');
  });
  it('voiding an unknown expense is a 404', async () => {
    await rejects(harness().service.void('nope', { reason: 'x' } as any, 'a'), NotFoundException);
  });
});
