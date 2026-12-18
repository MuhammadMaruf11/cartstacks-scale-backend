import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ProductsBulkService } from './products-bulk.service';

type P = {
  id: string; name: string; categoryId: string | null; brandId: string | null; stores: { storeId: string }[];
  isActive: boolean; isPublished: boolean; isNew: boolean; isFeatured: boolean; isBestSelling: boolean;
};
const prod = (id: string, over: Partial<P> = {}): P => ({
  id, name: `Product ${id}`, categoryId: 'catOld', brandId: null, stores: [], isActive: true, isPublished: true,
  isNew: false, isFeatured: false, isBestSelling: false, ...over,
});

function build(products: P[], opts: { perms?: string[]; conflictFor?: string[]; deleteDuringWrite?: string[]; auditFails?: boolean } = {}) {
  const db = products.map((p) => ({ ...p }));
  const writes: any[] = [];
  const cacheDeletes: string[] = [];
  const published: string[][] = [];
  const audits: any[] = [];
  const categories: Record<string, { id: string; name: string }> = { catNew: { id: 'catNew', name: 'New Category' } };

  const prisma: any = {
    product: {
      findMany: async ({ where }: any) => db.filter((p) => where.id.in.includes(p.id)).map((p) => ({ ...p })),
      updateMany: async ({ where, data }: any) => {
        writes.push({ ids: where.id.in, data });
        // simulate rows removed concurrently between the read and the write
        for (const id of opts.deleteDuringWrite ?? []) {
          const i = db.findIndex((p) => p.id === id);
          if (i >= 0) db.splice(i, 1);
        }
        let count = 0;
        for (const p of db) if (where.id.in.includes(p.id)) { Object.assign(p, data); count++; }
        return { count };
      },
    },
    category: { findUnique: async ({ where }: any) => categories[where.id] ?? null },
  };
  const permissions: any = {
    userHasPermission: async (_a: string, perm: string) => (opts.perms ?? ['products.manage_flags', 'products.publish', 'products.manage_best_selling']).includes(perm),
  };
  const redis: any = { delByPattern: async (p: string) => { cacheDeletes.push(p); } };
  const storeRelations: any = {
    assertProductFitsStores: async (input: any) => {
      const target = db.find((p) => (opts.conflictFor ?? []).includes(p.id) && p.brandId === input.brandId);
      if (target || (opts.conflictFor ?? []).includes(input.__id)) {
        throw new ConflictException({ code: 'SHOP_RELATION_MISMATCH', message: 'Category is not available in the product’s shop', details: [] });
      }
    },
  };
  const productLive: any = { publishMany: (ids: string[]) => { published.push(ids); } };
  const auditLog: any = { record: async (e: any) => { if (opts.auditFails) throw new Error('audit down'); audits.push(e); } };
  const service = new ProductsBulkService(prisma, redis, permissions, storeRelations, productLive, auditLog);
  return { service, db, writes, cacheDeletes, published, audits, categories };
}

