import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CouponsService, clampCouponPaging } from './coupons.service';
import { couponPhoneMatches } from './coupon-phone.util';
import { isGeneratedCoupon, maskPhone, couponStatus, toAdminCouponView } from './coupon-admin.util';

// MP15B. Real Jest: `npx jest coupon-admin`; offline: `npm run test:mp15b-coupon-admin`.
const gen = (o: any = {}) => ({
  id: 'g1', code: 'THANKYOU-AAAA1111', discountType: 'PERCENTAGE', discountValue: 100, discountScope: 'DELIVERY',
  phoneNumber: '+8801712345678', generatedPhoneKey: '8801712345678', sourceOrderId: 'o1', isActive: true, usedCount: 0, maxUses: 1,
  sourceOrder: { orderNumber: 'ORD-1', customerName: 'Rahim' }, ...o,
});
const manual = (o: any = {}) => ({ id: 'm1', code: 'SAVE10', discountType: 'PERCENTAGE', discountValue: 10, phoneNumber: null, generatedPhoneKey: null, sourceOrderId: null, isActive: true, usedCount: 0, maxUses: null, sourceOrder: null, ...o });

function make(rows: any[]) {
  const calls: any = { update: [], delete: [], findMany: [] };
  const prisma: any = {
    coupon: {
      fields: { maxUses: 'FIELD_MAXUSES' },
      findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      findFirst: async ({ where }: any) => rows.find((r) => r.code === where.code && r.id !== where.NOT.id) ?? null,
      findMany: async (a: any) => { calls.findMany.push(a); return rows; },
      count: async () => rows.length,
      create: async ({ data }: any) => ({ id: 'new', usedCount: 0, ...data }),
      update: async (a: any) => { calls.update.push(a); return { ...rows.find((r) => r.id === a.where.id), ...a.data }; },
      delete: async (a: any) => { calls.delete.push(a); return rows.find((r) => r.id === a.where.id); },
    },
  };
  return { calls, svc: new CouponsService(prisma) };
}
const has = (o: any, k: string) => JSON.stringify(o).includes(k);

describe('coupon-admin.util', () => {
  it('detects generated vs manual', () => {
    expect(isGeneratedCoupon(gen())).toBe(true);
    expect(isGeneratedCoupon(gen({ generatedPhoneKey: null, sourceOrderId: null }))).toBe(true); // legacy THANKYOU- + phone
    expect(isGeneratedCoupon(manual())).toBe(false);
    expect(isGeneratedCoupon(manual({ phoneNumber: '01712345678' }))).toBe(false);
  });
  it('masks every equivalent Bangladesh format to the SAME local number', () => {
    for (const raw of ['01712-345678', '+8801712345678', '8801712345678', '008801712345678', '+880 01712345678', '01712345678', '+880 1712 345678']) {
      expect(maskPhone(raw)).toBe('017******78');
    }
    expect(maskPhone('+8801712345678')).not.toContain('880');
  });
  it('mask fallbacks: too short -> ***, no digits / not text -> null, foreign numbers mask their own digits', () => {
    expect(maskPhone('123')).toBe('***');
    expect(maskPhone('1234567')).toBe('***');
    expect(maskPhone('')).toBeNull();
    expect(maskPhone('abc')).toBeNull();
    expect(maskPhone(null)).toBeNull();
    expect(maskPhone(undefined)).toBeNull();
    expect(maskPhone('+1 415 555 2671')).toBe('141******71');
  });
  it('status precedence', () => {
    const now = new Date('2027-01-10');
    expect(couponStatus({ isActive: true, usedCount: 1, maxUses: 1 }, now)).toBe('USED');
    expect(couponStatus({ isActive: true, usedCount: 0, expiresAt: new Date('2027-01-01') }, now)).toBe('EXPIRED');
    expect(couponStatus({ isActive: false, usedCount: 0 }, now)).toBe('INACTIVE');
    expect(couponStatus({ isActive: true, usedCount: 0, startsAt: new Date('2027-02-01') }, now)).toBe('UPCOMING');
    expect(couponStatus({ isActive: true, usedCount: 0 }, now)).toBe('ACTIVE');
  });
  it('admin view never contains the key or the raw phone', () => {
    const v: any = toAdminCouponView(gen());
    expect(has(v, 'generatedPhoneKey')).toBe(false);
    expect(has(v, '8801712345678')).toBe(false);
    expect(has(v, '+880')).toBe(false);
    expect(has(v, 'sourceOrderId')).toBe(false); // internal, not needed by the admin UI
    expect(has(v, '"o1"')).toBe(false);
    expect(v.isGenerated).toBe(true);
    expect(v.source).toBe('GENERATED');
    expect(v.ownerPhoneMasked).toBe('017******78');
    expect(v.ownerName).toBe('Rahim');
    expect(v.sourceOrderNumber).toBe('ORD-1');
    const m: any = toAdminCouponView(manual());
    expect(m.source).toBe('MANUAL');
    expect(m.ownerPhoneMasked).toBeNull();
  });
});

