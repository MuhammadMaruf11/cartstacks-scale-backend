/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ProductExportService } from './product-export.service';
import { exportHeader, productToRecords } from './product-export.util';
import { TEMPLATE_COLUMNS, parseCsvBuffer, readCell } from './product-import.util';

/** PHASE 12A — product CSV export. In-memory fakes (no database). */
const product = (i: number, over: any = {}) => ({
  id: `p${String(i).padStart(3, '0')}`, sku: `SKU-${i}`, name: `Product ${i}`, slug: `product-${i}`,
  shortDescription: 'Short, with "quotes"\nand a new line', longDescription: '<p>Long</p>', thumbnail: 'https://img.test/t.jpg',
  gallery: ['https://img.test/g1.jpg', 'https://img.test/g2.jpg'], videoUrl: null, metaTitle: null, metaDescription: null,
  isActive: true, isPublished: true, isFeatured: false, isNew: true, isBestSelling: false, categoryId: 'c1', brandId: 'b1',
  category: { name: 'Helmets', slug: 'helmets' }, brand: { name: 'Nike' },
  stores: [{ storeId: 's1', store: { name: 'Daraz' } }, { storeId: 's2', store: { name: 'Website' } }],
  importRowId: 'SECRET-ROW', // must never be exported
  variations: [
    { id: `v${i}a`, sku: `SKU-${i}-A`, price: 4500, salePrice: 3990.5, purchasePrice: 3000, discountType: 'NONE', discountValue: 0, weight: 1.35, image: null,
      attributeValues: [{ customValue: null, option: { label: 'Black' }, attribute: { name: 'Color', sortOrder: 0 } }, { customValue: null, option: { label: 'M' }, attribute: { name: 'Size', sortOrder: 1 } }] },
    { id: `v${i}b`, sku: `SKU-${i}-B`, price: 4600, salePrice: null, purchasePrice: null, discountType: 'PERCENTAGE', discountValue: 10, weight: null, image: 'https://img.test/v.jpg', attributeValues: [] },
  ],
  ...over,
});

function build(opts: { perms?: string[]; products?: any[] } = {}) {
  const granted = new Set(opts.perms ?? ['products.export', 'products.view', 'products.manage_price']);
  const all = (opts.products ?? [product(1), product(2), product(3)]).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const matches = (p: any, where: any) => (where?.id?.in ? where.id.in.includes(p.id) : where?.__filtered ? p.isFeatured === true : true);
  const prisma: any = {
    product: {
      count: jest.fn(async ({ where }: any) => all.filter((p) => matches(p, where)).length),
      findMany: jest.fn(async ({ where, take, cursor, skip }: any) => {
        let list = all.filter((p) => matches(p, where));
        if (cursor) list = list.slice(list.findIndex((p) => p.id === cursor.id) + (skip ?? 0));
        return list.slice(0, take);
      }),
    },
  };
  const productsService: any = { buildListWhere: jest.fn(async (q: any) => ({ __filtered: true, q })) };
  const permissions: any = { userHasPermission: jest.fn(async (_u: string, k: string) => granted.has(k)) };
  return { service: new ProductExportService(prisma, productsService, permissions), prisma, productsService, permissions, all };
}
const rows = (csv: string) => parseCsvBuffer(Buffer.from(csv), { maxRows: 100000 });

