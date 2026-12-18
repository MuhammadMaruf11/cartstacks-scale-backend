import { ConflictException } from '@nestjs/common';
import { ProductsService } from './products.service';

/**
 * Phase 11A — ProductsService create/update: parent vs variation SKUs, brand /
 * shop relations and stock behavior. Uses in-memory fakes (no database).
 */
describe('ProductsService — SKU rules, brand/shop relations, stock safety', () => {
  type Row = { id: string; sku: string | null; productId?: string; name?: string };

  function build(opts: { products?: Row[]; variations?: Row[] } = {}) {
    const products = opts.products ?? [];
    const variations = opts.variations ?? [];
    // existing inventory rows by variation id (every existing variation starts with 10 units, like the old double)
    const invState = new Map<string, number>(variations.map((v) => [v.id, 10]));
    const hit = (where: any, sku: string | null | undefined) =>
      !!sku &&
      (where.OR as any[]).some((c) => sku.toLowerCase() === String(c.sku.equals).toLowerCase());

    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      product: {
        create: jest.fn(async ({ data }: any) => ({ id: 'new1', ...data })),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn(async ({ where }: any) => {
          const p = products.find((x) => x.id === where.id);
          return p
            ? {
                sku: p.sku,
                variations: variations
                  .filter((v) => v.productId === p.id)
                  .map((v) => ({ id: v.id, sku: v.sku })),
              }
            : null;
        }),
        findMany: jest.fn(async ({ where }: any) => products.filter((p) => hit(where, p.sku))),
      },
      productVariation: {
        create: jest.fn(async ({ data }: any) => ({ id: `nv-${data.sku ?? 'x'}`, ...data })),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findFirst: jest.fn(async ({ where }: any) =>
          variations.find((v) => v.id === where.id && v.productId === where.productId) ?? null,
        ),
        findMany: jest.fn(async (args: any) =>
          args?.where?.OR ? variations.filter((v) => hit(args.where, v.sku)) : [],
        ),
        delete: jest.fn().mockResolvedValue({}),
      },
      // 11EC-F: the product form now goes through ensureInventoryRow + the locked adjustment helper, i.e. raw SQL
      // (INSERT ... ON CONFLICT DO NOTHING / SELECT ... FOR UPDATE) plus relative reads/writes on a stateful row.
      inventory: {
        findUnique: jest.fn(async ({ where }: any) => {
          const key = where.productVariationId ?? String(where.id).replace(/^inv-/, '');
          const q = invState.get(key);
          return q === undefined ? null : { id: `inv-${key}`, productVariationId: key, quantity: q };
        }),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn(async ({ where, data }: any) => {
          const key = String(where.id).replace(/^inv-/, '');
          if (typeof data.quantity === 'number') invState.set(key, data.quantity);
          return { id: where.id, quantity: invState.get(key) };
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
        const sql = strings.join('?');
        if (sql.includes('FOR UPDATE')) return [{ id: values[0] }];
        if (sql.includes('INSERT INTO "inventory"')) {
          const [newId, variationId, quantity] = values;
          if (invState.has(variationId)) return []; // ON CONFLICT DO NOTHING
          invState.set(variationId, quantity);
          return [{ id: newId }];
        }
        const key = String(values[0]);
        return invState.has(key) ? [{ id: `inv-${key}` }] : [];
      }),
      stockLedger: { create: jest.fn().mockResolvedValue({}) },
      productStore: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      purchaseItem: { count: jest.fn().mockResolvedValue(0) },
    };
    const prisma: any = {
      product: { findUnique: jest.fn().mockResolvedValue(null) },
      productAttribute: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const cloudinary = {
      assertValidImages: jest.fn(),
      uploadImageDetailed: jest.fn(async (f: any) => ({
        url: `https://res.cloudinary.com/x/${f.originalname}.jpg`,
        publicId: `ecommerce/products/${f.originalname}`,
      })),
      deleteUploadedImages: jest.fn().mockResolvedValue(undefined),
    };
    const redis = { del: jest.fn(), delByPattern: jest.fn() };
    const attrs = {
      plan: jest.fn().mockResolvedValue({
        engaged: false,
        variations: [],
        variationAttributeIds: [],
      }),
      applyProductLevel: jest.fn(),
      applyVariationValues: jest.fn(),
    };
    const stores = { assertProductFitsStores: jest.fn().mockResolvedValue(undefined) };
    const live = { publish: jest.fn() };
    const service = new ProductsService(
      prisma,
      redis as any,
      cloudinary as any,
      {} as any,
      attrs as any,
      stores as any,
      live as any,
    );
    const current = {
      slug: 'p-1',
      sku: 'P-1',
      categoryId: 'c1',
      brandId: 'b1',
      stores: [{ storeId: 's1' }, { storeId: 's2' }],
    };
    (service as any).findOne = jest.fn().mockResolvedValue({ data: current });
    (service as any).invalidateListCache = jest.fn();
    return { service, tx, prisma, cloudinary, stores };
  }

  const base = (extra: object = {}) => ({ name: 'P', slug: 'p-new', ...extra }) as any;

  // ------------------------------------------------------------------ create
  it('create: persists parent SKU, brand, every shop, and gives each variation its own SKU + inventory', async () => {
    const { service, tx, stores } = build();
    await service.create(
      base({
        sku: ' PARENT-9 ',
        brandId: 'b1',
        storeIds: ['s1', 's2'],
        variations: [
          { sku: 'V-S', price: 10, stock: 5 },
          { sku: 'V-M', price: 12, stock: 7 },
        ],
      }),
    );
    const data = tx.product.create.mock.calls[0][0].data;
    expect(data.sku).toBe('PARENT-9');
    expect(data.brandId).toBe('b1');
    expect(tx.productStore.createMany.mock.calls[0][0].data).toEqual([
      { productId: 'new1', storeId: 's1' },
      { productId: 'new1', storeId: 's2' },
    ]);
    expect(tx.productVariation.create.mock.calls.map((c: any) => c[0].data.sku)).toEqual([
      'V-S',
      'V-M',
    ]);
    expect(tx.inventory.create.mock.calls.map((c: any) => c[0].data.quantity)).toEqual([5, 7]);
    expect(stores.assertProductFitsStores).toHaveBeenCalled();
    // initial stock on create has never produced a ledger row — unchanged
    expect(tx.stockLedger.create).not.toHaveBeenCalled();
  });

  it('create: two variations with the same SKU are rejected before any transaction or upload', async () => {
    const { service, prisma, cloudinary } = build();
    await expect(
      service.create(
        base({ variations: [{ sku: 'DUP', price: 1, stock: 0 }, { sku: 'dup', price: 1, stock: 0 }] }),
        { thumbnail: [{ buffer: Buffer.from('t'), originalname: 't' }] },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(cloudinary.uploadImageDetailed).not.toHaveBeenCalled();
  });

  it('create: a variation SKU equal to the parent SKU is rejected', async () => {
    const { service } = build();
    await expect(
      service.create(base({ sku: 'SAME', variations: [{ sku: 'same', price: 1, stock: 0 }] })),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('create: a SKU already used in the database is rejected, nothing is written, uploads are cleaned', async () => {
    const { service, tx, cloudinary } = build({
      variations: [{ id: 'other-v', sku: 'TAKEN', productId: 'other' }],
    });
    await expect(
      service.create(base({ variations: [{ sku: 'taken', price: 1, stock: 0 }] }), {
        thumbnail: [{ buffer: Buffer.from('t'), originalname: 't' }],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.product.create).not.toHaveBeenCalled();
    expect(cloudinary.deleteUploadedImages).toHaveBeenCalledWith(['ecommerce/products/t']);
  });

  it('create: a blank parent SKU is stored as NULL, not an empty string', async () => {
    const { service, tx } = build();
    await service.create(base({ sku: '   ' }));
    expect(tx.product.create.mock.calls[0][0].data.sku).toBeNull();
  });

  // ------------------------------------------------------------------ update
  const existingRows = () => ({
    products: [{ id: 'p1', sku: 'P-1', name: 'One' }] as Row[],
    variations: [
      { id: 'v1', sku: 'V-1', productId: 'p1' },
      { id: 'v2', sku: 'V-2', productId: 'p1' },
    ] as Row[],
  });

  it('update: omitting brandId / storeIds / categoryId leaves every relationship untouched', async () => {
    const { service, tx } = build(existingRows());
    await service.update('p1', { name: 'Renamed' } as any);
    const data = tx.product.update.mock.calls[0][0].data;
    expect('brandId' in data).toBe(false);
    expect('categoryId' in data).toBe(false);
    expect(tx.productStore.deleteMany).not.toHaveBeenCalled();
    expect(tx.productStore.createMany).not.toHaveBeenCalled();
  });

  it('update: an explicit storeIds list replaces the shops; an explicit empty list clears them', async () => {
    const a = build(existingRows());
    await a.service.update('p1', { storeIds: ['s9'] } as any);
    expect(a.tx.productStore.deleteMany).toHaveBeenCalled();
    expect(a.tx.productStore.createMany.mock.calls[0][0].data).toEqual([
      { productId: 'p1', storeId: 's9' },
    ]);
    const b = build(existingRows());
    await b.service.update('p1', { storeIds: [] } as any);
    expect(b.tx.productStore.deleteMany).toHaveBeenCalled();
    expect(b.tx.productStore.createMany).not.toHaveBeenCalled();
  });

  it('update: changing brand re-validates against the product\'s current shops', async () => {
    const { service, stores } = build(existingRows());
    await service.update('p1', { brandId: 'b2' } as any);
    expect(stores.assertProductFitsStores).toHaveBeenCalledWith(
      { categoryId: 'c1', brandId: 'b2' },
      ['s1', 's2'],
    );
  });

  it('update: a variation sent without sku/stock keeps its SKU and its stock (no ledger entry, no inventory write)', async () => {
    const { service, tx } = build(existingRows());
    await service.update('p1', { variations: [{ id: 'v1', price: 20 }] } as any);
    const payload = tx.productVariation.update.mock.calls[0][0].data;
    expect('sku' in payload).toBe(false);
    expect(tx.inventory.update).not.toHaveBeenCalled();
    expect(tx.stockLedger.create).not.toHaveBeenCalled();
  });

  it('update: re-sending the same stock changes nothing; a different stock writes inventory + one ADJUSTMENT ledger row with the delta', async () => {
    const same = build(existingRows());
    await same.service.update('p1', { variations: [{ id: 'v1', sku: 'V-1', price: 1, stock: 10 }] } as any);
    expect(same.tx.inventory.update).not.toHaveBeenCalled();
    expect(same.tx.stockLedger.create).not.toHaveBeenCalled();

    const changed = build(existingRows());
    await changed.service.update('p1', { variations: [{ id: 'v1', sku: 'V-1', price: 1, stock: 4 }] } as any);
    expect(changed.tx.inventory.update.mock.calls[0][0].data).toEqual({ quantity: 4 });
    expect(changed.tx.stockLedger.create.mock.calls[0][0].data.quantity).toBe(-6);
  });

  it('update (11EC-F): stock is applied under the row lock (SELECT ... FOR UPDATE) — never a read-then-write absolute update', async () => {
    const { service, tx } = build(existingRows());
    await service.update('p1', { variations: [{ id: 'v1', sku: 'V-1', price: 1, stock: 4 }] } as any);
    const sqls = tx.$queryRaw.mock.calls.map((c: any[]) => (c[0] as TemplateStringsArray).join('?'));
    expect(sqls.some((q: string) => q.includes('FOR UPDATE'))).toBe(true);
    // the ledger delta (-6) comes from the quantity read under the lock, and the write is the helper's single update
    expect(tx.inventory.update).toHaveBeenCalledTimes(1);
    expect(tx.stockLedger.create.mock.calls[0][0].data).toMatchObject({ type: 'ADJUSTMENT', quantity: -6 });
  });

  it('update (11EC-F): a variation WITHOUT an inventory row gets one created atomically (ON CONFLICT DO NOTHING) with an opening ledger entry — never a second row', async () => {
    const rows = existingRows();
    const { service, tx } = build(rows);
    (tx.inventory.findUnique as any).mockImplementation(async () => null);
    // simulate "no row yet" for v1 by emptying the stateful double through the raw INSERT's own conflict check
    const inserted: string[] = [];
    (tx.$queryRaw as any).mockImplementation(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO "inventory"')) { inserted.push(values[1]); return [{ id: values[0] }]; }
      return [];
    });
    await service.update('p1', { variations: [{ id: 'v1', sku: 'V-1', price: 1, stock: 6 }] } as any);
    expect(inserted).toEqual(['v1']);
    expect(tx.inventory.create).not.toHaveBeenCalled(); // no second, non-atomic creation path
    expect(tx.inventory.update).not.toHaveBeenCalled();
    expect(tx.stockLedger.create.mock.calls[0][0].data).toMatchObject({ type: 'ADJUSTMENT', quantity: 6 });
  });

  it('update (11EC-F): a negative or fractional stock is rejected before any inventory write', async () => {
    for (const bad of [-1, 2.5]) {
      const { service, tx } = build(existingRows());
      await expect(service.update('p1', { variations: [{ id: 'v1', sku: 'V-1', price: 1, stock: bad }] } as any)).rejects.toThrow(/non-negative whole number/);
      expect(tx.inventory.update).not.toHaveBeenCalled();
      expect(tx.stockLedger.create).not.toHaveBeenCalled();
    }
  });

  it('update: changing a variation SKU to a free value is saved; blank clears it to NULL', async () => {
    const a = build(existingRows());
    await a.service.update('p1', { variations: [{ id: 'v1', sku: 'V-1-NEW', price: 1, stock: 10 }] } as any);
    expect(a.tx.productVariation.update.mock.calls[0][0].data.sku).toBe('V-1-NEW');
    const b = build(existingRows());
    await b.service.update('p1', { variations: [{ id: 'v1', sku: '', price: 1, stock: 10 }] } as any);
    expect(b.tx.productVariation.update.mock.calls[0][0].data.sku).toBeNull();
  });

  it('update: taking the SKU of a sibling variation is rejected and nothing is written', async () => {
    const { service, tx } = build(existingRows());
    await expect(
      service.update('p1', { variations: [{ id: 'v1', sku: 'V-2', price: 1, stock: 10 }] } as any),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.productVariation.update).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('update: a variation SKU equal to another product\'s parent SKU is rejected', async () => {
    const rows = existingRows();
    rows.products.push({ id: 'p2', sku: 'OTHER-PARENT', name: 'Two' });
    const { service } = build(rows);
    await expect(
      service.update('p1', { variations: [{ id: 'v1', sku: 'other-parent', price: 1, stock: 10 }] } as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('update: a blank parent SKU is stored as NULL; renaming it to another product\'s SKU is rejected', async () => {
    const a = build(existingRows());
    await a.service.update('p1', { sku: '' } as any);
    expect(a.tx.product.update.mock.calls[0][0].data.sku).toBeNull();

    const rows = existingRows();
    rows.products.push({ id: 'p2', sku: 'P-2', name: 'Two' });
    const b = build(rows);
    await expect(b.service.update('p1', { sku: 'p-2' } as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it('update: a variation of ANOTHER product cannot be claimed through its id', async () => {
    const rows = existingRows();
    rows.variations.push({ id: 'vX', sku: 'V-X', productId: 'p2' });
    const { service } = build(rows);
    await expect(
      service.update('p1', { variations: [{ id: 'vX', sku: 'V-X', price: 1, stock: 1 }] } as any),
    ).rejects.toThrow('does not belong to this product');
  });
});