describe('CouponsService admin (MP15B)', () => {
  it('list/detail/update/delete responses never expose the key or raw phone', async () => {
    const { svc } = make([gen(), manual()]);
    const list = await svc.findAll();
    expect(has(list, 'generatedPhoneKey')).toBe(false);
    expect(has(list, '8801712345678')).toBe(false);
    expect(has(await svc.findOne('g1'), 'generatedPhoneKey')).toBe(false);
    expect(has(await svc.update('g1', { isActive: false } as any), 'generatedPhoneKey')).toBe(false);
    expect(has(await svc.remove('m1'), 'generatedPhoneKey')).toBe(false);
  });

  it('source filter builds generated / manual where-clauses; invalid values are rejected', async () => {
    const { svc, calls } = make([]);
    await svc.findAll({ source: 'generated' });
    expect(has(calls.findMany[0].where, 'generatedPhoneKey')).toBe(true);
    expect(has(calls.findMany[0].where, 'NOT')).toBe(false);
    await svc.findAll({ source: 'manual' });
    expect(has(calls.findMany[1].where, 'NOT')).toBe(true);
    await expect(svc.findAll({ source: 'x' })).rejects.toBeInstanceOf(Error);
    await expect(svc.findAll({ status: 'bogus' })).rejects.toBeInstanceOf(Error);
  });

  it('status filter uses the usedCount >= maxUses field reference for USED', async () => {
    const { svc, calls } = make([]);
    await svc.findAll({ status: 'used' });
    expect(has(calls.findMany[0].where, 'FIELD_MAXUSES')).toBe(true);
  });

  it('search matches code / order / name and a phone in any format through the canonical key', async () => {
    const { svc, calls } = make([]);
    await svc.findAll({ search: '+880 1712-345678' });
    const w = JSON.stringify(calls.findMany[0].where);
    expect(w).toContain('"generatedPhoneKey":"8801712345678"');
    expect(w).toContain('orderNumber');
    expect(w).toContain('customerName');
  });

  it('manual create rejects the reserved THANKYOU- prefix; a normal code works and cannot carry owner/key fields', async () => {
    const { svc } = make([]);
    await expect(svc.create({ code: 'thankyou-ABC', discountType: 'PERCENTAGE', discountValue: 5 } as any)).rejects.toBeInstanceOf(Error);
    const ok: any = await svc.create({ code: 'save5', discountType: 'PERCENTAGE', discountValue: 5 } as any);
    expect(ok.code).toBe('SAVE5');
    expect(ok.generatedPhoneKey).toBeUndefined();
  });

  it('manual coupon cannot be renamed into the reserved prefix', async () => {
    const { svc } = make([manual()]);
    await expect(svc.update('m1', { code: 'THANKYOU-X' } as any)).rejects.toBeInstanceOf(Error);
  });

  it('generated coupon: code and discount are protected, status/validity/limits can be edited', async () => {
    const { svc, calls } = make([gen()]);
    await expect(svc.update('g1', { code: 'OTHER' } as any)).rejects.toBeInstanceOf(Error);
    await expect(svc.update('g1', { discountValue: 50 } as any)).rejects.toBeInstanceOf(Error);
    await expect(svc.update('g1', { discountType: 'FLAT' } as any)).rejects.toBeInstanceOf(Error);
    expect(calls.update).toHaveLength(0);
    // the edit form re-sends unchanged protected values: allowed
    await svc.update('g1', { code: 'thankyou-aaaa1111', discountType: 'PERCENTAGE', discountValue: 100, isActive: false, maxUses: 2 } as any);
    expect(calls.update).toHaveLength(1);
    expect(has(calls.update[0].data, 'generatedPhoneKey')).toBe(false);
    expect(has(calls.update[0].data, 'phoneNumber')).toBe(false);
  });

  it('a generated coupon can NEVER be hard-deleted (the unique phone reservation would be released); the backend refuses it', async () => {
    const { svc, calls } = make([gen(), gen({ id: 'g2', generatedPhoneKey: null, sourceOrderId: null }), manual()]);
    await expect(svc.remove('g1')).rejects.toBeInstanceOf(Error);
    await expect(svc.remove('g2')).rejects.toBeInstanceOf(Error); // legacy: THANKYOU- code + phone, key/source order absent
    expect(calls.delete).toHaveLength(0);
    // Disable is the supported alternative and keeps the reservation (the key is not part of any update payload)
    await svc.update('g1', { isActive: false } as any);
    expect(calls.update).toHaveLength(1);
    expect(has(calls.update[0].data, 'generatedPhoneKey')).toBe(false);
  });

  it('a manual coupon (even one that has a phone number) is deleted exactly as before', async () => {
    const { svc, calls } = make([manual(), manual({ id: 'm2', phoneNumber: '01712345678' })]);
    await svc.remove('m1');
    await svc.remove('m2');
    expect(calls.delete).toHaveLength(2);
  });

  it('deleting an unknown coupon is a 404, not a crash', async () => {
    const { svc } = make([]);
    await expect(svc.remove('nope')).rejects.toBeInstanceOf(Error);
  });

  it('the admin controller/service contract: only one hard delete exists in the codebase and it is guarded', () => {
    const src = readFileSync(join(__dirname, 'coupons.service.ts'), 'utf8');
    const del = src.indexOf('prisma.coupon.delete(');
    expect(del).toBeGreaterThan(0);
    expect(src.slice(src.lastIndexOf('async remove', del), del)).toContain('isGeneratedCoupon(current)');
  });
});