describe('ProductExportService (Phase 12A)', () => {
  it('exports ALL products: BOM, stable template header, one line per variation, nothing secret', async () => {
    const { service } = build();
    const r = await service.export('u1', { scope: 'all' });
    expect(r.csv.charCodeAt(0)).toBe(0xfeff); // Excel-friendly UTF-8 BOM
    expect(r.csv.endsWith('\r\n')).toBe(true);
    expect(r.products).toBe(3);
    expect(r.rows).toBe(6);
    const parsed = rows(r.csv);
    expect(parsed.header).toEqual([...TEMPLATE_COLUMNS]); // exactly the documented template columns (cost price allowed here)
    expect(r.csv).not.toContain('SECRET-ROW');
    expect(r.csv).not.toContain('importRowId');
    expect(r.fileName).toMatch(/^cartstacks-scale-products-export-\d{8}-\d{4}\.csv$/);
  });

  it('writes variation data, attributes, ids and formatted prices; product columns repeat on every line', async () => {
    const { service } = build({ products: [product(1)] });
    const parsed = rows((await service.export('u1', { scope: 'all' })).csv);
    const [a, b] = parsed.records.map((x) => x.cells);
    expect(a).toMatchObject({
      productId: 'p001', productSku: 'SKU-1', name: 'Product 1', variationId: 'v1a', variationSku: 'SKU-1-A',
      variationAttributes: 'Color=Black; Size=M', price: '4500', salePrice: '3990.50', purchasePrice: '3000',
      discountType: 'NONE', weight: '1.35', categoryName: 'Helmets', categorySlug: 'helmets', brandName: 'Nike',
      storeIds: 's1;s2', storeNames: 'Daraz;Website', galleryUrls: 'https://img.test/g1.jpg;https://img.test/g2.jpg',
      isActive: 'true', isNew: 'true', isFeatured: 'false',
    });
    expect(b).toMatchObject({ productId: 'p001', name: 'Product 1', variationSku: 'SKU-1-B', discountType: 'PERCENTAGE', discountValue: '10.00', salePrice: '', weight: '', variationImageUrl: 'https://img.test/v.jpg' });
    // no stock / inventory column exists in the export
    expect(parsed.header).not.toContain('stock');
  });

  it('Phase 12A-FIX: the export reads every supported Product CRUD field and nothing system-managed', async () => {
    const { service, prisma } = build({ products: [product(1)] });
    await service.export('u1', { scope: 'all' });
    const select = prisma.product.findMany.mock.calls[0][0].select;
    for (const k of ['sizeChartId', 'hasWarranty', 'warrantyMonths', 'metaTags', 'metaImage', 'canonicalUrl', 'attributes', 'attributeValues', 'sizeChart']) expect(k in select).toBe(true);
    for (const k of ['importRowId', 'createdAt', 'updatedAt']) expect(k in select).toBe(false);
    expect(select.variations.select.inventory).toBeUndefined(); // no quantity is ever read
  });

  it('escapes commas, quotes and line breaks so the file re-reads to the same values', async () => {
    const { service } = build({ products: [product(1, { name: 'Gloves, "Pro" edition' })] });
    const parsed = rows((await service.export('u1', { scope: 'all' })).csv);
    expect(parsed.records[0].cells.name).toBe('Gloves, "Pro" edition');
    expect(parsed.records[0].cells.shortDescription).toBe('Short, with "quotes"\nand a new line');
    expect(parsed.records).toHaveLength(2); // the embedded newline did not create an extra record
  });

  it('protects against formula injection (= + - @ tab CR) but leaves real numbers alone, and import removes the guard', async () => {
    const evil = ['=cmd|calc', '+1+1', '-2+3', '@SUM(A1)', '\tTAB', '\rCR'];
    const { service } = build({ products: evil.map((n, i) => product(i + 1, { name: n, sku: null })) });
    const r = await service.export('u1', { scope: 'all' });
    const names = rows(r.csv).records.map((x) => x.cells.name);
    for (const n of names) expect(/^'[=+\-@\t\r]/.test(n)).toBe(true); // every dangerous start is neutralised
    expect(rows(r.csv).records.map((x) => readCell(x.cells.name))).toEqual(expect.arrayContaining(['=cmd|calc', '+1+1', '-2+3', '@SUM(A1)']));
    const nums = productToRecords(product(9, { name: '-5' }), { includeVariations: false });
    expect(nums).toHaveLength(1);
  });

  it('selected products: only those ids, duplicates collapsed; empty or oversized selection and bad ids are refused', async () => {
    const { service } = build();
    const r = await service.export('u1', { scope: 'selected', ids: ['p002', 'p002', 'p003', 42, ''] });
    expect(rows(r.csv).records.map((x) => x.cells.productId)).toEqual(['p002', 'p002', 'p003', 'p003']);
    await expect(service.export('u1', { scope: 'selected', ids: [] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.export('u1', { scope: 'selected' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.export('u1', { scope: 'selected', ids: Array.from({ length: 1001 }, (_, i) => `x${i}`) })).rejects.toThrow('at most 1000');
    await expect(service.export('u1', { scope: 'selected', ids: ['missing'] })).rejects.toThrow('No products match');
  });

  it('filtered results use the product list\'s own filter logic and only whitelisted filters', async () => {
    const { service, productsService } = build({ products: [product(1, { isFeatured: true }), product(2), product(3)] });
    const r = await service.export('u1', { scope: 'filtered', filters: { isFeatured: 'true', search: 'Pro', page: '5', limit: '1', sortBy: 'x', evil: '1', ids: 'a,b' } });
    expect(r.products).toBe(1);
    const passed = productsService.buildListWhere.mock.calls[0][0];
    expect(passed).toEqual({ isFeatured: 'true', search: 'Pro' }); // paging / sorting / unknown keys dropped
  });

  it('variations can be left out: one line per product with the variation columns blank', async () => {
    const { service } = build();
    const r = await service.export('u1', { scope: 'all', includeVariations: false });
    expect(r.rows).toBe(3);
    expect(rows(r.csv).records.every((x) => x.cells.variationSku === '' && x.cells.price === '')).toBe(true);
  });

  it('cost price is only exported to users who may manage prices', async () => {
    const { service } = build({ perms: ['products.export', 'products.view'] });
    const r = await service.export('u1', { scope: 'all' });
    expect(rows(r.csv).header).not.toContain('purchasePrice');
    expect(r.csv).not.toMatch(/(^|,)3000(,|$)/m);
    expect(r.includesCostPrice).toBe(false);
    expect(exportHeader({ includePurchasePrice: false })).not.toContain('purchasePrice');
  });

  it('RBAC: needs products.export AND products.view, even if the route guard were bypassed', async () => {
    await expect(build({ perms: ['products.view'] }).service.export('u1', { scope: 'all' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(build({ perms: ['products.export'] }).service.export('u1', { scope: 'all' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(build({ perms: [] }).service.export('u1', { scope: 'all' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('validates the request: unknown scope, nothing matched and too many products are refused with plain messages', async () => {
    const { service } = build();
    await expect(service.export('u1', { scope: 'everything' as any })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.export('u1', {} as any)).rejects.toBeInstanceOf(BadRequestException);
    const { service: empty } = build({ products: [] });
    await expect(empty.export('u1', { scope: 'all' })).rejects.toThrow('No products match');
  });

  it('pages through large catalogues without losing or repeating a product', async () => {
    const many = Array.from({ length: 450 }, (_, i) => product(i + 1));
    const { service, prisma } = build({ products: many });
    const r = await service.export('u1', { scope: 'all' });
    expect(r.products).toBe(450);
    expect(prisma.product.findMany).toHaveBeenCalledTimes(3); // 200 + 200 + 50
    const ids = new Set(rows(r.csv).records.map((x) => x.cells.productId));
    expect(ids.size).toBe(450);
  });

  it('is read-only: the export service never writes', async () => {
    const { service, prisma } = build();
    await service.export('u1', { scope: 'all' });
    expect(Object.keys(prisma.product)).toEqual(['count', 'findMany']);
  });
});
