/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ProductImportService } from './product-import.service';
import { sampleCsv, templateCsv } from './product-import.util';
import { exportCsvLines } from './product-export.util';

/**
 * PHASE 11B — product CSV import. In-memory fakes (no database): the fake ProductsService mimics the two behaviours
 * the importer must respect — update() DELETES variations that are not submitted and resets a submitted variation's
 * unspecified price/sale/weight fields, and a stock change only happens when `stock` is sent.
 */
type V = {
  id: string; sku: string | null; price: number; salePrice: number | null; purchasePrice: number | null;
  discountType: string; discountValue: number; weight: number | null; image: string | null; stock: number; qty: number;
};
type P = any;
type AttributeSeed = {
  id: string;
  name: string;
  code: string;
  inputType: string;
  isActive: boolean;
  config: Record<string, unknown>;
  options: { id: string; label: string; value: string; isActive: boolean }[];
};

function build(opts: { perms?: string[]; failCreateOnce?: boolean; failCreateBeforeCommit?: boolean; products?: P[]; attributes?: AttributeSeed[]; onCreate?: () => void } = {}) {
  const granted = new Set(opts.perms ?? ['products.import', 'products.create', 'products.update', 'products.manage_flags', 'products.publish', 'products.manage_best_selling']);
  let seq = 100;
  const state: any = {
    products: opts.products ?? [],
    categories: [
      { id: 'c1', name: 'Helmets', slug: 'helmets' },
      { id: 'c2', name: 'Riding Gloves', slug: 'riding-gloves' },
    ],
    brands: [{ id: 'b1', name: 'Nike' }],
    attributes: opts.attributes ?? [],
    stores: [{ id: 's1', name: 'Daraz' }, { id: 's2', name: 'Website' }],
    sizeCharts: [{ id: 'sc1', title: 'Helmet Sizes' }, { id: 'sc2', title: 'Glove Sizes' }],
    batches: [] as any[],
    rows: [] as any[],
    failRowsRead: 0,
  };
  const hit = (list: { sku: string | null }[], where: any) =>
    list.filter((x) => (where.OR as any[]).some((c) => x.sku && x.sku.toLowerCase() === String(c.sku.equals).toLowerCase()));
  const matches = (o: any, where: any): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR') { if (!(v as any[]).some((w) => matches(o, w))) return false; continue; }
      if (v && typeof v === 'object' && 'in' in (v as any)) { if (!(v as any).in.includes(o[k])) return false; continue; }
      if (v && typeof v === 'object' && 'lt' in (v as any)) { if (!(o[k] && o[k] < (v as any).lt)) return false; continue; }
      if (o[k] !== v) return false;
    }
    return true;
  };
  const shape = (p: P) => ({
    ...p,
    stores: p.storeIds.map((storeId: string) => ({ storeId })),
    variations: p.variations.map((v: V) => ({ ...v, attributeValues: (v as any).attributeValues ?? [], inventory: { quantity: v.qty } })),
  });
  const prisma: any = {
    category: { findMany: async () => state.categories },
    brand: { findMany: async () => state.brands },
    store: { findMany: async () => state.stores },
    // Phase 12A-FIX: the importer reads VARIATION and SPECIFICATION attributes with two queries; an attribute without a usage is a variation one
    attribute: { findMany: async ({ where }: any = {}) => state.attributes.filter((a: any) => !where?.usage || (a.usage ?? 'VARIATION') === where.usage) },
    sizeChart: { findMany: async () => state.sizeCharts },
    productAttributeValue: { findMany: async ({ where }: any) => state.products.find((p: P) => p.id === where.productId)?.specValues ?? [] },
    product: {
      findMany: async ({ where }: any) => {
        if (where.sku?.startsWith) return state.products.filter((p: P) => p.sku?.toLowerCase().startsWith(where.sku.startsWith.toLowerCase())).map((p: P) => ({ sku: p.sku }));
        if (where.OR) return hit(state.products, where).map((p: P) => ({ id: p.id, sku: p.sku, name: p.name }));
        if (where.slug?.in) return state.products.filter((p: P) => where.slug.in.includes(p.slug)).map((p: P) => ({ slug: p.slug }));
        return [];
      },
      findUnique: async ({ where }: any) => {
        const p = state.products.find((x: P) => (where.id ? x.id === where.id : x.slug === where.slug));
        if (!p) return null;
        return where.select ? { importRowId: p.importRowId ?? null } : shape(p);
      },
    },
    productVariation: {
      findMany: async ({ where }: any) => {
        if (where.sku?.startsWith) return state.products.flatMap((p: P) => p.variations).filter((v: V) => v.sku?.toLowerCase().startsWith(where.sku.startsWith.toLowerCase())).map((v: V) => ({ sku: v.sku }));
        const all = state.products.flatMap((p: P) => p.variations.map((v: V) => ({ ...v, productId: p.id })));
        return hit(all, where);
      },
    },
    productAttribute: {
      count: async ({ where }: any) => state.products.find((p: P) => p.id === where.productId)?.varAttrs ?? 0,
      findMany: async ({ where }: any) => state.products.find((p: P) => p.id === where.productId)?.links ?? [],
    },
    productImportBatch: {
      create: async ({ data }: any) => {
        const b = { id: `b${++seq}`, status: 'PREVIEWED', createdAt: new Date(), lockedAt: null, ...data };
        state.batches.push(b);
        return b;
      },
      findUnique: async ({ where }: any) => state.batches.find((b: any) => b.id === where.id) ?? null,
      findFirst: async ({ where }: any) =>
        state.batches.find((b: any) => b.fileHash === where.fileHash && where.status.in.includes(b.status)) ?? null,
      findMany: async () => state.batches,
      count: async () => state.batches.length,
      updateMany: async ({ where, data }: any) => {
        const t = state.batches.filter((b: any) => matches(b, where));
        t.forEach((b: any) => Object.assign(b, data));
        return { count: t.length };
      },
      update: async ({ where, data }: any) => Object.assign(state.batches.find((b: any) => b.id === where.id), data),
    },
    productImportRow: {
      createMany: async ({ data }: any) => {
        data.forEach((d: any) => state.rows.push({ id: `r${++seq}`, attempts: 0, ...d }));
      },
      findMany: async ({ where }: any) => {
        if (state.failRowsRead > 0) { state.failRowsRead--; throw new Error('database unavailable (setup read)'); }
        return state.rows.filter((r: any) => matches(r, where));
      },
      count: async ({ where }: any) => state.rows.filter((r: any) => matches(r, where)).length,
      updateMany: async ({ where, data }: any) => {
        const t = state.rows.filter((r: any) => matches(r, where));
        t.forEach((r: any) => {
          const { attempts, ...rest } = data;
          Object.assign(r, rest);
          if (attempts?.increment) r.attempts += attempts.increment;
        });
        return { count: t.length };
      },
      update: async ({ where, data }: any) => {
        const r = state.rows.find((x: any) => x.id === where.id);
        Object.assign(r, data, data.errors && data.errors.constructor?.name === 'Object' ? {} : {});
        if (data.errors === undefined || (data.errors && !Array.isArray(data.errors))) r.errors = Array.isArray(data.errors) ? data.errors : null;
        return r;
      },
      groupBy: async ({ where }: any) => {
        const by: Record<string, number> = {};
        state.rows.filter((r: any) => matches(r, where)).forEach((r: any) => (by[r.status] = (by[r.status] ?? 0) + 1));
        return Object.entries(by).map(([status, n]) => ({ status, _count: { _all: n } }));
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };

  let failOnce = !!opts.failCreateOnce;
  let failBefore = !!opts.failCreateBeforeCommit;
  const productsService: any = {
    create: jest.fn(async (dto: any) => {
      opts.onCreate?.(); // test hook: runs while this create() is in flight
      if (failBefore) { failBefore = false; throw new Error('database unavailable'); } // nothing committed
      if (state.products.some((p: P) => p.slug === dto.slug)) throw new ConflictException('Slug already in use');
      const p: P = {
        id: `p${++seq}`, name: dto.name, slug: dto.slug, sku: dto.sku ?? null,
        shortDescription: dto.shortDescription ?? null, longDescription: dto.longDescription ?? null,
        categoryId: dto.categoryId ?? null, brandId: dto.brandId ?? null, thumbnail: dto.thumbnail ?? null,
        gallery: dto.gallery ?? [], videoUrl: dto.videoUrl ?? null, metaTitle: dto.metaTitle ?? null, metaDescription: dto.metaDescription ?? null,
        isActive: dto.isActive, isPublished: dto.isPublished, isFeatured: dto.isFeatured, isNew: dto.isNew, isBestSelling: dto.isBestSelling,
        storeIds: dto.storeIds ?? [], varAttrs: 0, importRowId: dto.importRowId ?? null,
        variations: (dto.variations ?? []).map((v: any) => ({
          id: `v${++seq}`, sku: v.sku ?? null, price: v.price, salePrice: v.salePrice ?? null, purchasePrice: v.purchasePrice ?? null,
          discountType: v.discountType ?? 'NONE', discountValue: v.discountValue ?? 0, weight: v.weight ?? null, image: v.image ?? null, stock: 0, qty: v.stock ?? 0,
        })),
      };
      state.products.push(p); // committed ...
      if (failOnce) { failOnce = false; throw new Error('connection lost after commit'); } // ... but the caller never heard
      return { data: { id: p.id } };
    }),
    update: jest.fn(async (id: string, dto: any) => {
      const p = state.products.find((x: P) => x.id === id);
      for (const k of ['name', 'slug', 'shortDescription', 'longDescription', 'metaTitle', 'metaDescription', 'isActive', 'isPublished', 'isFeatured', 'isNew', 'isBestSelling']) {
        if (dto[k] !== undefined) p[k] = dto[k];
      }
      if (dto.categoryId !== undefined) p.categoryId = dto.categoryId || null;
      if (dto.brandId !== undefined) p.brandId = dto.brandId || null;
      if (dto.thumbnail !== undefined) p.thumbnail = dto.thumbnail || null;
      if (dto.videoUrl !== undefined) p.videoUrl = dto.videoUrl || null;
      if (dto.gallery !== undefined && dto.gallery.length) p.gallery = dto.gallery;
      if (dto.storeIds !== undefined) p.storeIds = dto.storeIds;
      if (Array.isArray(dto.variations) && dto.variations.length > 0) {
        const keep: V[] = [];
        for (const v of dto.variations) {
          const cur = v.id ? p.variations.find((x: V) => x.id === v.id) : null;
          if (cur) {
            // real update(): price/purchasePrice/discount/sale/weight are ALWAYS overwritten from the payload
            cur.price = Number(v.price || 0);
            cur.salePrice = v.salePrice ? Number(v.salePrice) : null;
            cur.purchasePrice = v.purchasePrice ?? null;
            cur.discountType = v.discountType || 'NONE';
            cur.discountValue = v.discountValue ? Number(v.discountValue) : 0;
            cur.weight = v.weight ? Number(v.weight) : null;
            if (typeof v.image === 'string') cur.image = v.image;
            if (v.sku !== undefined) cur.sku = v.sku;
            if (v.stock !== undefined && v.stock !== null) cur.qty = Number(v.stock);
            keep.push(cur);
          } else {
            keep.push({ id: `v${++seq}`, sku: v.sku ?? null, price: v.price, salePrice: v.salePrice ?? null, purchasePrice: v.purchasePrice ?? null, discountType: v.discountType ?? 'NONE', discountValue: v.discountValue ?? 0, weight: v.weight ?? null, image: v.image ?? null, stock: 0, qty: v.stock ?? 0 });
          }
        }
        p.variations = keep; // real update(): variations that are not submitted are DELETED
      }
      return { data: { id } };
    }),
  };

  const permissions: any = { userHasPermission: jest.fn(async (_u: string, k: string) => granted.has(k)) };
  const storeRelations: any = { assertProductFitsStores: jest.fn().mockResolvedValue(undefined) };
  const service = new ProductImportService(prisma, productsService, storeRelations, permissions);
  return { service, state, productsService, permissions, storeRelations, granted };
}

const H = 'name,productSku,variationSku,price,salePrice,stock,weight,categoryName,brandName,storeNames,shortDescription,thumbnailUrl,isActive';
const csv = (...lines: string[]) => ({ buffer: Buffer.from(lines.join('\n')), originalname: 'p.csv' });
const existingHelmet = (over: any = {}): P => ({
  id: 'p1', name: 'Aero Helmet', slug: 'aero-helmet', sku: 'HLM-001', shortDescription: 'Old short', longDescription: 'Old long',
  categoryId: 'c1', brandId: 'b1', thumbnail: 'https://img.test/old.jpg', gallery: ['https://img.test/g1.jpg'], videoUrl: null,
  metaTitle: 'Old meta', metaDescription: null, isActive: true, isPublished: true, isFeatured: true, isNew: false, isBestSelling: false,
  storeIds: ['s1'], varAttrs: 0,
  // Phase 12A-FIX: the real Product row always carries these (schema defaults)
  sizeChartId: null, hasWarranty: false, warrantyMonths: null, metaTags: [], metaImage: null, canonicalUrl: null,
  variations: [
    { id: 'v1', sku: 'HLM-001-M', price: 4500, salePrice: 3990, purchasePrice: 3000, discountType: 'NONE', discountValue: 0, weight: 1.35, image: 'https://img.test/v1.jpg', stock: 0, qty: 25 },
    { id: 'v2', sku: 'HLM-001-L', price: 4600, salePrice: null, purchasePrice: null, discountType: 'NONE', discountValue: 0, weight: 1.4, image: null, stock: 0, qty: 7 },
  ],
  ...over,
});
const statuses = (b: any) => b.rows.map((r: any) => r.status);
const ATTRS = [
  { id: 'a1', name: 'Color', code: 'color', inputType: 'SELECT', isActive: true, config: {}, options: [
    { id: 'o1', label: 'Black', value: 'black', isActive: true }, { id: 'o2', label: 'Red', value: 'red', isActive: true } ] },
];
const attrHelmet = (): P => existingHelmet({
  varAttrs: 1,
  links: [
    { attributeId: 'a1', sortOrder: 0, attribute: { usage: 'VARIATION', name: 'Color' } },
    { attributeId: 'a2', sortOrder: 1, attribute: { usage: 'SPECIFICATION', name: 'Material' } },
  ],
  specValues: [{ attributeId: 'a2', optionId: null, value: 'Leather' }],
  variations: [
    { id: 'v1', sku: 'HLM-001-M', price: 4500, salePrice: 3990, purchasePrice: 3000, discountType: 'NONE', discountValue: 0, weight: 1.35, image: null, stock: 0, qty: 25,
      combinationKey: 'a1:o1', attributeValues: [{ attributeId: 'a1', optionId: 'o1', valueKey: 'o1', customValue: null, attribute: { inputType: 'SELECT' } }] },
  ],
});

describe('ProductImportService (Phase 11B)', () => {
  // -------------------------------------------------------------------------------------------------------------
  it('creates a NEW product for an unknown SKU (preview writes nothing, confirm creates once)', async () => {
    const { service, state, productsService } = build();
    const pv: any = await service.preview(csv(H, 'Polo,POLO-1,POLO-1-S,100,,5,,Helmets,Nike,Daraz;Website,Short,,true', 'Polo,POLO-1,POLO-1-M,100,,7,,,,,,,'), 'u1');
    expect(statuses(pv)).toEqual(['VALID']);
    expect(pv.rows[0].action).toBe('CREATE');
    expect(state.products).toHaveLength(0);
    expect(productsService.create).not.toHaveBeenCalled();

    const done: any = await service.confirm(pv.id, 'u1');
    expect(productsService.create).toHaveBeenCalledTimes(1);
    const dto = productsService.create.mock.calls[0][0];
    expect(dto.sku).toBe('POLO-1');
    expect(dto.slug).toBe('polo');
    expect(dto.brandId).toBe('b1');
    expect(dto.storeIds).toEqual(['s1', 's2']);
    expect(dto.variations.map((v: any) => v.sku)).toEqual(['POLO-1-S', 'POLO-1-M']);
    expect(done.createdRows).toBe(1);
    expect(done.status).toBe('COMPLETED');
    expect(state.products).toHaveLength(1);
  });

  it('an EXISTING parent SKU updates that product (same id, no duplicate) and keeps its relationships', async () => {
    const { service, state, productsService } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Aero Helmet Pro,HLM-001,HLM-001-M,4800'), 'u1');
    expect(pv.rows[0].action).toBe('UPDATE');
    expect(pv.rows[0].productId).toBe('p1');
    const done: any = await service.confirm(pv.id, 'u1');
    expect(productsService.create).not.toHaveBeenCalled();
    expect(productsService.update).toHaveBeenCalledTimes(1);
    expect(productsService.update.mock.calls[0][0]).toBe('p1');
    expect(state.products).toHaveLength(1);
    expect(state.products[0].id).toBe('p1');
    expect(state.products[0].name).toBe('Aero Helmet Pro');
    expect(state.products[0].sku).toBe('HLM-001'); // SKU itself is never rewritten
    expect(state.products[0].variations.find((v: V) => v.id === 'v1').price).toBe(4800);
    expect(done.updatedRows).toBe(1);
  });

  it('matches SKUs case-insensitively and ignores surrounding whitespace', async () => {
    const { service, state, productsService } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Renamed,  hlm-001  ,  hlm-001-m ,4999'), 'u1');
    expect(statuses(pv)).toEqual(['VALID']);
    await service.confirm(pv.id, 'u1');
    expect(productsService.create).not.toHaveBeenCalled();
    expect(state.products).toHaveLength(1);
    expect(state.products[0].name).toBe('Renamed');
    expect(state.products[0].variations.find((v: V) => v.id === 'v1').price).toBe(4999);
  });

  it('rows differing only by SKU case/whitespace are ONE product, not two', async () => {
    const { service } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'A,SKU-1,V-1,10', 'A, sku-1 ,V-2,10'), 'u1');
    expect(pv.totalProducts).toBe(1);
    expect(statuses(pv)).toEqual(['VALID']);
  });

  // -------------------------------------------------------------------------------------------------------------
  it('rejects a duplicate variation SKU inside the same CSV (also across products, case-insensitively)', async () => {
    const { service, productsService } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'A,PA,V-1,10', 'B,PB,v-1,10', 'C,PC,V-3,10'), 'u1');
    expect(statuses(pv)).toEqual(['VALID', 'INVALID', 'VALID']);
    expect(pv.rows[1].errors.join(' ')).toContain('also used by another product in this file');
    const done: any = await service.confirm(pv.id, 'u1');
    expect(productsService.create).toHaveBeenCalledTimes(2);
    expect(done.invalidRows).toBe(1);
    expect(done.status).toBe('COMPLETED_WITH_ERRORS');
  });

  it('rejects two lines of one product that use the same variation SKU, and contradictory product-level values', async () => {
    const { service } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price,brandName', 'A,PA,V-1,10,Nike', 'A,PA,v-1,10,', 'B,PB,V-9,10,Nike', 'B Other,PB,V-8,10,'), 'u1');
    expect(statuses(pv)).toEqual(['INVALID', 'INVALID']);
    expect(pv.rows[0].errors.join(' ')).toContain('used by more than one variation');
    expect(pv.rows[1].errors.join(' ')).toContain('conflicting values');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('rejects parent/variation SKU conflicts (in the file and against the database)', async () => {
    const { service } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(
      csv(
        'name,productSku,variationSku,price',
        'Own,PX,px,10', // variation equals its own parent
        'Other,PY,HLM-001,10', // variation equals an existing PARENT sku
        'Third,HLM-001-M,Z-1,10', // parent equals an existing VARIATION sku
        'Fourth,PW,V-1,10',
        'Fifth,PV,pw,10', // variation equals another parent in the file
      ),
      'u1',
    );
    expect(statuses(pv)).toEqual(['INVALID', 'INVALID', 'INVALID', 'VALID', 'INVALID']);
    expect(pv.rows[1].errors.join(' ')).toContain('parent SKU');
    expect(pv.rows[2].errors.join(' ')).toContain('already used as a variation SKU');
  });

  it('rejects an ambiguous legacy SKU (two products that differ only by case) instead of picking one', async () => {
    const { service, productsService } = build({
      products: [existingHelmet({ id: 'p1', sku: 'ABC', slug: 'a', variations: [] }), existingHelmet({ id: 'p2', sku: 'abc', slug: 'b', variations: [] })],
    });
    const pv: any = await service.preview(csv('name,productSku,price', 'X,Abc,10'), 'u1');
    expect(statuses(pv)).toEqual(['INVALID']);
    expect(pv.rows[0].errors.join(' ')).toContain('ambiguous');
    await service.confirm(pv.id, 'u1');
    expect(productsService.create).not.toHaveBeenCalled();
    expect(productsService.update).not.toHaveBeenCalled();
  });

  it('rejects a variation SKU that already belongs to another product', async () => {
    const { service } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'New,NEW-1,hlm-001-l,10'), 'u1');
    expect(pv.rows[0].errors.join(' ')).toContain('variation of another product');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('reports row-specific errors, never writes an invalid product, and still imports the valid ones', async () => {
    const { service, state } = build();
    const pv: any = await service.preview(
      csv(H, 'Good,G-1,G-1-A,10,,1,,,,,,,', 'Bad price,B-1,B-1-A,abc,,1,,,,,,,', 'Bad cat,C-1,C-1-A,10,,1,,Nope,,,,,', 'Bad stock,D-1,D-1-A,10,,-3,,,,,,,', ',E-1,E-1-A,10,,1,,,,,,,'),
      'u1',
    );
    // Phase 12A: "stock" is ignored (never an error), so the 'Bad stock' row is valid and the preview says it was ignored
    expect(statuses(pv)).toEqual(['VALID', 'INVALID', 'INVALID', 'VALID', 'INVALID']);
    expect(pv.warnings.join(' ')).toContain('"stock" column was ignored');
    expect(pv.rows[1].errors.join(' ')).toContain('Row 3');
    expect(pv.rows[1].errors.join(' ')).toContain('"price"');
    expect(pv.rows[2].errors.join(' ')).toContain('Category "Nope"');
    expect(pv.rows[4].errors.join(' ')).toContain('"name"');
    await service.confirm(pv.id, 'u1');
    expect(state.products).toHaveLength(2);
    const f = await service.failedCsv(pv.id);
    expect(f.count).toBe(3);
    expect(f.csv).toContain('importError');
    expect(f.csv).toContain('Bad price');
    expect(f.csv).toContain('Row 3');
    expect(f.csv).not.toContain('Good,G-1');
  });

  it('a row that fails validation never half-updates an existing product', async () => {
    const { service, state, productsService } = build({ products: [existingHelmet()] });
    const before = JSON.stringify(state.products[0]);
    const pv: any = await service.preview(csv('name,productSku,variationSku,price,brandName', 'Renamed,HLM-001,HLM-001-M,4800,Unknown Brand'), 'u1');
    expect(statuses(pv)).toEqual(['INVALID']);
    await service.confirm(pv.id, 'u1');
    expect(productsService.update).not.toHaveBeenCalled();
    expect(JSON.stringify(state.products[0])).toBe(before);
  });

  // -------------------------------------------------------------------------------------------------------------
  it('omitted columns AND blank cells preserve every existing value, and unlisted variations survive', async () => {
    const { service, state } = build({ products: [existingHelmet()] });
    // only name / sku / variation sku / price columns exist; the other variation (HLM-001-L) is not in the file
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Aero Helmet,HLM-001,HLM-001-M,4700'), 'u1');
    await service.confirm(pv.id, 'u1');
    const p = state.products[0];
    expect(p.shortDescription).toBe('Old short');
    expect(p.longDescription).toBe('Old long');
    expect(p.brandId).toBe('b1');
    expect(p.categoryId).toBe('c1');
    expect(p.storeIds).toEqual(['s1']);
    expect(p.thumbnail).toBe('https://img.test/old.jpg');
    expect(p.gallery).toEqual(['https://img.test/g1.jpg']);
    expect(p.metaTitle).toBe('Old meta');
    expect(p.isFeatured).toBe(true);
    expect(p.variations).toHaveLength(2); // the update API would have deleted HLM-001-L had it not been re-sent
    const m = p.variations.find((v: V) => v.id === 'v1');
    expect(m.price).toBe(4700);
    expect(m.salePrice).toBe(3990); // not reset
    expect(m.purchasePrice).toBe(3000);
    expect(m.weight).toBe(1.35);
    expect(m.image).toBe('https://img.test/v1.jpg');
    expect(m.qty).toBe(25); // stock column omitted => untouched
    const l = p.variations.find((v: V) => v.id === 'v2');
    expect(l.price).toBe(4600);
    expect(l.qty).toBe(7);

    // blank cells behave like omitted columns
    const pv2: any = await service.preview(csv(H, 'Aero Helmet,HLM-001,HLM-001-L,,,,,,,,,,'), 'u1');
    expect(statuses(pv2)).toEqual(['SKIPPED']);
  });

  it('Phase 12A: a stock column never changes inventory — it is ignored with a warning and no stock is sent', async () => {
    const { service, state, productsService } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price,stock', 'Aero Helmet,HLM-001,HLM-001-M,4800,40'), 'u1');
    expect(pv.warnings.join(' ')).toContain('Inventory');
    await service.confirm(pv.id, 'u1');
    const v1 = state.products[0].variations.find((v: V) => v.id === 'v1');
    expect(v1.qty).toBe(25); // untouched
    expect(v1.price).toBe(4800); // the price part of the row still applies
    for (const [, dto] of productsService.update.mock.calls) {
      for (const v of dto.variations ?? []) expect('stock' in v).toBe(false);
    }
    // a stock-only change is no change at all
    const only: any = await service.preview(csv('name,productSku,variationSku,stock', 'Aero Helmet,HLM-001,HLM-001-M,99'), 'u1');
    expect(statuses(only)).toEqual(['SKIPPED']);
  });

  it('[clear] clears only fields the update API can clear; unsupported clears are rejected', async () => {
    const { service, state } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(
      csv('name,productSku,variationSku,shortDescription,brandName,storeNames,thumbnailUrl,metaTitle,salePrice,weight', 'Aero Helmet,HLM-001,HLM-001-M,[clear],[CLEAR],[clear],[clear],[clear],[clear],[clear]'),
      'u1',
    );
    expect(statuses(pv)).toEqual(['VALID']);
    await service.confirm(pv.id, 'u1');
    const p = state.products[0];
    expect(p.shortDescription).toBe('');
    expect(p.brandId).toBeNull();
    expect(p.storeIds).toEqual([]);
    expect(p.thumbnail).toBeNull();
    expect(p.metaTitle).toBeNull();
    expect(p.longDescription).toBe('Old long'); // not mentioned
    const m = p.variations.find((v: V) => v.id === 'v1');
    expect(m.salePrice).toBeNull();
    expect(m.weight).toBeNull();
    expect(m.price).toBe(4500);

    const bad: any = await service.preview(csv('name,productSku,variationSku,galleryUrls,variationImageUrl,price', 'Aero Helmet,HLM-001,HLM-001-M,[clear],[clear],1'), 'u1');
    expect(statuses(bad)).toEqual(['INVALID']);
    const bad2: any = await service.preview(csv('name,productSku,variationSku,price', '[clear],HLM-001,HLM-001-M,[clear]'), 'u1');
    expect(bad2.rows[0].errors.join(' ')).toContain('"name" cannot be cleared');
  });

  it('never stores a blank SKU as an empty string', async () => {
    const { service, state } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'No Sku,,,10', 'Spaces,   ,   ,10'), 'u1');
    expect(statuses(pv)).toEqual(['VALID', 'VALID']);
    await service.confirm(pv.id, 'u1');
    for (const p of state.products) {
      expect(p.sku).toBeNull();
      expect(p.variations[0].sku).toBeNull();
    }
  });

  it('a product that uses variation attributes: price updates keep every attribute; attribute values cannot be changed by CSV', async () => {
    const { service, productsService } = build({ products: [attrHelmet()], attributes: ATTRS });
    const ok: any = await service.preview(csv('name,productSku,variationSku,price', 'Aero Helmet,HLM-001,HLM-001-M,4999'), 'u1');
    expect(statuses(ok)).toEqual(['VALID']);
    await service.confirm(ok.id, 'u1');
    const dto = productsService.update.mock.calls[0][1];
    // the update API replaces the attribute selection, so the importer sends back exactly what the product has
    expect(dto.attributes).toEqual([
      { attributeId: 'a1', sortOrder: 0 },
      { attributeId: 'a2', sortOrder: 1, value: 'Leather' },
    ]);
    expect(dto.variations.map((v: any) => v.attributeValues)).toEqual([[{ attributeId: 'a1', optionId: 'o1' }]]);
    const bad: any = await service.preview(csv('name,productSku,variationSku,variationAttributes', 'Aero Helmet,HLM-001,HLM-001-M,Color=Red'), 'u1');
    expect(bad.rows[0].errors.join(' ')).toContain('cannot be changed by CSV');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('retry after a commit-then-error does not create a duplicate (SKU row becomes an idempotent update)', async () => {
    const { service, state, productsService } = build({ failCreateOnce: true });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Polo,POLO-1,POLO-1-S,100'), 'u1');
    const first: any = await service.confirm(pv.id, 'u1');
    expect(first.failedRows).toBe(1);
    expect(first.status).toBe('COMPLETED_WITH_ERRORS');
    expect(state.products).toHaveLength(1); // it DID commit
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(state.products).toHaveLength(1);
    expect(productsService.create).toHaveBeenCalledTimes(1);
    expect(retried.failedRows).toBe(0);
    expect(retried.status).toBe('COMPLETED');
    expect(retried.rows[0].status).toBe('SKIPPED'); // nothing left to change
  });

  it('retry NEVER overwrites a product another admin created with the same SKU after the preview', async () => {
    const { service, state, productsService } = build({ failCreateBeforeCommit: true });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Polo,POLO-1,POLO-1-S,100'), 'u1');
    const first: any = await service.confirm(pv.id, 'u1');
    expect(first.rows[0].status).toBe('FAILED');
    expect(state.products).toHaveLength(0); // the first attempt wrote nothing
    // someone else independently creates the same SKU before the retry
    state.products.push(existingHelmet({ id: 'p9', sku: 'POLO-1', slug: 'other-polo', name: 'Independent Polo', variations: [] }));
    const before = JSON.stringify(state.products[0]);
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.rows[0].status).toBe('FAILED');
    expect(retried.rows[0].errors.join(' ')).toContain('cannot prove it created it');
    expect(retried.rows[0].errors.join(' ')).toContain('upload the file again');
    expect(productsService.update).not.toHaveBeenCalled();
    expect(productsService.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.products[0])).toBe(before);
    expect(state.products).toHaveLength(1);
  });

  it('retry refuses a product whose importRowId belongs to a different import row', async () => {
    const { service, state, productsService } = build({ failCreateBeforeCommit: true });
    const pv: any = await service.preview(csv('name,productSku,price', 'Polo,POLO-1,100'), 'u1');
    await service.confirm(pv.id, 'u1');
    state.products.push(existingHelmet({ id: 'p9', sku: 'POLO-1', slug: 'x', variations: [], importRowId: 'some-other-row' }));
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.rows[0].status).toBe('FAILED');
    expect(productsService.update).not.toHaveBeenCalled();
  });

  it('genuine retry recovery: the product this exact row created (reply lost) is recovered, not duplicated', async () => {
    const { service, state, productsService } = build({ failCreateOnce: true });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Polo,POLO-1,POLO-1-S,100'), 'u1');
    await service.confirm(pv.id, 'u1');
    expect(state.products).toHaveLength(1);
    expect(state.products[0].importRowId).toBe(pv.rows[0].id); // create() was given this row's id
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(state.products).toHaveLength(1);
    expect(productsService.create).toHaveBeenCalledTimes(1);
    expect(retried.rows[0].status).toBe('SKIPPED');
    expect(retried.status).toBe('COMPLETED');
  });

  it('rows previewed as UPDATE keep the normal existing-SKU update behaviour on retry', async () => {
    const { service, state, productsService } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Aero Helmet,HLM-001,HLM-001-M,4800'), 'u1');
    expect(pv.rows[0].action).toBe('UPDATE');
    productsService.update.mockImplementation(async () => { throw new Error('boom'); });
    const first: any = await service.confirm(pv.id, 'u1');
    expect(first.rows[0].status).toBe('FAILED');
    productsService.update.mockImplementation(async (id: string) => { state.products[0].variations[0].price = 4800; return { data: { id } }; });
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.rows[0].status).toBe('UPDATED');
    expect(state.products[0].variations[0].price).toBe(4800);
  });

  it('a retried row without any SKU is refused when its slug now exists (cannot be matched, so never duplicated)', async () => {
    const { service, state } = build({ failCreateOnce: true });
    const pv: any = await service.preview(csv('name,price', 'Mystery Item,10'), 'u1');
    await service.confirm(pv.id, 'u1');
    expect(state.products).toHaveLength(1);
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(state.products).toHaveLength(1);
    expect(retried.rows[0].status).toBe('FAILED');
    expect(retried.rows[0].errors.join(' ')).toContain('may have been created by the previous attempt');
  });

  it('confirming twice is rejected and creates nothing the second time; invalid rows are not retryable', async () => {
    const { service, productsService } = build();
    const pv: any = await service.preview(csv('name,productSku,price', 'Polo,POLO-1,100', ',BAD-1,1'), 'u1');
    await service.confirm(pv.id, 'u1');
    await expect(service.confirm(pv.id, 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(productsService.create).toHaveBeenCalledTimes(1);
    await expect(service.retryFailed(pv.id, 'u1')).rejects.toBeInstanceOf(BadRequestException);
  });

  // -------------------------------------------------------------------------------------------------------------
  it('preview and import agree row by row, and a row that changed since the preview fails instead of guessing', async () => {
    const { service, state } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(
      csv('name,productSku,variationSku,price', 'Aero Helmet,HLM-001,HLM-001-M,4500', 'Aero Helmet,HLM-001,HLM-001-L,4650', 'Brand New,NEW-1,NEW-1-A,10', 'Late,LATE-1,LATE-1-A,10'),
      'u1',
    );
    expect(pv.rows.map((r: any) => `${r.action}:${r.status}`)).toEqual(['UPDATE:VALID', 'CREATE:VALID', 'CREATE:VALID']);
    // someone creates LATE-1 between preview and confirm
    state.products.push(existingHelmet({ id: 'p9', sku: 'LATE-1', slug: 'late', variations: [] }));
    const done: any = await service.confirm(pv.id, 'u1');
    expect(done.rows.map((r: any) => r.status)).toEqual(['UPDATED', 'CREATED', 'FAILED']);
    expect(done.rows[2].errors.join(' ')).toContain('cannot prove it created it');
    expect(state.products.find((p: P) => p.id === 'p9').name).toBe('Aero Helmet'); // the independent product is untouched
    expect(done.updatedRows).toBe(1);
    expect(done.createdRows).toBe(1);
    expect(done.failedRows).toBe(1);
  });

  it('a no-change update is SKIPPED in the preview and the import, and writes nothing', async () => {
    const { service, productsService } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price,stock', 'Aero Helmet,HLM-001,HLM-001-M,4500,25'), 'u1');
    expect(statuses(pv)).toEqual(['SKIPPED']);
    const done: any = await service.confirm(pv.id, 'u1');
    expect(done.skippedRows).toBe(1);
    expect(productsService.update).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------------------------------------------
  it('requires products.import, and per-row products.create / products.update / flag permissions', async () => {
    const none = build({ perms: ['products.create'] });
    await expect(none.service.preview(csv('name,price', 'A,1'), 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(none.service.confirm('x', 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(none.service.retryFailed('x', 'u1')).rejects.toBeInstanceOf(ForbiddenException);

    const noUpdate = build({ perms: ['products.import', 'products.create'], products: [existingHelmet()] });
    const pv: any = await noUpdate.service.preview(csv('name,productSku,price,shortDescription', 'Aero,HLM-001,,x', 'New,N-1,1,'), 'u1');
    expect(statuses(pv)).toEqual(['INVALID', 'VALID']);
    expect(pv.rows[0].errors.join(' ')).toContain('products.update');

    const noFlags = build({ perms: ['products.import', 'products.create'] });
    const pf: any = await noFlags.service.preview(csv('name,productSku,price,isFeatured', 'New,N-1,1,true'), 'u1');
    expect(statuses(pf)).toEqual(['INVALID']);
    expect(pf.rows[0].errors.join(' ')).toContain('products.manage_flags');
    expect(noFlags.productsService.create).not.toHaveBeenCalled();

    // permission is re-checked when the import runs, not only at preview time
    const live = build({ products: [] });
    const p2: any = await live.service.preview(csv('name,productSku,price', 'New,N-1,1'), 'u1');
    live.granted.delete('products.create');
    const done: any = await live.service.confirm(p2.id, 'u1');
    expect(done.rows[0].status).toBe('FAILED');
    expect(live.productsService.create).not.toHaveBeenCalled();
  });

  it('keeps shop/category/brand validation: a violation becomes a row error', async () => {
    const { service, storeRelations } = build();
    storeRelations.assertProductFitsStores.mockRejectedValue(new Error('Category "Helmets" is not available in shop "Daraz"'));
    const pv: any = await service.preview(csv('name,productSku,price,categoryName,storeNames', 'A,A-1,1,Helmets,Daraz'), 'u1');
    expect(pv.rows[0].errors.join(' ')).toContain('not available in shop');
  });

  it('template has the header only; the sample is built from the real catalogue and imports cleanly', async () => {
    const { service } = build({ attributes: ATTRS });
    const t = templateCsv();
    expect(t).toContain('productId,productSku,name,variationId,variationSku');
    expect(t.trim().split('\r\n')).toHaveLength(1);
    const sample = await service.sample();
    expect(sample.charCodeAt(0)).toBe(0xfeff);
    const pv: any = await service.preview({ buffer: Buffer.from(sample.replace(/^\uFEFF/, '')), originalname: 'sample.csv' }, 'u1');
    expect(pv.invalidRows).toBe(0);
    expect(pv.validRows).toBe(2);
    expect(pv.totalProducts).toBe(2);
    expect(pv.summary).toMatchObject({ newProducts: 2, newVariations: 3, invalidProducts: 0 });
  });

  it('rejects files without the required columns, empty files and oversize row counts', async () => {
    const { service } = build();
    await expect(service.preview(csv('title,cost', 'A,1'), 'u1')).rejects.toBeInstanceOf(BadRequestException);
    // price is optional in the header (updates may omit it) but required on every row that creates a variation
    const noPrice: any = await service.preview(csv('name,productSku', 'A,A-1'), 'u1');
    expect(statuses(noPrice)).toEqual(['INVALID']);
    expect(noPrice.rows[0].errors.join(' ')).toContain('"price"');
    await expect(service.preview(csv('name,price'), 'u1')).rejects.toBeInstanceOf(BadRequestException);
    const big = ['name,productSku,price', ...Array.from({ length: 501 }, (_, i) => `P${i},S${i},1`)];
    await expect(service.preview(csv(...big), 'u1')).rejects.toBeInstanceOf(BadRequestException);
  });
  // ---------------------------------------------------------------------------------------------------------------
  // 11DM-FIX — recovery after a crash, partial progress, retry and stale lease takeover
  // ---------------------------------------------------------------------------------------------------------------
  const three = () => csv('name,productSku,price', 'Alpha,A-1,10', 'Bravo,B-1,10', 'Charlie,C-1,10');
  const STALE = () => new Date(Date.now() - 11 * 60 * 1000); // older than the 10 minute lease

  it('a failing setup read after the claim never strands the batch: it is settled COMPLETED_WITH_ERRORS, not left PROCESSING or COMPLETED', async () => {
    const { service, state } = build();
    const pv: any = await service.preview(three(), 'u1');
    state.failRowsRead = 1; // armed AFTER the preview (which also reads rows): the next read is confirm's setup read
    await expect(service.confirm(pv.id, 'u1')).rejects.toThrow('setup read');
    const b = state.batches[0];
    expect(b.status).toBe('COMPLETED_WITH_ERRORS'); // never COMPLETED while VALID rows remain
    expect(b.lockedAt).toBeNull(); // lease released
    expect(b.validRows).toBe(3);
    expect(state.products).toHaveLength(0);
    // ... and the unprocessed rows are recoverable straight away
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.status).toBe('COMPLETED');
    expect(retried.createdRows).toBe(3);
    expect(retried.validRows).toBe(0);
    expect(state.products).toHaveLength(3);
  });

  it('crash with partial progress: retry after the lease expires imports the leftover VALID rows (and the stranded PROCESSING row) exactly once', async () => {
    const { service, state, productsService } = build();
    const pv: any = await service.preview(three(), 'u1');
    // simulate: the process died while row 0 was being written (still PROCESSING), rows 1-2 were never reached
    state.batches[0].status = 'PROCESSING';
    state.batches[0].lockedAt = STALE();
    state.rows[0].status = 'PROCESSING';
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.status).toBe('COMPLETED');
    expect(retried.createdRows).toBe(3);
    expect(retried.validRows).toBe(0);
    expect(retried.failedRows).toBe(0);
    expect(state.products).toHaveLength(3);
    expect(productsService.create).toHaveBeenCalledTimes(3);
  });

  it('crash between rows (no PROCESSING row left): VALID rows are still retryable and finished rows are never repeated', async () => {
    const { service, state, productsService } = build();
    const pv: any = await service.preview(three(), 'u1');
    await service.confirm(pv.id, 'u1');
    expect(productsService.create).toHaveBeenCalledTimes(3);
    // rewind rows 1-2 as if the process had died right after row 0
    state.products.splice(1);
    state.batches[0].status = 'PROCESSING';
    state.batches[0].lockedAt = STALE();
    state.rows[1].status = 'VALID';
    state.rows[2].status = 'VALID';
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.status).toBe('COMPLETED');
    expect(retried.createdRows).toBe(3);
    expect(state.products).toHaveLength(3);
    expect(productsService.create).toHaveBeenCalledTimes(5); // row 0 (already CREATED) was not created again
  });

  it('retry keeps the row-ownership protection for rows it recovers (another admin\'s product with the same SKU is never touched)', async () => {
    const { service, state, productsService } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Alpha,A-1,A-1-S,10'), 'u1');
    state.batches[0].status = 'PROCESSING';
    state.batches[0].lockedAt = STALE();
    state.products.push(existingHelmet({ id: 'p9', sku: 'A-1', slug: 'other', name: 'Independent', variations: [] }));
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.rows[0].status).toBe('FAILED');
    expect(retried.rows[0].errors.join(' ')).toContain('cannot prove it created it');
    expect(productsService.update).not.toHaveBeenCalled();
    expect(productsService.create).not.toHaveBeenCalled();
    expect(retried.status).toBe('COMPLETED_WITH_ERRORS');
  });

  it('a retry cannot start while the lease is still fresh (the first run may be alive); nothing is processed', async () => {
    const { service, state, productsService } = build();
    const pv: any = await service.preview(three(), 'u1');
    state.batches[0].status = 'PROCESSING';
    state.batches[0].lockedAt = new Date(); // fresh heartbeat
    await expect(service.retryFailed(pv.id, 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(productsService.create).not.toHaveBeenCalled();
    expect(state.rows.every((r: any) => r.status === 'VALID')).toBe(true);
  });

  it('a PREVIEWED batch (not confirmed yet) is still not retryable: its VALID rows do not count', async () => {
    const { service, productsService } = build();
    const pv: any = await service.preview(three(), 'u1');
    await expect(service.retryFailed(pv.id, 'u1')).rejects.toBeInstanceOf(BadRequestException);
    expect(productsService.create).not.toHaveBeenCalled();
  });

  it('stale lease takeover: the run that lost its lease stops at its next row and never settles or unlocks the batch', async () => {
    const other = new Date(Date.now() + 5000); // the new owner's lease value
    let service: any; let state: any;
    let created = 0;
    ({ service, state } = build({
      onCreate: () => {
        created++;
        if (created === 1) state.batches[0].lockedAt = other; // another request took the lease over mid-run
      },
    }));
    const pv: any = await service.preview(three(), 'u1');
    await service.confirm(pv.id, 'u1');
    const b = state.batches[0];
    expect(created).toBe(1); // stopped before row 2
    expect(b.status).toBe('PROCESSING'); // not settled by the loser
    expect(b.lockedAt).toBe(other); // the new owner's lease is untouched
    expect(state.rows.map((r: any) => r.status)).toEqual(['CREATED', 'VALID', 'VALID']);
  });

  it('after a takeover the new owner finishes the remaining rows without duplicating the finished one', async () => {
    const other = new Date(Date.now() + 5000);
    let state: any; let created = 0;
    let service: any; let productsService: any;
    ({ service, state, productsService } = build({
      onCreate: () => { created++; if (created === 1) state.batches[0].lockedAt = other; },
    }));
    const pv: any = await service.preview(three(), 'u1');
    await service.confirm(pv.id, 'u1'); // loser stops after row 0
    state.batches[0].lockedAt = STALE(); // the "new owner" died too: its lease expires
    const retried: any = await service.retryFailed(pv.id, 'u1');
    expect(retried.status).toBe('COMPLETED');
    expect(retried.createdRows).toBe(3);
    expect(state.products).toHaveLength(3);
    expect(productsService.create).toHaveBeenCalledTimes(3);
  });

  it('an ordinary confirm still settles COMPLETED, releases the lease and counts every row', async () => {
    const { service, state } = build();
    const pv: any = await service.preview(three(), 'u1');
    const done: any = await service.confirm(pv.id, 'u1');
    expect(done.status).toBe('COMPLETED');
    expect(done.createdRows).toBe(3);
    expect(done.validRows).toBe(0);
    expect(state.batches[0].lockedAt).toBeNull();
  });
});

// =====================================================================================================================
// PHASE 12A — id matching, variation attributes, summary counts, error report, file validation, concurrency
// =====================================================================================================================
describe('ProductImportService (Phase 12A)', () => {
  it('productId updates exactly that product (never creates); an unknown id, an SKU mismatch or a cleared id is an error', async () => {
    const { service, state } = build({ products: [existingHelmet()] });
    const ok: any = await service.preview(csv('productId,price,variationId', 'p1,4700,v2'), 'u1');
    expect(statuses(ok)).toEqual(['VALID']);
    expect(ok.rows[0].action).toBe('UPDATE');
    await service.confirm(ok.id, 'u1');
    expect(state.products).toHaveLength(1);
    expect(state.products[0].variations.find((v: V) => v.id === 'v2').price).toBe(4700);
    expect(state.products[0].variations.find((v: V) => v.id === 'v1').price).toBe(4500); // the other variation is untouched

    const unknown: any = await service.preview(csv('productId,name,price', 'nope,Ghost,10'), 'u1');
    expect(statuses(unknown)).toEqual(['INVALID']);
    expect(unknown.rows[0].errors.join(' ')).toContain('never creates a product');
    const mismatch: any = await service.preview(csv('productId,productSku,shortDescription', 'p1,OTHER-SKU,x'), 'u1');
    expect(mismatch.rows[0].errors.join(' ')).toContain('cannot be changed by CSV');
    const cleared: any = await service.preview(csv('productId,name,price', '[clear],Ghost,10'), 'u1');
    expect(cleared.rows[0].errors.join(' ')).toContain('"productId" cannot be cleared');
    expect(state.products).toHaveLength(1);
  });

  it('variationId must belong to the product and may not be combined with a different variationSku', async () => {
    const { service } = build({ products: [existingHelmet()] });
    const foreign: any = await service.preview(csv('productId,variationId,price', 'p1,zzz,1'), 'u1');
    expect(foreign.rows[0].errors.join(' ')).toContain('does not belong to this product');
    const mism: any = await service.preview(csv('productId,variationId,variationSku,price', 'p1,v1,HLM-001-L,1'), 'u1');
    expect(mism.rows[0].errors.join(' ')).toContain('cannot be changed by CSV');
    const onNew: any = await service.preview(csv('name,productSku,variationId,price', 'New,NEW-1,v1,1'), 'u1');
    expect(onNew.rows[0].errors.join(' ')).toContain('only updates a variation of an existing product');
  });

  it('rows sharing an id or SKU (even through a chain) are one product; two groups cannot update the same product', async () => {
    const { service } = build({ products: [existingHelmet()] });
    const chained: any = await service.preview(csv('productId,productSku,variationSku,price', 'p1,HLM-001,HLM-001-M,4600', ',HLM-001,HLM-001-L,4700'), 'u1');
    expect(chained.totalProducts).toBe(1);
    expect(statuses(chained)).toEqual(['VALID']);
    // one line names the product by id only, the other by SKU only: they are two groups, and the second is refused
    const split: any = await service.preview(csv('productId,productSku,variationSku,price', 'p1,,HLM-001-M,4600', ',HLM-001,HLM-001-L,4700'), 'u1');
    expect(split.totalProducts).toBe(2);
    expect(statuses(split)).toEqual(['VALID', 'INVALID']);
    expect(split.rows[1].errors.join(' ')).toContain('already updates this same product');
  });

  it('creates a product with variation attributes and sends real option ids; unknown names/values are row errors', async () => {
    const { service, productsService } = build({ attributes: ATTRS });
    const good: any = await service.preview(
      csv('name,productSku,variationSku,variationAttributes,price', 'Glove,GLV-1,GLV-1-B,Color=Black,10', 'Glove,GLV-1,GLV-1-R,color=red,10'),
      'u1',
    );
    expect(statuses(good)).toEqual(['VALID']);
    await service.confirm(good.id, 'u1');
    const dto = productsService.create.mock.calls[0][0];
    expect(dto.attributes).toEqual([{ attributeId: 'a1', sortOrder: 0 }]);
    expect(dto.variations.map((v: any) => v.attributeValues)).toEqual([[{ attributeId: 'a1', optionId: 'o1' }], [{ attributeId: 'a1', optionId: 'o2' }]]);
    expect(dto.variations.every((v: any) => v.stock === 0)).toBe(true);

    const bad: any = await service.preview(
      csv('name,productSku,variationSku,variationAttributes,price', 'A,A-1,A-1-1,Colour=Red,10', 'B,B-1,B-1-1,Color=Purple,10', 'C,C-1,C-1-1,Color,10', 'D,D-1,D-1-1,Color=Red; Color=Black,10'),
      'u1',
    );
    expect(statuses(bad)).toEqual(['INVALID', 'INVALID', 'INVALID', 'INVALID']);
    expect(bad.rows[0].errors.join(' ')).toContain('Attribute "Colour" was not found');
    expect(bad.rows[1].errors.join(' ')).toContain('not a valid option of "Color"');
    expect(bad.rows[2].errors.join(' ')).toContain('must look like Name=Value');
    expect(bad.rows[3].errors.join(' ')).toContain('sets "Color" twice');
  });

  it('two variations with the same attribute combination, or only some rows carrying attributes, are rejected', async () => {
    const { service } = build({ attributes: ATTRS });
    const dup: any = await service.preview(csv('name,productSku,variationSku,variationAttributes,price', 'G,G-1,G-1-A,Color=Red,1', 'G,G-1,G-1-B,Color=Red,1'), 'u1');
    expect(dup.rows[0].errors.join(' ')).toContain('same variationAttributes combination');
    const partial: any = await service.preview(csv('name,productSku,variationSku,variationAttributes,price', 'G,G-1,G-1-A,Color=Red,1', 'G,G-1,G-1-B,,1'), 'u1');
    expect(partial.rows[0].errors.join(' ')).toContain('every variation of a new product must set them');
  });

  it('on a product with variation attributes a NEW variation needs attributes and may not repeat a combination', async () => {
    const { service, productsService } = build({ products: [attrHelmet()], attributes: ATTRS });
    const noAttr: any = await service.preview(csv('name,productSku,variationSku,price', 'Aero Helmet,HLM-001,HLM-001-NEW,10'), 'u1');
    expect(noAttr.rows[0].errors.join(' ')).toContain('needs "variationAttributes"');
    const clash: any = await service.preview(csv('name,productSku,variationSku,variationAttributes,price', 'Aero Helmet,HLM-001,HLM-001-NEW,Color=Black,10'), 'u1');
    expect(clash.rows[0].errors.join(' ')).toContain('already exists');
    const fresh: any = await service.preview(csv('name,productSku,variationSku,variationAttributes,price', 'Aero Helmet,HLM-001,HLM-001-RED,Color=Red,10'), 'u1');
    expect(statuses(fresh)).toEqual(['VALID']);
    expect(fresh.summary.newVariations).toBe(1);
    await service.confirm(fresh.id, 'u1');
    const dto = productsService.update.mock.calls[0][1];
    expect(dto.variations).toHaveLength(2); // the existing one is kept, the new one added
    expect(dto.variations[1].attributeValues).toEqual([{ attributeId: 'a1', optionId: 'o2' }]);
    expect(dto.variations[1].stock).toBe(0);
  });

  it('a product without variation attributes cannot gain them from a CSV', async () => {
    const { service } = build({ products: [existingHelmet()], attributes: ATTRS });
    const pv: any = await service.preview(csv('name,productSku,variationSku,variationAttributes', 'Aero Helmet,HLM-001,HLM-001-M,Color=Black'), 'u1');
    expect(pv.rows[0].errors.join(' ')).toContain('no variation attributes');
  });

  it('invalid numbers, prices, discounts and flags are exact row errors', async () => {
    const { service } = build();
    const pv: any = await service.preview(
      csv('name,productSku,variationSku,price,salePrice,discountType,discountValue,weight,isActive',
        'A,A-1,A-1-1,12abc,,,,,', 'B,B-1,B-1-1,10,0,,,,', 'C,C-1,C-1-1,10,,PERCENTAGE,150,,', 'D,D-1,D-1-1,10,,,,-2,', 'E,E-1,E-1-1,10,,,,,maybe', 'F,F-1,F-1-1,1e3,,,,,', 'G,G-1,G-1-1,10.999,,,,,'),
      'u1',
    );
    expect(statuses(pv)).toEqual(Array(7).fill('INVALID'));
    const msg = (i: number) => pv.rows[i].errors.join(' ');
    expect(msg(0)).toContain('Invalid "price"');
    expect(msg(1)).toContain('"salePrice" must be greater than 0');
    expect(msg(2)).toContain('cannot exceed 100');
    expect(msg(3)).toContain('"weight"');
    expect(msg(4)).toContain('"isActive" must be true or false');
    expect(msg(5)).toContain('Invalid "price"');
    expect(msg(6)).toContain('whole, non-negative number');
  });

  it('missing and unknown columns: needs an identifying column; unknown columns are reported, never imported; headers are case-insensitive', async () => {
    const { service } = build();
    await expect(service.preview(csv('price,weight', '1,2'), 'u1')).rejects.toBeInstanceOf(BadRequestException);
    const pv: any = await service.preview(csv('NAME, ProductSKU ,PRICE,mystery', 'A,A-1,10,zzz'), 'u1');
    expect(statuses(pv)).toEqual(['VALID']);
    expect(pv.warnings.join(' ')).toContain('mystery');
    expect(pv.warnings.join(' ')).toContain('NOT imported');
  });

  it('a blank cell keeps the value, [clear] empties it, and a blank price on an update changes nothing', async () => {
    const { service, state } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price,shortDescription,brandName', 'Aero Helmet,HLM-001,HLM-001-M,,,'), 'u1');
    expect(statuses(pv)).toEqual(['SKIPPED']);
    const clear: any = await service.preview(csv('name,productSku,shortDescription', 'Aero Helmet,HLM-001,[clear]'), 'u1');
    await service.confirm(clear.id, 'u1');
    expect(state.products[0].shortDescription).toBe('');
    expect(state.products[0].brandId).toBe('b1');
  });

  it('preview counts: new/updated/unchanged products, new/updated/unchanged variations, SKU conflicts, invalid rows', async () => {
    const { service } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(
      csv('name,productSku,variationSku,price',
        'New One,NEW-1,NEW-1-A,10', 'New One,NEW-1,NEW-1-B,10', // new product, 2 new variations
        'Aero Helmet,HLM-001,HLM-001-M,4999', // update: variation M changes
        'Aero Helmet,HLM-001,HLM-001-L,4600', // L unchanged
        'Aero Helmet,HLM-001,HLM-001-XL,5000', // new variation on the existing product
        'Clash,CLS-1,HLM-001-L,10', // variation SKU already used by another product
        'Broken,BRK-1,BRK-1-A,abc'),
      'u1',
    );
    expect(pv.totalLines).toBe(7);
    expect(pv.summary).toEqual({
      newProducts: 1, updatedProducts: 1, unchangedProducts: 0, invalidProducts: 2,
      newVariations: 3, updatedVariations: 1, unchangedVariations: 1, skuConflicts: 1,
    });
    expect(pv.validRows).toBe(2);
    expect(pv.invalidRows).toBe(2);
  });

  it('the result summary after confirm counts created/updated products and variations; nothing is claimed for failed rows', async () => {
    const { service } = build({ products: [existingHelmet()], failCreateBeforeCommit: true });
    const pv: any = await service.preview(
      csv('name,productSku,variationSku,price', 'New One,NEW-1,NEW-1-A,10', 'Aero Helmet,HLM-001,HLM-001-M,4999'),
      'u1',
    );
    const done: any = await service.confirm(pv.id, 'u1');
    expect(done.status).toBe('COMPLETED_WITH_ERRORS'); // never "completed" when a row failed
    expect(done.createdRows).toBe(0);
    expect(done.updatedRows).toBe(1);
    expect(done.failedRows).toBe(1);
    expect(done.summary).toMatchObject({ newProducts: 0, updatedProducts: 1, failedProducts: 1, updatedVariations: 1, newVariations: 0 });
  });

  it('error report: row number, identifier and the exact message; formula-looking input is neutralised', async () => {
    const { service } = build();
    const pv: any = await service.preview(
      csv('name,productSku,variationSku,price', 'Good,G-1,G-1-A,10', '=HYPERLINK("x"),B-1,B-1-A,abc'),
      'u1',
    );
    const rep = await service.errorReportCsv(pv.id);
    expect(rep.count).toBe(1);
    const lines = rep.csv.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toBe('row,identifier,productSku,variationSku,productName,stage,error');
    expect(lines[1].startsWith('3,B-1-A,B-1,B-1-A,')).toBe(true);
    expect(lines[1]).toContain("'=HYPERLINK"); // guarded with a leading apostrophe
    expect(lines[1]).toContain('Invalid ""price""');
    expect(lines[1]).toContain(',validation,');
  });

  it('upload validation: wrong extension, wrong type, binary, non-UTF-8, empty and oversized files are refused with a clear message', async () => {
    const { service } = build();
    const go = (f: any) => service.preview(f, 'u1');
    await expect(go({ buffer: Buffer.from('name\nA'), originalname: 'p.xlsx' })).rejects.toThrow('Only .csv files');
    await expect(go({ buffer: Buffer.from('name\nA'), originalname: 'p.csv', mimetype: 'image/png' })).rejects.toThrow('not a CSV');
    await expect(go({ buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]), originalname: 'p.csv' })).rejects.toThrow('binary');
    await expect(go({ buffer: Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0xc3, 0x28]), originalname: 'p.csv' })).rejects.toThrow('UTF-8');
    await expect(go({ buffer: Buffer.alloc(0), originalname: 'p.csv' })).rejects.toThrow('empty');
    await expect(go({ buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 97), originalname: 'p.csv' })).rejects.toThrow('larger than');
    await expect(go(undefined)).rejects.toThrow('No file uploaded');
    await expect(go(csv('name,price', 'A,"unclosed'))).rejects.toThrow('never closed');
    await expect(go(csv('name,price', 'A,1,2'))).rejects.toThrow('Row 2 has 3 values');
  });

  it('the uploaded file name is only a label: path parts and control characters are removed', async () => {
    const { service, state } = build();
    await service.preview({ buffer: Buffer.from('name,productSku,price\nA,A-1,1'), originalname: '../../etc/pass\u0000wd<x>.csv' }, 'u1');
    expect(state.batches[0].fileName).not.toContain('/');
    expect(state.batches[0].fileName).not.toContain('\u0000');
  });

  it('an exported formula guard is undone on import (round trip), and text is stored as text', async () => {
    const { service, productsService } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', "'=Cool Name,Q-1,Q-1-A,5"), 'u1');
    await service.confirm(pv.id, 'u1');
    expect(productsService.create.mock.calls[0][0].name).toBe('=Cool Name');
  });

  it('concurrent confirmations of one preview import it once; the same file confirmed while another copy runs is refused', async () => {
    const { service, state, productsService } = build();
    const pv: any = await service.preview(csv('name,productSku,variationSku,price', 'Polo,POLO-1,POLO-1-S,100'), 'u1');
    const [a, b] = await Promise.allSettled([service.confirm(pv.id, 'u1'), service.confirm(pv.id, 'u1')]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(state.products).toHaveLength(1);
    expect(productsService.create).toHaveBeenCalledTimes(1);

    const second: any = await service.preview(csv('name,productSku,variationSku,price', 'Shirt,SHIRT-1,SHIRT-1-S,100'), 'u1');
    const twin: any = await service.preview(csv('name,productSku,variationSku,price', 'Shirt,SHIRT-1,SHIRT-1-S,100'), 'u1');
    state.batches.find((x: any) => x.id === second.id).status = 'PROCESSING';
    await expect(service.confirm(twin.id, 'u1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('importing the same file twice never duplicates: the second run is an update / no-change', async () => {
    const { service, state } = build();
    const text = csv('name,productSku,variationSku,price', 'Polo,POLO-1,POLO-1-S,100');
    const first: any = await service.preview(text, 'u1');
    await service.confirm(first.id, 'u1');
    const again: any = await service.preview(text, 'u1');
    expect(again.warnings.join(' ')).toContain('already imported');
    expect(statuses(again)).toEqual(['SKIPPED']);
    expect(state.products).toHaveLength(1);
  });

  it('the import never touches inventory: no quantity is sent for a new or existing variation', async () => {
    const { service, productsService } = build({ products: [existingHelmet()] });
    const pv: any = await service.preview(csv('name,productSku,variationSku,price,stock', 'Aero Helmet,HLM-001,HLM-001-NEW,10,500', 'Fresh,FR-1,FR-1-A,10,500'), 'u1');
    await service.confirm(pv.id, 'u1');
    const all = [...productsService.create.mock.calls.map((c: any) => c[0]), ...productsService.update.mock.calls.map((c: any) => c[1])];
    for (const dto of all) for (const v of dto.variations ?? []) expect(v.stock === undefined || v.stock === 0).toBe(true);
  });

  it('the field guide is generated from the column registry and lists real catalogue names', async () => {
    const { service } = build({ attributes: ATTRS });
    const g: any = await service.guide();
    expect(g.columns.map((c: any) => c.name)).toContain('variationAttributes');
    expect(g.limits.maxRows).toBe(500);
    expect(g.limits.maxFileSizeLabel).toBe('5 MB');
    expect(g.reference.categories).toContain('Helmets');
    expect(g.reference.variationAttributes[0]).toMatchObject({ name: 'Color', options: ['Black', 'Red'] });
    expect(g.rules.blankCells.join(' ')).toContain('[clear]');
  });

  it('ROUND TRIP: an export fed straight back into the import changes nothing (every product is "no change")', async () => {
    const heli = attrHelmet();
    const { service } = build({ products: [heli, existingHelmet({ id: 'p2', name: 'Second', slug: 'second', sku: 'SEC-1', variations: [
      { id: 'w1', sku: 'SEC-1-A', price: 10, salePrice: null, purchasePrice: null, discountType: 'NONE', discountValue: 0, weight: null, image: null, stock: 0, qty: 3 } ] })], attributes: ATTRS });
    const asExport = (p: any) => ({
      ...p, category: { name: 'Helmets', slug: 'helmets' }, brand: { name: 'Nike' },
      stores: (p.storeIds ?? []).map((id: string) => ({ storeId: id, store: { name: id === 's1' ? 'Daraz' : 'Website' } })),
      variations: p.variations.map((v: any) => ({ ...v, attributeValues: (v.attributeValues ?? []).map((a: any) => ({ option: { label: 'Black' }, attribute: { name: 'Color', sortOrder: 0 } })) })),
    });
    const { header, lines } = exportCsvLines([heli, existingHelmet({ id: 'p2', name: 'Second', slug: 'second', sku: 'SEC-1', variations: [
      { id: 'w1', sku: 'SEC-1-A', price: 10, salePrice: null, purchasePrice: null, discountType: 'NONE', discountValue: 0, weight: null, image: null } ] })].map(asExport), { includePurchasePrice: true, includeVariations: true });
    const text = '\uFEFF' + [header.join(','), ...lines].join('\r\n') + '\r\n';
    const pv: any = await service.preview({ buffer: Buffer.from(text), originalname: 'export.csv' }, 'u1');
    expect(pv.invalidRows).toBe(0);
    expect(statuses(pv)).toEqual(['SKIPPED', 'SKIPPED']);
    expect(pv.summary).toMatchObject({ newProducts: 0, updatedProducts: 0, unchangedProducts: 2, invalidProducts: 0 });
  });
});