describe('pagination clamp (MP15 final)', () => {
  it('page >= 1, 1 <= limit <= 100, default 20, junk -> defaults', () => {
    expect(clampCouponPaging()).toEqual({ page: 1, limit: 20 });
    expect(clampCouponPaging(0, 0)).toEqual({ page: 1, limit: 20 });
    expect(clampCouponPaging(-5, -1)).toEqual({ page: 1, limit: 20 });
    expect(clampCouponPaging('abc', 'xyz')).toEqual({ page: 1, limit: 20 });
    expect(clampCouponPaging('3', '50')).toEqual({ page: 3, limit: 50 });
    expect(clampCouponPaging(2.9, 10.7)).toEqual({ page: 2, limit: 10 });
    expect(clampCouponPaging(1, 100000).limit).toBe(100);
    expect(clampCouponPaging(NaN, Infinity)).toEqual({ page: 1, limit: 20 });
  });
  it('findAll applies the clamp to skip/take and reports the clamped page/limit', async () => {
    const { svc, calls } = make([]);
    const res: any = await svc.findAll({ page: -3, limit: 99999 });
    expect(calls.findMany[0].skip).toBe(0);
    expect(calls.findMany[0].take).toBe(100);
    expect(res.meta.page).toBe(1);
    expect(res.meta.limit).toBe(100);
    await svc.findAll({ page: '4', limit: '10' });
    expect(calls.findMany[1].skip).toBe(30);
    expect(calls.findMany[1].take).toBe(10);
  });
});

