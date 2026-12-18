import { CustomerCouponService } from './customer-coupon.service';
import { CouponsService } from './coupons.service';

// MP15A. In-memory fake of prisma.coupon that ENFORCES the same unique constraints as the database
// (code, sourceOrderId, generatedPhoneKey) and yields between steps so concurrent calls really interleave.
// Real Jest: `npx jest customer-coupon.uniqueness`; offline: `npm run test:mp15a-coupon-uniqueness`.
function makeFake(seed: any[] = []) {
  const rows: any[] = [...seed];
  let seq = 0;
  const tick = () => new Promise((r) => setImmediate(r));
  const match = (r: any, w: any): boolean =>
    w.OR ? w.OR.some((x: any) => match(r, x)) : Object.entries(w).every(([k, v]) => r[k] === v);
  const coupon = {
    findFirst: async ({ where }: any) => { await tick(); return rows.find((r) => match(r, where)) ?? null; },
    create: async ({ data }: any) => {
      await tick();
      for (const f of ['code', 'sourceOrderId', 'generatedPhoneKey']) {
        if (data[f] != null && rows.some((r) => r[f] === data[f])) throw Object.assign(new Error('Unique'), { code: 'P2002', meta: { target: [f] } });
      }
      const row = { id: `c${++seq}`, ...data };
      rows.push(row);
      return row;
    },
  };
  return { rows, prisma: { coupon } as any, service: new CustomerCouponService({ coupon } as any) };
}
const order = (id: string, phone: string | null) => ({ id, customerPhone: phone }) as any;

describe('CustomerCouponService.generateForOrder - one coupon per phone', () => {
  it('creates a delivery coupon with the canonical phone key', async () => {
    const { rows, service } = makeFake();
    const c = await service.generateForOrder(order('o1', '01712-345678'));
    expect(c!.generatedPhoneKey).toBe('8801712345678');
    expect(c!.discountScope).toBe('DELIVERY');
    expect(rows).toHaveLength(1);
  });

  it('does not issue a second coupon for repeated orders from the same phone', async () => {
    const { rows, service } = makeFake();
    const a = await service.generateForOrder(order('o1', '01712345678'));
    const b = await service.generateForOrder(order('o2', '01712345678'));
    expect(rows).toHaveLength(1);
    expect(b!.id).toBe(a!.id);
  });

  it('treats +880, 880, 0088, +880 0 and leading-0 formats as the same phone', async () => {
    const { rows, service } = makeFake();
    const formats = ['01712345678', '+8801712345678', '8801712345678', '+880 1712-345678', '008801712345678', '+88001712345678'];
    for (let i = 0; i < formats.length; i++) await service.generateForOrder(order(`o${i}`, formats[i]));
    expect(rows).toHaveLength(1);
  });

  it('issues separate coupons to different phones', async () => {
    const { rows, service } = makeFake();
    await service.generateForOrder(order('o1', '01712345678'));
    await service.generateForOrder(order('o2', '01812345678'));
    expect(rows).toHaveLength(2);
  });

  it('is safe under concurrent processing: 8 simultaneous orders, one phone -> one coupon', async () => {
    const { rows, service } = makeFake();
    const phones = ['01712345678', '+8801712345678', '8801712345678', '01712-345678'];
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => service.generateForOrder(order(`o${i}`, phones[i % 4]))));
    expect(rows).toHaveLength(1);
    expect(new Set(res.map((r) => r!.id)).size).toBe(1);
  });

  it('a customer who already has a (back-filled) generated coupon never gets another', async () => {
    const { rows, service } = makeFake([{ id: 'old', code: 'THANKYOU-AAAA1111', sourceOrderId: 'oldOrder', phoneNumber: '+8801712345678', generatedPhoneKey: '8801712345678' }]);
    const c = await service.generateForOrder(order('new', '01712345678'));
    expect(c!.id).toBe('old');
    expect(rows).toHaveLength(1);
  });

  it('a pre-existing duplicate (generatedPhoneKey NULL) neither blocks the keyed one nor is modified', async () => {
    const dup = { id: 'dup', code: 'THANKYOU-BBBB2222', sourceOrderId: 'o9', phoneNumber: '01712345678', generatedPhoneKey: null };
    const { rows, service } = makeFake([dup]);
    await service.generateForOrder(order('o10', '01712345678'));
    expect(rows.find((r) => r.id === 'dup')).toEqual(dup);
  });

  it('manually created coupons (even with the same phone) are untouched and do not block generation', async () => {
    const manual = { id: 'm1', code: 'VIP10', phoneNumber: '01712345678', sourceOrderId: null, generatedPhoneKey: null };
    const { rows, service } = makeFake([manual]);
    const c = await service.generateForOrder(order('o1', '01712345678'));
    expect(c!.id).not.toBe('m1');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(manual);
  });

  it('generates nothing when the phone is missing or unusable', async () => {
    const { rows, service } = makeFake();
    expect(await service.generateForOrder(order('o1', null))).toBeNull();
    expect(await service.generateForOrder(order('o2', ''))).toBeNull();
    expect(await service.generateForOrder(order('o3', '12-34'))).toBeNull();
    expect(rows).toHaveLength(0);
  });

  it('retries on a random code collision but still creates exactly one coupon', async () => {
    const { rows, prisma, service } = makeFake();
    const real = prisma.coupon.create;
    let first = true;
    prisma.coupon.create = async (a: any) => {
      if (first) { first = false; throw Object.assign(new Error('Unique'), { code: 'P2002', meta: { target: ['code'] } }); }
      return real(a);
    };
    const c = await service.generateForOrder(order('o1', '01712345678'));
    expect(c).toBeTruthy();
    expect(rows).toHaveLength(1);
  });

  it('rethrows non-unique database errors (caller already treats generation as best-effort)', async () => {
    const { prisma, service } = makeFake();
    prisma.coupon.create = async () => { throw new Error('db down'); };
    await expect(service.generateForOrder(order('o1', '01712345678'))).rejects.toBeInstanceOf(Error);
  });
});

describe('CouponsService - internal phone key is never returned', () => {
  it('strips generatedPhoneKey from admin list / detail', async () => {
    const row = { id: 'c1', code: 'X', phoneNumber: '01712345678', generatedPhoneKey: '8801712345678' };
    const prisma: any = {
      coupon: { findMany: async () => [row], count: async () => 1, findUnique: async () => row, fields: { maxUses: 'maxUses' } },
    };
    const svc = new CouponsService(prisma);
    const list = await svc.findAll();
    expect('generatedPhoneKey' in list.data[0]).toBe(false);
    expect('generatedPhoneKey' in (await svc.findOne('c1'))).toBe(false);
  });
});
