import { BulkUploadService } from './bulk-upload.service';

/**
 * Phase 11A — existing product bulk upload, aligned with the brand/shop schema
 * and the separate parent/variation SKU rule. In-memory fakes, no database.
 */
describe('BulkUploadService (Phase 11A compatibility)', () => {
  function build(over: { brands?: any[]; stores?: any[]; dbProductSkus?: string[]; dbVariationSkus?: string[] } = {}) {
    const brands = over.brands ?? [{ id: 'b1', name: 'Nike' }];
    const stores = over.stores ?? [
      { id: 's1', name: 'Daraz' },
      { id: 's2', name: 'Website' },
    ];
    const hits = (where: any, list: string[]) =>
      list.filter((s) =>
        (where.OR as any[]).some((c) => s.toLowerCase() === String(c.sku.equals).toLowerCase()),
      );
    const prisma: any = {
      category: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', name: 'Shirts', slug: 'shirts' }]) },
      brand: { findMany: jest.fn().mockResolvedValue(brands) },
      store: { findMany: jest.fn().mockResolvedValue(stores) },
      product: {
        findUnique: jest.fn().mockResolvedValue(null), // slug lookup
        findMany: jest.fn(async ({ where }: any) =>
          hits(where, over.dbProductSkus ?? []).map((sku) => ({ id: 'x', sku, name: 'Existing' })),
        ),
      },
      productVariation: {
        findMany: jest.fn(async ({ where }: any) =>
          hits(where, over.dbVariationSkus ?? []).map((sku) => ({ id: 'xv', sku, productId: 'x' })),
        ),
      },
    };
    const productsService: any = { create: jest.fn().mockResolvedValue({ data: { id: 'new' } }) };
    const storeRelations: any = { assertProductFitsStores: jest.fn().mockResolvedValue(undefined) };
    const service = new BulkUploadService(prisma, productsService, storeRelations);
    return { service, prisma, productsService, storeRelations };
  }
  const csv = (...lines: string[]) => Buffer.from(lines.join('\n'));
  const H = 'name,price,categoryName,productSku,variationSku,stock,brandName,storeNames';

  it('maps brand + shops (by name, ";" separated) and keeps parent SKU separate from variation SKUs', async () => {
    const { service, productsService } = build();
    const out: any = await service.process(
      csv(H, 'Polo,100,Shirts,POLO,POLO-S,5,nike,Daraz;Website', 'Polo,100,,POLO,POLO-M,7,,'),
      false,
    );
    expect(out.created).toBe(1);
    const dto = productsService.create.mock.calls[0][0];
    expect(dto.sku).toBe('POLO');
    expect(dto.brandId).toBe('b1');
    expect(dto.storeIds).toEqual(['s1', 's2']);
    expect(dto.variations.map((v: any) => v.sku)).toEqual(['POLO-S', 'POLO-M']);
    // Phase 12A: a CSV never sets stock — the dto carries stock 0 (ProductsService adds a zero-quantity inventory row, no ledger) and the file's stock column is reported as ignored
    expect(dto.variations.map((v: any) => v.stock)).toEqual([0, 0]);
  });

  it('reports an unsupported column instead of silently dropping it', async () => {
    const { service } = build();
    const out: any = await service.process(
      csv(H + ',mystery', 'Polo,100,Shirts,POLO,POLO-S,5,,,x'),
      true,
    );
    expect(out.warnings[0]).toContain('mystery');
  });

  it('rejects a variation SKU equal to its own parent SKU', async () => {
    const { service, productsService } = build();
    const out: any = await service.process(csv(H, 'Polo,100,Shirts,POLO,polo,5,,'), false);
    expect(out.failed).toBe(1);
    expect(out.results[0].message).toContain('also used as a parent productSku');
    expect(productsService.create).not.toHaveBeenCalled();
  });

  it('rejects a variation SKU that is another product\'s parent SKU in the same file', async () => {
    const { service } = build();
    const out: any = await service.process(
      csv(H, 'A,1,Shirts,PA,PA-1,1,,', 'B,1,Shirts,PB,PA,1,,'),
      true,
    );
    expect(out.results[1].status).toBe('error');
  });

  it('rejects the same variation SKU on two products (case-insensitive)', async () => {
    const { service } = build();
    const out: any = await service.process(
      csv(H, 'A,1,Shirts,PA,V-1,1,,', 'B,1,Shirts,PB,v-1,1,,'),
      true,
    );
    expect(out.results[0].status).toBe('ok');
    expect(out.results[1].message).toContain('Duplicate variation SKU');
  });

  it('rejects SKUs that already exist in the database (parent or variation)', async () => {
    const a = build({ dbProductSkus: ['POLO'] });
    const outA: any = await a.service.process(csv(H, 'Polo,1,Shirts,polo,POLO-S,1,,'), false);
    expect(outA.failed).toBe(1);
    expect(a.productsService.create).not.toHaveBeenCalled();
    const b = build({ dbVariationSkus: ['POLO-S'] });
    const outB: any = await b.service.process(csv(H, 'Polo,1,Shirts,POLO,POLO-S,1,,'), false);
    expect(outB.failed).toBe(1);
  });

  it('errors on unknown brand / unknown shop instead of importing without them', async () => {
    const { service, productsService } = build();
    const out: any = await service.process(
      csv(H, 'A,1,Shirts,PA,PA-1,1,Adidas,', 'B,1,Shirts,PB,PB-1,1,,Amazon'),
      false,
    );
    expect(out.failed).toBe(2);
    expect(out.results[0].message).toContain('Brand "Adidas"');
    expect(out.results[1].message).toContain('Shop "Amazon"');
    expect(productsService.create).not.toHaveBeenCalled();
  });

  it('rejects rows of one product that contradict the first row (no silent discard)', async () => {
    const { service } = build();
    const out: any = await service.process(
      csv(H, 'Polo,1,Shirts,POLO,POLO-S,1,Nike,', 'Polo,1,Shirts,POLO,POLO-M,1,Puma,'),
      true,
    );
    expect(out.results[0].status).toBe('error');
    expect(out.results[0].message).toContain('"brandName" differs');
  });

  it('dry run validates shop<->category/brand rules and writes nothing; real run delegates to create() once', async () => {
    const dry = build();
    const d: any = await dry.service.process(csv(H, 'Polo,1,Shirts,POLO,POLO-S,1,Nike,Daraz'), true);
    expect(d.results[0].status).toBe('ok');
    expect(dry.storeRelations.assertProductFitsStores).toHaveBeenCalledTimes(1);
    expect(dry.productsService.create).not.toHaveBeenCalled();

    const real = build();
    await real.service.process(csv(H, 'Polo,1,Shirts,POLO,POLO-S,1,Nike,Daraz'), false);
    expect(real.productsService.create).toHaveBeenCalledTimes(1);
  });

  it('a shop/category rule violation in a dry run becomes a row error', async () => {
    const { service, storeRelations } = build();
    storeRelations.assertProductFitsStores.mockImplementation(async () => {
      throw new Error('Category "Shirts" is not available in shop "Daraz"');
    });
    const out: any = await service.process(csv(H, 'Polo,1,Shirts,POLO,POLO-S,1,Nike,Daraz'), true);
    expect(out.results[0].status).toBe('error');
    expect(out.results[0].message).toContain('not available in shop');
  });

  it('still rejects the removed colorName/sizeName/unitName columns with a clear row error', async () => {
    const { service } = build();
    const out: any = await service.process(
      csv(H + ',colorName', 'Polo,1,Shirts,POLO,POLO-S,1,,,Red'),
      true,
    );
    expect(out.results[0].status).toBe('error');
  });
});
