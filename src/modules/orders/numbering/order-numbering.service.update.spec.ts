// SIMULATED: the SQL is answered by an in-memory fake (no PostgreSQL). It checks the LOGIC of the existing
// "save order numbering" flow (OrderNumberingService.updateShop): validation, never going backwards, skipping
// numbers already used in the new shape, the update that is written, the audit entry and the error mapping.
// It does NOT prove the row lock (FOR UPDATE) or the unique prefix index - see docs/ORDER_NUMBERING.md.
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderNumberingService } from './order-numbering.service';

type Seq = { prefix: string; separator: string; padding: number; nextValue: bigint };

function build(opts: { cur?: Seq; maxUsed?: bigint | null; updateError?: unknown; auditFails?: boolean } = {}) {
  const cur: Seq = opts.cur ?? { prefix: 'SHOP', separator: '-', padding: 6, nextValue: 10n };
  const updates: any[][] = [];
  const sql = (s: TemplateStringsArray) => s.join('?').replace(/\s+/g, ' ').trim();
  const tx: any = {
    $queryRaw: async (s: TemplateStringsArray) => {
      const q = sql(s);
      if (q.startsWith('SELECT id FROM order_number_sequences')) return [{ id: 'seq-1' }]; // ensureShopSequence: exists
      if (q.includes('FOR UPDATE')) return [cur];
      if (q.includes('SELECT MAX(substr')) return [{ m: opts.maxUsed ?? null }];
      throw new Error('unexpected query: ' + q);
    },
    $executeRaw: async (s: TemplateStringsArray, ...v: any[]) => {
      if (opts.updateError) throw opts.updateError;
      updates.push([sql(s), ...v]);
      return 1;
    },
  };
  const prisma: any = { $transaction: async (cb: any) => cb(tx) };
  const record = jest.fn(async () => {
    if (opts.auditFails) throw new Error('audit down');
  });
  const svc = new OrderNumberingService(prisma, { record } as any);
  return { svc, updates, record };
}

describe('OrderNumberingService.updateShop (save flow)', () => {
  it('saves a new prefix/padding keeping the current next number, and returns the formatted next number', async () => {
    const { svc, updates } = build();
    const out = await svc.updateShop('store-1', { prefix: 'bk', padding: 4 }, 'admin-1');
    expect(out).toMatchObject({ storeId: 'store-1', prefix: 'BK', separator: '-', padding: 4, nextValue: 10, nextNumber: 'BK-0010' });
    expect(updates).toHaveLength(1);
    expect(updates[0][0]).toContain('UPDATE order_number_sequences');
    // prefix, separator, padding, nextValue, storeId
    expect(updates[0].slice(1)).toEqual(['BK', '-', 4, 10n, 'store-1']);
  });

  it('rejects an empty update and invalid values before touching the database', async () => {
    const { svc, updates } = build();
    await expect(svc.updateShop('s', {}, null)).rejects.toThrow('Nothing to update');
    await expect(svc.updateShop('s', { prefix: '!!' }, null)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.updateShop('s', { separator: '.' }, null)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.updateShop('s', { padding: 99 }, null)).rejects.toBeInstanceOf(BadRequestException);
    expect(updates).toHaveLength(0);
  });

  it('never lets the next number go below the current one (numbers are never reused)', async () => {
    const { svc, updates } = build();
    await expect(svc.updateShop('s', { nextValue: 9 }, null)).rejects.toThrow('cannot be lower than the current one');
    expect(updates).toHaveLength(0);
  });

  it('allows raising the next number', async () => {
    const { svc } = build();
    const out = await svc.updateShop('s', { nextValue: 500 }, null);
    expect(out.nextValue).toBe(500);
    expect(out.nextNumber).toBe('SHOP-000500');
  });

  it('moves past a number that already exists in the new shape (never starts at or below the highest used)', async () => {
    const { svc, updates } = build({ maxUsed: 120n });
    const out = await svc.updateShop('s', { prefix: 'old' }, null);
    expect(out.nextValue).toBe(121);
    expect(updates[0].slice(1)).toEqual(['OLD', '-', 6, 121n, 's']);
  });

  it('writes an audit entry with before/after (numbers, not bigint) and the actor', async () => {
    const { svc, record } = build();
    await svc.updateShop('store-1', { prefix: 'BK' }, 'admin-1');
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'admin-1',
        action: 'order_numbering.update',
        entityId: 'store-1',
        before: expect.objectContaining({ prefix: 'SHOP', nextValue: 10 }),
        after: expect.objectContaining({ prefix: 'BK', nextValue: 10 }),
      }),
    );
  });

  it('a failing audit log never fails the save', async () => {
    const { svc } = build({ auditFails: true });
    await expect(svc.updateShop('s', { prefix: 'BK' }, 'a')).resolves.toMatchObject({ prefix: 'BK' });
  });

  it('a prefix already used by another shop (unique violation) becomes a 409 with a readable message', async () => {
    const err = new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2010', clientVersion: 'x' } as any);
    const { svc } = build({ updateError: err });
    await expect(svc.updateShop('s', { prefix: 'DUP' }, null)).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.updateShop('s', { prefix: 'DUP' }, null)).rejects.toThrow('already used by another shop');
  });

  it('other database errors are not disguised as conflicts', async () => {
    const { svc } = build({ updateError: new Error('connection lost') });
    await expect(svc.updateShop('s', { prefix: 'BK' }, null)).rejects.toThrow('connection lost');
  });
});