describe('ProductsBulkService.updateFlags', () => {
  it('mixed batch: updated / unchanged / not found are each reported; only needed rows are written', async () => {
    const h = build([prod('a', { isActive: true }), prod('b', { isActive: false }), prod('c', { isActive: true })]);
    const r = await h.service.updateFlags({ ids: ['a', 'b', 'c', 'ghost'], flags: { isActive: false } } as any, 'admin1');
    expect(r.summary).toEqual({ updated: 2, unchanged: 1, skipped: 0, failed: 1 });
    expect(r.results.find((x) => x.id === 'b')!.outcome).toBe('unchanged');
    expect(r.results.find((x) => x.id === 'ghost')!.reason).toBe('Product not found');
    expect(h.writes.length).toBe(1);
    expect(h.writes[0].ids.sort()).toEqual(['a', 'c']); // the unchanged one is NOT rewritten
    expect(h.writes[0].data).toEqual({ isActive: false }); // ONLY the requested flag
  });

  it('never writes anything but the flags that were requested (variants/prices/stock/other flags untouched)', async () => {
    const h = build([prod('a')]);
    await h.service.updateFlags({ ids: ['a'], flags: { isFeatured: true } } as any, 'admin1');
    expect(Object.keys(h.writes[0].data)).toEqual(['isFeatured']);
    expect(h.db[0].isActive).toBe(true);
    expect(h.db[0].isPublished).toBe(true);
  });

  it('duplicate ids are written once and reported', async () => {
    const h = build([prod('a')]);
    const r = await h.service.updateFlags({ ids: ['a', 'a', 'a'], flags: { isActive: false } } as any, 'admin1');
    expect(r.duplicatesIgnored).toBe(2);
    expect(h.writes[0].ids).toEqual(['a']);
  });

  it('authorization is per-field and server-side: missing permission = 403 for the WHOLE request, nothing written', async () => {
    const h = build([prod('a')], { perms: ['products.manage_flags'] }); // no products.publish
    let err: any;
    try { await h.service.updateFlags({ ids: ['a'], flags: { isPublished: false } } as any, 'admin1'); } catch (e) { err = e; }
    expect(err instanceof ForbiddenException).toBe(true);
    expect(h.writes.length).toBe(0);
    expect(h.audits.length).toBe(0);
  });

  it('a request mixing a permitted and a forbidden flag is rejected entirely (no half-applied change)', async () => {
    const h = build([prod('a')], { perms: ['products.manage_flags'] });
    let err: any;
    try { await h.service.updateFlags({ ids: ['a'], flags: { isActive: false, isBestSelling: true } } as any, 'admin1'); } catch (e) { err = e; }
    expect(err instanceof ForbiddenException).toBe(true);
    expect(h.writes.length).toBe(0);
  });

  it('empty flags object is a 400', async () => {
    const h = build([prod('a')]);
    let err: any;
    try { await h.service.updateFlags({ ids: ['a'], flags: {} } as any, 'admin1'); } catch (e) { err = e; }
    expect(err instanceof BadRequestException).toBe(true);
  });

  it('dry run: full report, zero writes, no cache invalidation, no live event, no audit', async () => {
    const h = build([prod('a'), prod('b', { isActive: false })]);
    const r = await h.service.updateFlags({ ids: ['a', 'b'], flags: { isActive: false }, dryRun: true } as any, 'admin1');
    expect(r.dryRun).toBe(true);
    expect(r.summary.updated).toBe(1);
    expect(h.writes.length).toBe(0);
    expect(h.cacheDeletes.length).toBe(0);
    expect(h.published.length).toBe(0);
    expect(h.audits.length).toBe(0);
    expect(h.db[0].isActive).toBe(true);
  });

  it('after a real write: the product cache is invalidated once and live events cover ONLY changed products', async () => {
    const h = build([prod('a'), prod('b', { isActive: false })]);
    await h.service.updateFlags({ ids: ['a', 'b'], flags: { isActive: false } } as any, 'admin1');
    expect(h.cacheDeletes).toEqual(['product:*']);
    expect(h.published).toEqual([['a']]);
  });

  it('nothing to change = no write, no cache churn, no audit noise', async () => {
    const h = build([prod('a', { isActive: false })]);
    const r = await h.service.updateFlags({ ids: ['a'], flags: { isActive: false } } as any, 'admin1');
    expect(r.summary).toEqual({ updated: 0, unchanged: 1, skipped: 0, failed: 0 });
    expect(h.writes.length).toBe(0);
    expect(h.cacheDeletes.length).toBe(0);
  });

  it('a product deleted between read and write is reported as failed, never as updated', async () => {
    const h = build([prod('a'), prod('b')], { deleteDuringWrite: ['b'] });
    const r = await h.service.updateFlags({ ids: ['a', 'b'], flags: { isActive: false } } as any, 'admin1');
    expect(r.results.find((x) => x.id === 'a')!.outcome).toBe('updated');
    expect(r.results.find((x) => x.id === 'b')!.outcome).toBe('failed');
    expect(r.results.find((x) => x.id === 'b')!.reason).toMatch(/removed during/);
    expect(r.summary.updated).toBe(1);
    expect(h.published).toEqual([['a']]);
  });

  it('audit: one summary entry with actor, flags, ids and problems; an audit failure does not break the result', async () => {
    const h = build([prod('a')]);
    await h.service.updateFlags({ ids: ['a', 'ghost'], flags: { isActive: false } } as any, 'admin7');
    expect(h.audits.length).toBe(1);
    expect(h.audits[0]).toMatchObject({ actorId: 'admin7', action: 'products.bulk_flags', module: 'products' });
    expect(h.audits[0].after.updatedIds).toEqual(['a']);
    expect(h.audits[0].after.problems[0].id).toBe('ghost');

    const h2 = build([prod('a')], { auditFails: true });
    const r = await h2.service.updateFlags({ ids: ['a'], flags: { isActive: false } } as any, 'admin7');
    expect(r.summary.updated).toBe(1);
  });
});

describe('ProductsBulkService.assignCategory', () => {
  it('unknown category is a 400 and nothing is read or written', async () => {
    const h = build([prod('a')]);
    let err: any;
    try { await h.service.assignCategory({ ids: ['a'], categoryId: 'nope' } as any, 'admin1'); } catch (e) { err = e; }
    expect(err instanceof BadRequestException).toBe(true);
    expect(h.writes.length).toBe(0);
  });

  it('assigns, skips products already there, and writes ONLY categoryId', async () => {
    const h = build([prod('a', { categoryId: 'catOld' }), prod('b', { categoryId: 'catNew' }), prod('c', { categoryId: null })]);
    const r = await h.service.assignCategory({ ids: ['a', 'b', 'c', 'ghost'], categoryId: 'catNew' } as any, 'admin1');
    expect(r.summary).toEqual({ updated: 2, unchanged: 1, skipped: 0, failed: 1 });
    expect(h.writes[0].ids.sort()).toEqual(['a', 'c']);
    expect(h.writes[0].data).toEqual({ categoryId: 'catNew' });
    expect(h.cacheDeletes).toEqual(['product:*']);
  });

  it('products whose shop/brand does not fit the category are SKIPPED with the reason, others still move', async () => {
    const h = build([prod('a', { brandId: 'brandX' }), prod('b')], { conflictFor: ['a'] });
    const r = await h.service.assignCategory({ ids: ['a', 'b'], categoryId: 'catNew' } as any, 'admin1');
    expect(r.results.find((x) => x.id === 'a')!.outcome).toBe('skipped');
    expect(r.results.find((x) => x.id === 'a')!.reason).toMatch(/not available in the product/);
    expect(r.results.find((x) => x.id === 'b')!.outcome).toBe('updated');
    expect(h.db.find((p) => p.id === 'a')!.categoryId).toBe('catOld');
  });

  it('dry run changes nothing', async () => {
    const h = build([prod('a')]);
    const r = await h.service.assignCategory({ ids: ['a'], categoryId: 'catNew', dryRun: true } as any, 'admin1');
    expect(r.summary.updated).toBe(1);
    expect(h.writes.length).toBe(0);
    expect(h.db[0].categoryId).toBe('catOld');
    expect(h.audits.length).toBe(0);
  });
});
