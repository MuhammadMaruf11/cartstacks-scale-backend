import { ConflictException } from '@nestjs/common';
import {
  SKU_CONFLICT,
  SkuDb,
  assertRequestSkusConsistent,
  assertSkusAvailable,
  mapSkuUniqueViolation,
  normalizeSku,
} from './product-sku.util';

type P = { id: string; sku: string | null; name: string };
type V = { id: string; sku: string | null; productId: string };

/** Tiny in-memory stand-in for the three Prisma calls the util makes. */
function fakeDb(products: P[], variations: V[]) {
  const locks: string[] = [];
  const matches = (where: any, sku: string | null) =>
    (where.OR as any[]).some(
      (c) => sku !== null && sku.toLowerCase() === String(c.sku.equals).toLowerCase(),
    );
  const db: SkuDb = {
    $executeRaw: async (_strings: any, ...values: any[]) => {
      locks.push(String(values[0]));
      return 0;
    },
    product: {
      findUnique: async ({ where }: any) => {
        const p = products.find((x) => x.id === where.id);
        return p
          ? {
              sku: p.sku,
              variations: variations
                .filter((v) => v.productId === p.id)
                .map((v) => ({ id: v.id, sku: v.sku })),
            }
          : null;
      },
      findMany: async ({ where }: any) => products.filter((p) => matches(where, p.sku)),
    },
    productVariation: {
      findMany: async ({ where }: any) => variations.filter((v) => matches(where, v.sku)),
    },
  };
  return { db, locks };
}

const conflictMessage = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse().code).toBe(SKU_CONFLICT);
    return String(e.getResponse().message);
  }
  throw new Error('expected a SKU conflict, none was raised');
};

describe('normalizeSku', () => {
  it('trims, and turns blank/undefined/null into null', () => {
    expect(normalizeSku('  AB-1 ')).toBe('AB-1');
    expect(normalizeSku('   ')).toBeNull();
    expect(normalizeSku('')).toBeNull();
    expect(normalizeSku(undefined)).toBeNull();
    expect(normalizeSku(null)).toBeNull();
  });
});

describe('assertRequestSkusConsistent (no database)', () => {
  it('accepts distinct parent and variation SKUs, and variations without SKUs', () => {
    expect(() =>
      assertRequestSkusConsistent('P-1', [{ sku: 'P-1-S' }, { sku: 'P-1-M' }, { sku: '' }, {}]),
    ).not.toThrow();
  });

  it('rejects two variations sharing a SKU (case-insensitive)', () => {
    expect(() => assertRequestSkusConsistent('P-1', [{ sku: 'A' }, { sku: 'a ' }])).toThrow(
      ConflictException,
    );
  });

  it('rejects a variation SKU equal to the parent SKU', () => {
    expect(() => assertRequestSkusConsistent('P-1', [{ sku: 'p-1' }])).toThrow(ConflictException);
  });
});