describe('phone matching for coupon validation AND order creation (MP15 final)', () => {
  const formats = ['01712-345678', '+8801712345678', '8801712345678', '008801712345678', '+880 01712345678', '01712345678'];
  it('every equivalent Bangladesh format is the same phone', () => {
    for (const a of formats) for (const b of formats) expect(couponPhoneMatches(a, b)).toBe(true);
  });
  it('different numbers do not match', () => {
    expect(couponPhoneMatches('01712345678', '01712345679')).toBe(false);
    expect(couponPhoneMatches('+8801712345678', '01812345678')).toBe(false);
  });
  it('legacy values that do not normalise fall back to an exact (trimmed) comparison; a usable number never matches junk', () => {
    expect(couponPhoneMatches('12345', '12345')).toBe(true);
    expect(couponPhoneMatches(' 12345 ', '12345')).toBe(true);
    expect(couponPhoneMatches('12345', '54321')).toBe(false);
    expect(couponPhoneMatches('01712345678', '12345')).toBe(false);
    expect(couponPhoneMatches('12345', '01712345678')).toBe(false);
    expect(couponPhoneMatches('', '')).toBe(false);
    expect(couponPhoneMatches(null, '01712345678')).toBe(false);
    expect(couponPhoneMatches('01712345678', undefined)).toBe(false);
  });

  const validateWith = (stored: string | null) => {
    const row = { id: 'c', code: 'THANKYOU-AAAA1111', isActive: true, usedCount: 0, maxUses: 1, minOrderValue: null, startsAt: null, expiresAt: null,
      discountScope: 'DELIVERY', discountType: 'PERCENTAGE', discountValue: 100, phoneNumber: stored };
    const prisma: any = { coupon: { findUnique: async () => row } };
    return new CouponsService(prisma);
  };
  it('validate(): a coupon issued to "+8801712345678" accepts every equivalent typed format and rejects another phone', async () => {
    const svc = validateWith('+8801712345678');
    for (const typed of formats) {
      const r: any = await svc.validate({ code: 'thankyou-aaaa1111', subtotal: 500, phone: typed } as any);
      expect(r.code).toBe('THANKYOU-AAAA1111');
    }
    await expect(svc.validate({ code: 'THANKYOU-AAAA1111', subtotal: 500, phone: '01812345678' } as any)).rejects.toBeInstanceOf(Error);
    // unknown phone = preview only (unchanged behaviour)
    const preview: any = await svc.validate({ code: 'THANKYOU-AAAA1111', subtotal: 500 } as any);
    expect(preview.discountScope).toBe('DELIVERY');
  });
  it('validate(): legacy un-normalisable stored phone still needs the identical value', async () => {
    const svc = validateWith('12345');
    await expect(svc.validate({ code: 'THANKYOU-AAAA1111', subtotal: 500, phone: '12345' } as any)).resolves.toBeDefined();
    await expect(svc.validate({ code: 'THANKYOU-AAAA1111', subtotal: 500, phone: '99999' } as any)).rejects.toBeInstanceOf(Error);
  });

  it('order creation uses the same helper (source contract: no raw !== comparison of coupon.phoneNumber remains)', () => {
    const src = readFileSync(join(__dirname, '..', 'orders', 'orders.service.ts'), 'utf8');
    expect(src).toContain("from '../coupons/coupon-phone.util'");
    expect(src).toContain('!couponPhoneMatches(coupon.phoneNumber, dto.customerPhone)');
    expect(src.includes('coupon.phoneNumber !== dto.customerPhone')).toBe(false);
    const svc = readFileSync(join(__dirname, 'coupons.service.ts'), 'utf8');
    expect(svc.includes('coupon.phoneNumber !== dto.phone')).toBe(false);
    expect(svc).toContain('!couponPhoneMatches(coupon.phoneNumber, dto.phone)');
  });
});