describe('assertSkusAvailable', () => {
  const products: P[] = [
    { id: 'p1', sku: 'PARENT-1', name: 'One' },
    { id: 'p2', sku: 'PARENT-2', name: 'Two' },
  ];
  const variations: V[] = [
    { id: 'v1', sku: 'VAR-1', productId: 'p1' },
    { id: 'v2', sku: 'VAR-2', productId: 'p1' },
    { id: 'v3', sku: 'VAR-3', productId: 'p2' },
  ];

  it('create: a brand-new parent + variation SKU passes and takes advisory locks', async () => {
    const { db, locks } = fakeDb(products, variations);
    await assertSkusAvailable(db, {
      productSku: 'NEW-P',
      variations: [{ sku: 'NEW-V1' }, { sku: 'NEW-V2' }],
    });
    expect(locks.sort()).toEqual(['sku:new-p', 'sku:new-v1', 'sku:new-v2']);
  });

  it('create: parent SKU already used by another product is rejected (case-insensitive)', async () => {
    const { db } = fakeDb(products, variations);
    const msg = await conflictMessage(
      assertSkusAvailable(db, { productSku: 'parent-2', variations: [] }),
    );
    expect(msg).toContain('already used by product "Two"');
  });

  it('create: variation SKU used by a variation of another product is rejected', async () => {
    const { db } = fakeDb(products, variations);
    const msg = await conflictMessage(
      assertSkusAvailable(db, { productSku: 'X', variations: [{ sku: 'VAR-3' }] }),
    );
    expect(msg).toContain('another product');
  });

  it('cross-table: a variation SKU equal to an existing PARENT SKU is rejected', async () => {
    const { db } = fakeDb(products, variations);
    const msg = await conflictMessage(
      assertSkusAvailable(db, { productSku: 'X', variations: [{ sku: 'PARENT-1' }] }),
    );
    expect(msg).toContain('parent product SKU');
  });

  it('cross-table: a parent SKU equal to an existing VARIATION SKU is rejected', async () => {
    const { db } = fakeDb(products, variations);
    const msg = await conflictMessage(
      assertSkusAvailable(db, { productSku: 'var-3', variations: [] }),
    );
    expect(msg).toContain('variation SKU');
  });

  it('update: re-sending the unchanged SKUs is not checked (legacy data never blocks an unrelated edit)', async () => {
    const legacy: P[] = [{ id: 'p1', sku: 'SAME', name: 'Legacy' }];
    const legacyVars: V[] = [{ id: 'v1', sku: 'SAME', productId: 'p1' }]; // pre-existing clash
    const { db, locks } = fakeDb(legacy, legacyVars);
    await assertSkusAvailable(db, {
      productId: 'p1',
      productSku: 'same',
      variations: [{ id: 'v1', sku: 'SAME' }],
    });
    expect(locks).toEqual([]);
  });

  it('update: a variation sent WITHOUT a sku key is never checked or reassigned', async () => {
    const { db, locks } = fakeDb(products, variations);
    await assertSkusAvailable(db, { productId: 'p1', variations: [{ id: 'v1' }, { id: 'v2' }] });
    expect(locks).toEqual([]);
  });

  it('update: changing a variation SKU to a free value passes', async () => {
    const { db } = fakeDb(products, variations);
    await assertSkusAvailable(db, { productId: 'p1', variations: [{ id: 'v1', sku: 'VAR-1-NEW' }] });
  });

  it('update: taking a SKU that belongs to a sibling variation is rejected (no silent reassignment / swap)', async () => {
    const { db } = fakeDb(products, variations);
    const msg = await conflictMessage(
      assertSkusAvailable(db, {
        productId: 'p1',
        variations: [
          { id: 'v1', sku: 'VAR-2' },
          { id: 'v2', sku: 'VAR-1' },
        ],
      }),
    );
    expect(msg).toContain('another variation of this product');
  });

  it('update: a new variation cannot reuse a SKU held by a variation of another product', async () => {
    const { db } = fakeDb(products, variations);
    await conflictMessage(
      assertSkusAvailable(db, { productId: 'p1', variations: [{ sku: 'VAR-3' }] }),
    );
  });

  it('update: a parent SKU that moves away frees its old value for a variation of the same product', async () => {
    const { db } = fakeDb(products, variations);
    await assertSkusAvailable(db, {
      productId: 'p1',
      productSku: 'PARENT-1-RENAMED',
      variations: [{ id: 'v1', sku: 'PARENT-1' }],
    });
  });

  it('update: renaming the parent SKU to another product\'s SKU is rejected', async () => {
    const { db } = fakeDb(products, variations);
    await conflictMessage(
      assertSkusAvailable(db, { productId: 'p1', productSku: 'PARENT-2', variations: [] }),
    );
  });

  it('dry run: lock:false takes no advisory locks but still validates', async () => {
    const { db, locks } = fakeDb(products, variations);
    await conflictMessage(
      assertSkusAvailable(db, { variations: [{ sku: 'VAR-1' }] }, { lock: false }),
    );
    expect(locks).toEqual([]);
  });
});

describe('mapSkuUniqueViolation', () => {
  it('maps a raw P2002 on a sku column to a SKU_CONFLICT 409', () => {
    const out = mapSkuUniqueViolation({ code: 'P2002', meta: { target: ['sku'] } });
    expect(out).toBeInstanceOf(ConflictException);
  });
  it('leaves every other error untouched', () => {
    const slug = { code: 'P2002', meta: { target: ['slug'] } };
    expect(mapSkuUniqueViolation(slug)).toBe(slug);
    const other = new Error('boom');
    expect(mapSkuUniqueViolation(other)).toBe(other);
  });
});
