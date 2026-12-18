/* eslint-disable @typescript-eslint/no-explicit-any */
import { ProductImportService } from './product-import.service';
import { exportCsvLines } from './product-export.util';
import { parseCsvBuffer } from './product-import.util';
import { normalizeSpecScalarValue, isOptionType } from '../../attributes/attribute-engine.util';

/**
 * PHASE 12A-FIX — product CSV round trip: export -> import must preserve EVERY supported product field without an
 * unintended change. In-memory fakes (no database). The fake "write" side mirrors what the real
 * ProductsService.create()/update() do for the fields under test (sizeChartId, warranty, SEO fields, specification
 * attributes via ProductAttributesService, and the zero-quantity inventory row of a new variation), including the
 * jsonb quirk that object keys come back sorted.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Catalogue fixtures
// ---------------------------------------------------------------------------------------------------------------------
const opt = (id: string, label: string, value = label.toLowerCase()) => ({ id, label, value, isActive: true });
const DEFS: any[] = [
  { id: 'va1', name: 'Color', code: 'color', inputType: 'SELECT', usage: 'VARIATION', isActive: true, config: {}, options: [opt('vo1', 'Black'), opt('vo2', 'Red')] },
  { id: 'sa1', name: 'Material', code: 'material', inputType: 'SELECT', usage: 'SPECIFICATION', isActive: true, config: {}, options: [opt('so1', 'Leather'), opt('so2', 'Mesh')] },
  { id: 'sa2', name: 'Certifications', code: 'certs', inputType: 'MULTI_SELECT', usage: 'SPECIFICATION', isActive: true, config: {}, options: [opt('so3', 'DOT'), opt('so4', 'ECE'), opt('so5', 'ISO;9001', 'iso-9001')] },
  { id: 'sa3', name: 'Shell weight', code: 'shell-weight', inputType: 'MEASUREMENT', usage: 'SPECIFICATION', isActive: true, config: { units: ['kg', 'g'] }, options: [] },
  { id: 'sa4', name: 'Waterproof', code: 'waterproof', inputType: 'CHECKBOX', usage: 'SPECIFICATION', isActive: true, config: {}, options: [] },
  { id: 'sa5', name: 'Care note', code: 'care-note', inputType: 'LONG_TEXT', usage: 'SPECIFICATION', isActive: true, config: {}, options: [] },
  { id: 'sa6', name: 'Fits head size', code: 'fits-head', inputType: 'RANGE', usage: 'SPECIFICATION', isActive: true, config: {}, options: [] },
  { id: 'sa7', name: 'Released', code: 'released', inputType: 'DATE', usage: 'SPECIFICATION', isActive: true, config: {}, options: [] },
  { id: 'sa8', name: 'Extra', code: 'extra', inputType: 'SHORT_TEXT', usage: 'SPECIFICATION', isActive: true, config: {}, options: [] },
];
const defById = (id: string) => DEFS.find((d) => d.id === id);
const optionLabel = (id: string) => DEFS.flatMap((d) => d.options).find((o: any) => o.id === id)?.label;

const CARE = 'Wipe; do not = bleach | air dry \\ only';
const link = (attributeId: string, sortOrder: number) => ({ attributeId, sortOrder, attribute: { ...defById(attributeId) } });
const jsonb = (v: any): any =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || a.localeCompare(b)).map((k) => [k, v[k]]))
    : v;

const helmet = (): any => ({
  id: 'p1', name: 'Aero Helmet', slug: 'aero-helmet', sku: 'HLM-001', shortDescription: 'Short', longDescription: '<p>Long</p>',
  thumbnail: 'https://img.test/t.jpg', gallery: ['https://img.test/g1.jpg'], videoUrl: null, metaTitle: 'Aero', metaDescription: 'Aero helmet',
  isActive: true, isPublished: true, isFeatured: false, isNew: true, isBestSelling: false, categoryId: 'c1', brandId: 'b1',
  storeIds: ['s1', 's2'],
  sizeChartId: 'sc1', hasWarranty: true, warrantyMonths: 12,
  metaTags: ['rain gear', 'a;b', 'c|d', 'back\\slash'], metaImage: 'https://img.test/og.jpg', canonicalUrl: 'https://shop.test/p/aero',
  links: [link('va1', 0), link('sa1', 1), link('sa2', 2), link('sa3', 3), link('sa4', 4), link('sa5', 5), link('sa6', 6), link('sa7', 7), link('sa8', 8)],
  specValues: [
    { attributeId: 'sa1', optionId: 'so1', value: null },
    { attributeId: 'sa2', optionId: 'so3', value: null }, { attributeId: 'sa2', optionId: 'so5', value: null },
    { attributeId: 'sa3', optionId: null, value: jsonb({ value: 1.4, unit: 'kg' }) },
    { attributeId: 'sa4', optionId: null, value: false },
    { attributeId: 'sa5', optionId: null, value: CARE },
    { attributeId: 'sa6', optionId: null, value: jsonb({ from: 54, to: 60 }) },
    { attributeId: 'sa7', optionId: null, value: '2026-01-31' },
  ],
  variations: [
    { id: 'v1', sku: 'HLM-001-B', price: 4500, salePrice: 3990, purchasePrice: 3000, discountType: 'NONE', discountValue: 0, weight: 1.35, image: null, combinationKey: 'va1:vo1',
      attributeValues: [{ attributeId: 'va1', optionId: 'vo1', valueKey: 'vo1', customValue: null, option: { label: 'Black' }, attribute: { name: 'Color', sortOrder: 0, inputType: 'SELECT' } }] },
    { id: 'v2', sku: 'HLM-001-R', price: 4600, salePrice: null, purchasePrice: null, discountType: 'NONE', discountValue: 0, weight: null, image: null, combinationKey: 'va1:vo2',
      attributeValues: [{ attributeId: 'va1', optionId: 'vo2', valueKey: 'vo2', customValue: null, option: { label: 'Red' }, attribute: { name: 'Color', sortOrder: 0, inputType: 'SELECT' } }] },
  ],
});
/** a product that uses none of the new fields: every blank must stay blank */
const plain = (): any => ({
  id: 'p2', name: 'Plain Gloves', slug: 'plain-gloves', sku: 'GLV-001', shortDescription: null, longDescription: null, thumbnail: null, gallery: [], videoUrl: null,
  metaTitle: null, metaDescription: null, isActive: true, isPublished: true, isFeatured: false, isNew: false, isBestSelling: false, categoryId: null, brandId: null, storeIds: [],
  sizeChartId: null, hasWarranty: false, warrantyMonths: null, metaTags: [], metaImage: null, canonicalUrl: null, links: [], specValues: [],
  variations: [{ id: 'v3', sku: 'GLV-001-A', price: 1200, salePrice: null, purchasePrice: null, discountType: 'NONE', discountValue: 0, weight: null, image: null, combinationKey: null, attributeValues: [] }],
});

// ---------------------------------------------------------------------------------------------------------------------
// The fake world
// ---------------------------------------------------------------------------------------------------------------------
function world(products: any[] = [helmet(), plain()]) {
  const state: any = {
    products,
    categories: [{ id: 'c1', name: 'Helmets', slug: 'helmets' }],
    brands: [{ id: 'b1', name: 'Nike' }],
    stores: [{ id: 's1', name: 'Daraz' }, { id: 's2', name: 'Website' }],
    sizeCharts: [{ id: 'sc1', title: 'Helmet Sizes' }, { id: 'sc2', title: 'Glove Sizes' }],
    inventory: new Map<string, number>(), // variationId -> quantity
    ledger: [] as any[],
    seq: 100,
  };
  for (const p of products) for (const v of p.variations) state.inventory.set(v.id, v.id === 'v1' ? 7 : v.id === 'v2' ? 3 : 5);
  const shape = (p: any) => ({ ...p, stores: p.storeIds.map((storeId: string) => ({ storeId })), variations: p.variations.map((v: any) => ({ ...v })) });
  const hit = (list: any[], where: any) => list.filter((x) => x.sku && (where.OR as any[]).some((c) => x.sku.toLowerCase() === String(c.sku.equals).toLowerCase()));
  const prisma: any = {
    category: { findMany: async () => state.categories },
    brand: { findMany: async () => state.brands },
    store: { findMany: async () => state.stores },
    sizeChart: { findMany: async () => state.sizeCharts },
    attribute: { findMany: async ({ where }: any = {}) => DEFS.filter((d) => !where?.usage || d.usage === where.usage) },
    product: {
      findMany: async ({ where }: any) => {
        if (where.OR) return hit(state.products, where).map((p: any) => ({ id: p.id, sku: p.sku, name: p.name }));
        if (where.slug?.in) return state.products.filter((p: any) => where.slug.in.includes(p.slug)).map((p: any) => ({ slug: p.slug }));
        return [];
      },
      findUnique: async ({ where }: any) => {
        const p = state.products.find((x: any) => x.id === where.id);
        return p ? shape(p) : null;
      },
    },
    productVariation: {
      findMany: async ({ where }: any) => hit(state.products.flatMap((p: any) => p.variations.map((v: any) => ({ ...v, productId: p.id }))), where),
    },
    productAttribute: {
      count: async ({ where }: any) => (state.products.find((p: any) => p.id === where.productId)?.links ?? []).filter((l: any) => l.attribute.usage === where.attribute.usage).length,
      findMany: async ({ where }: any) => state.products.find((p: any) => p.id === where.productId)?.links ?? [],
    },
    productAttributeValue: { findMany: async ({ where }: any) => state.products.find((p: any) => p.id === where.productId)?.specValues ?? [] },
  };
  const service = new ProductImportService(prisma, {} as any, { assertProductFitsStores: jest.fn().mockResolvedValue(undefined) } as any, {} as any);
  return { service, state };
}
type World = ReturnType<typeof world>;

// ---- what ProductsService (+ ProductAttributesService) really does with the fields under test ------------------------
const normalizeTags = (v: unknown): string[] =>
  Array.from(new Set((Array.isArray(v) ? v : []).map((t) => String(t).trim()).filter(Boolean))).slice(0, 30);

/** ProductAttributesService.plan() + applyProductLevel() for a product's `attributes` list. */
function applyAttributes(p: any, attributes: any[]) {
  const keep = attributes.map((a) => a.attributeId);
  p.links = (p.links ?? []).filter((l: any) => keep.includes(l.attributeId));
  p.specValues = [];
  for (const a of attributes) {
    const def = defById(a.attributeId);
    const existing = p.links.find((l: any) => l.attributeId === a.attributeId);
    if (existing) existing.sortOrder = a.sortOrder;
    else p.links.push(link(a.attributeId, a.sortOrder));
    if (def.usage !== 'SPECIFICATION') continue;
    if (isOptionType(def.inputType)) {
      for (const optionId of Array.from(new Set<string>(a.optionIds ?? []))) p.specValues.push({ attributeId: def.id, optionId, value: null });
    } else if (a.value !== null && a.value !== undefined && a.value !== '') {
      p.specValues.push({ attributeId: def.id, optionId: null, value: jsonb(normalizeSpecScalarValue(def, a.value)) });
    }
  }
  p.links.sort((x: any, y: any) => x.sortOrder - y.sortOrder);
}

function fakeCreate(w: World, dto: any): any {
  const p: any = {
    id: `p${++w.state.seq}`, name: dto.name, slug: dto.slug, sku: dto.sku ?? null,
    shortDescription: dto.shortDescription ?? null, longDescription: dto.longDescription ?? null, thumbnail: dto.thumbnail ?? null, gallery: dto.gallery ?? [],
    videoUrl: dto.videoUrl ?? null, metaTitle: dto.metaTitle ?? null, metaDescription: dto.metaDescription ?? null,
    isActive: dto.isActive, isPublished: dto.isPublished, isFeatured: dto.isFeatured, isNew: dto.isNew, isBestSelling: dto.isBestSelling,
    categoryId: dto.categoryId || null, brandId: dto.brandId || null, storeIds: dto.storeIds ?? [],
    // ProductsService.create(): the exact mapping of the fields under test
    sizeChartId: dto.sizeChartId || null,
    hasWarranty: !!dto.hasWarranty,
    warrantyMonths: dto.warrantyMonths ? Number(dto.warrantyMonths) : null,
    metaTags: normalizeTags(dto.metaTags),
    metaImage: typeof dto.metaImage === 'string' && dto.metaImage.trim() !== '' ? dto.metaImage.trim() : null,
    canonicalUrl: (dto.canonicalUrl ?? '').toString().trim() || null,
    links: [], specValues: [], variations: [],
  };
  p.variations = (dto.variations ?? []).map((v: any) => {
    const id = `v${++w.state.seq}`;
    w.state.inventory.set(id, Number(v.stock ?? 0)); // tx.inventory.create({ quantity: v.stock ?? 0 }) — no ledger row
    return { id, sku: v.sku ?? null, price: v.price, salePrice: v.salePrice ?? null, purchasePrice: v.purchasePrice ?? null, discountType: v.discountType ?? 'NONE',
      discountValue: v.discountValue ?? 0, weight: v.weight ?? null, image: v.image ?? null, combinationKey: null,
      attributeValues: (v.attributeValues ?? []).map((av: any) => ({ attributeId: av.attributeId, optionId: av.optionId ?? null, valueKey: av.optionId ?? '_', customValue: null,
        option: av.optionId ? { label: optionLabel(av.optionId) } : null, attribute: { name: defById(av.attributeId).name, sortOrder: 0, inputType: defById(av.attributeId).inputType } })) };
  });
  if (Array.isArray(dto.attributes)) applyAttributes(p, dto.attributes);
  w.state.products.push(p);
  return p;
}

function fakeUpdate(w: World, id: string, dto: any) {
  const p = w.state.products.find((x: any) => x.id === id);
  // real update(): productData is spread into the Prisma update, so a '' for sizeChartId would be a foreign-key violation
  if (dto.sizeChartId === '') throw new Error('foreign key violation: size chart ""');
  for (const k of ['name', 'slug', 'shortDescription', 'longDescription', 'metaTitle', 'metaDescription', 'isActive', 'isPublished', 'isFeatured', 'isNew', 'isBestSelling']) if (dto[k] !== undefined) p[k] = dto[k];
  if (dto.categoryId !== undefined) p.categoryId = dto.categoryId || null;
  if (dto.brandId !== undefined) p.brandId = dto.brandId || null;
  if (dto.storeIds !== undefined) p.storeIds = dto.storeIds;
  if (dto.thumbnail !== undefined) p.thumbnail = dto.thumbnail || null;
  if (dto.videoUrl !== undefined) p.videoUrl = dto.videoUrl || null;
  if (dto.sizeChartId !== undefined) p.sizeChartId = dto.sizeChartId;
  if (dto.hasWarranty !== undefined) p.hasWarranty = !!dto.hasWarranty;
  if (dto.warrantyMonths !== undefined) p.warrantyMonths = dto.warrantyMonths;
  if (dto.metaTags !== undefined) p.metaTags = dto.metaTags;
  if (dto.canonicalUrl !== undefined) p.canonicalUrl = dto.canonicalUrl;
  if (typeof dto.metaImage === 'string') p.metaImage = dto.metaImage.trim() === '' ? null : dto.metaImage.trim(); // resolveMetaImage()
  if (Array.isArray(dto.attributes)) applyAttributes(p, dto.attributes);
  if (Array.isArray(dto.variations) && dto.variations.length > 0) {
    const keep: any[] = [];
    for (const v of dto.variations) {
      const cur = v.id ? p.variations.find((x: any) => x.id === v.id) : null;
      if (cur) {
        Object.assign(cur, { price: Number(v.price || 0), salePrice: v.salePrice ? Number(v.salePrice) : null, purchasePrice: v.purchasePrice ?? null,
          discountType: v.discountType || 'NONE', discountValue: v.discountValue ? Number(v.discountValue) : 0, weight: v.weight ? Number(v.weight) : null });
        // applyProductFormStock(tx, id, v.stock): no `stock` key => an existing row is never touched; a stock key => quantity + ADJUSTMENT ledger row
        if (v.stock !== undefined && v.stock !== null) {
          const before = w.state.inventory.get(cur.id) ?? 0;
          w.state.inventory.set(cur.id, Number(v.stock));
          if (before !== Number(v.stock)) w.state.ledger.push({ variationId: cur.id, delta: Number(v.stock) - before });
        } else if (!w.state.inventory.has(cur.id)) w.state.inventory.set(cur.id, 0);
        keep.push(cur);
      } else {
        const nid = `v${++w.state.seq}`;
        w.state.inventory.set(nid, Number(v.stock ?? 0)); // tx.inventory.create({ quantity: v.stock ?? 0 }) — no ledger row
        keep.push({ id: nid, sku: v.sku ?? null, price: v.price, salePrice: v.salePrice ?? null, purchasePrice: v.purchasePrice ?? null, discountType: v.discountType ?? 'NONE',
          discountValue: v.discountValue ?? 0, weight: v.weight ?? null, image: v.image ?? null, combinationKey: null, attributeValues: [] });
      }
    }
    p.variations = keep;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Export -> parse -> plan helpers
// ---------------------------------------------------------------------------------------------------------------------
const toExportShape = (p: any) => ({
  ...p,
  category: p.categoryId ? { name: 'Helmets', slug: 'helmets' } : null,
  brand: p.brandId ? { name: 'Nike' } : null,
  sizeChart: p.sizeChartId ? { title: p.sizeChartId === 'sc1' ? 'Helmet Sizes' : 'Glove Sizes' } : null,
  stores: p.storeIds.map((storeId: string) => ({ storeId, store: { name: storeId === 's1' ? 'Daraz' : 'Website' } })),
  attributes: p.links,
  attributeValues: p.specValues.map((r: any) => ({ ...r, option: r.optionId ? { label: optionLabel(r.optionId) } : null })),
});
function exportLines(w: World) {
  const { header, lines } = exportCsvLines(w.state.products.map(toExportShape), { includePurchasePrice: true, includeVariations: true });
  const parsed = parseCsvBuffer(Buffer.from('\uFEFF' + [header.join(','), ...lines].join('\r\n') + '\r\n'), { maxRows: 10000 });
  return { text: [header.join(','), ...lines].join('\r\n'), lines: parsed.records.map((r) => ({ line: r.line, cells: { ...r.cells } })) };
}
const setCell = (lines: any[], column: string, value: string, productSku?: string) => {
  for (const l of lines) if (!productSku || l.cells.productSku === productSku) l.cells[column] = value;
};
async function planAll(w: World, lines: any[]) {
  const svc: any = w.service;
  const lk = await svc.loadLookups();
  const groups = ProductImportService.groupLines(lines);
  const claims = { parentSkus: svc.parentSkusOf(groups), variationSkus: new Set<string>(), slugs: new Set<string>(), productIds: new Set<string>() };
  const out: any[] = [];
  for (const g of groups) out.push(await w.service.planGroup(g, lk, claims));
  return out;
}
const planFor = async (w: World, lines: any[], sku: string) => (await planAll(w, lines)).find((p) => p.productSku === sku);
const productCells = (lines: any[], sku: string) => lines.find((l) => l.cells.productSku === sku).cells;

const SPEC_TEXT =
  'Material=Leather; Certifications=DOT|ISO\\;9001; Shell weight=1.4 kg; Waterproof=false; ' +
  'Care note=Wipe\\; do not \\= bleach \\| air dry \\\\ only; Fits head size=54..60; Released=2026-01-31';

// ---------------------------------------------------------------------------------------------------------------------
describe('product CSV round trip (Phase 12A-FIX)', () => {
  it('exports every supported product field (and no system-managed one) in the documented columns', () => {
    const w = world();
    const { lines, text } = exportLines(w);
    const c = productCells(lines, 'HLM-001');
    expect(c).toMatchObject({
      sizeChartId: 'sc1', sizeChartTitle: 'Helmet Sizes', hasWarranty: 'true', warrantyMonths: '12',
      metaTags: 'rain gear;a\\;b;c\\|d;back\\\\slash', metaImageUrl: 'https://img.test/og.jpg', canonicalUrl: 'https://shop.test/p/aero',
      specAttributes: SPEC_TEXT,
    });
    // the variation attribute stays in its own column, never in specAttributes
    expect(c.specAttributes).not.toContain('Color');
    const p2 = productCells(lines, 'GLV-001');
    expect(p2).toMatchObject({ sizeChartId: '', sizeChartTitle: '', hasWarranty: 'false', warrantyMonths: '', metaTags: '', metaImageUrl: '', canonicalUrl: '', specAttributes: '' });
    for (const banned of ['importRowId', 'createdAt', 'updatedAt', 'inventory', 'ledger']) expect(text).not.toContain(banned);
  });

  it('export -> import with no edit changes nothing: every row is a no-op update with errors = [] and no payload', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const plans = await planAll(w, lines);
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      expect(plan.errors).toEqual([]);
      expect(plan.action).toBe('UPDATE');
      expect(plan.changed).toBe(false);
      expect(plan.dto).toBeNull(); // nothing would be sent to ProductsService.update()
      expect(plan.stats.updatedVariations).toBe(0);
    }
  });

  it('a product that has a linked-but-empty specification attribute keeps that link (nothing is dropped by an unchanged round trip)', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const plan = await planFor(w, lines, 'HLM-001');
    expect(plan.dto).toBeNull(); // sa8 "Extra" has no value, is not in the cell, and is still not a change
    // …and when something else in the specification changes, the empty link is carried over, not removed
    setCell(lines, 'specAttributes', SPEC_TEXT.replace('Material=Leather', 'Material=Mesh'), 'HLM-001');
    const edited = await planFor(w, lines, 'HLM-001');
    expect(edited.dto.attributes.map((a: any) => a.attributeId)).toEqual(['va1', 'sa1', 'sa2', 'sa3', 'sa4', 'sa5', 'sa6', 'sa7', 'sa8']);
    expect(edited.dto.attributes.find((a: any) => a.attributeId === 'sa8')).toEqual({ attributeId: 'sa8', sortOrder: 8 });
    expect(edited.dto.attributes.find((a: any) => a.attributeId === 'va1')).toEqual({ attributeId: 'va1', sortOrder: 0 });
  });

  const SINGLE: [string, string, string, any][] = [
    ['sizeChartTitle', 'Glove Sizes', 'sizeChartId', 'sc2'],
    ['sizeChartId', 'sc2', 'sizeChartId', 'sc2'],
    ['hasWarranty', 'false', 'hasWarranty', false],
    ['warrantyMonths', '24', 'warrantyMonths', 24],
    ['metaTags', 'x; y | x', 'metaTags', ['x', 'y']],
    ['metaImageUrl', 'https://img.test/og2.jpg', 'metaImage', 'https://img.test/og2.jpg'],
    ['canonicalUrl', 'https://shop.test/p/aero-2', 'canonicalUrl', 'https://shop.test/p/aero-2'],
  ];
  it.each(SINGLE)('changing only %s sends only %s to ProductsService.update()', async (column, value, key, expected) => {
    const w = world();
    const { lines } = exportLines(w);
    if (column === 'sizeChartTitle') setCell(lines, 'sizeChartId', '', 'HLM-001'); // the id column wins when both are filled
    setCell(lines, column, value, 'HLM-001');
    const plan = await planFor(w, lines, 'HLM-001');
    expect(plan.errors).toEqual([]);
    expect(plan.changed).toBe(true);
    expect(Object.keys(plan.dto)).toEqual([key]);
    expect(plan.dto[key]).toEqual(expected);
  });

  it('[clear] empties exactly the clearable field and a blank cell leaves it alone', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const expected: Record<string, [string, any]> = {
      sizeChartId: ['sizeChartId', null], warrantyMonths: ['warrantyMonths', null], metaTags: ['metaTags', []], metaImageUrl: ['metaImage', ''], canonicalUrl: ['canonicalUrl', null],
    };
    for (const [column, [key, value]] of Object.entries(expected)) {
      const l = lines.map((x) => ({ ...x, cells: { ...x.cells } }));
      if (column === 'sizeChartId') setCell(l, 'sizeChartTitle', '', 'HLM-001'); // id wins; clear the title too so the pair is consistent
      setCell(l, column, '[clear]', 'HLM-001');
      if (column === 'sizeChartId') setCell(l, 'sizeChartTitle', '[clear]', 'HLM-001');
      const plan = await planFor(w, l, 'HLM-001');
      expect(plan.errors).toEqual([]);
      expect(Object.keys(plan.dto)).toEqual([key]);
      expect(plan.dto[key]).toEqual(value);
    }
    // blank = keep
    const blank = lines.map((x) => ({ ...x, cells: { ...x.cells } }));
    for (const c of ['sizeChartId', 'sizeChartTitle', 'warrantyMonths', 'metaTags', 'metaImageUrl', 'canonicalUrl', 'specAttributes', 'hasWarranty']) setCell(blank, c, '', 'HLM-001');
    const kept = await planFor(w, blank, 'HLM-001');
    expect(kept.changed).toBe(false);
    expect(kept.dto).toBeNull();
    // clearing something that is already empty is not a change either
    const again = lines.map((x) => ({ ...x, cells: { ...x.cells } }));
    for (const c of ['sizeChartId', 'sizeChartTitle', 'warrantyMonths', 'metaTags', 'metaImageUrl', 'canonicalUrl', 'specAttributes']) setCell(again, c, '[clear]', 'GLV-001');
    const nothing = await planFor(w, again, 'GLV-001');
    expect(nothing.errors).toEqual([]);
    expect(nothing.changed).toBe(false);
  });

  it('[clear] on specAttributes removes the specification values but keeps the variation attribute link', async () => {
    const w = world();
    const { lines } = exportLines(w);
    setCell(lines, 'specAttributes', '[clear]', 'HLM-001');
    const plan = await planFor(w, lines, 'HLM-001');
    expect(plan.errors).toEqual([]);
    expect(Object.keys(plan.dto)).toEqual(['attributes']);
    // the variation link and the empty link survive; every specification attribute that held a value is gone
    expect(plan.dto.attributes).toEqual([{ attributeId: 'va1', sortOrder: 0 }, { attributeId: 'sa8', sortOrder: 8 }]);
    fakeUpdate(w, 'p1', plan.dto);
    expect(w.state.products[0].specValues).toEqual([]);
    expect(w.state.products[0].variations.map((v: any) => v.attributeValues[0].optionId)).toEqual(['vo1', 'vo2']); // variation values untouched
  });

  it('rejects bad values for the new columns with a clear message and never guesses', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const bad = async (column: string, value: string, text: string) => {
      const l = lines.map((x) => ({ ...x, cells: { ...x.cells } }));
      setCell(l, column, value, 'HLM-001');
      const plan = await planFor(w, l, 'HLM-001');
      expect(plan.errors.join(' | ')).toContain(text);
      expect(plan.dto).toBeNull();
    };
    await bad('sizeChartId', 'nope', 'Size chart id "nope" does not exist');
    for (const l of lines) l.cells.sizeChartId = '';
    await bad('sizeChartTitle', 'Missing', 'Size chart "Missing" was not found');
    await bad('hasWarranty', 'maybe', '"hasWarranty" must be true or false');
    await bad('warrantyMonths', '0', '"warrantyMonths" must be a whole number of at least 1');
    await bad('warrantyMonths', '1.5', '"warrantyMonths" must be a whole number');
    await bad('warrantyMonths', 'abc', '"warrantyMonths" must be a whole number');
    await bad('metaImageUrl', 'ftp://x/y.jpg', '"metaImageUrl" must be a full http(s) URL');
    await bad('canonicalUrl', 'shop.test/p', '"canonicalUrl" must be a full http(s) URL');
    await bad('canonicalUrl', `https://shop.test/${'a'.repeat(500)}`, '"canonicalUrl" is longer than 500');
    await bad('metaTags', Array.from({ length: 31 }, (_, i) => `t${i}`).join(';'), '"metaTags" has 31 tags (maximum 30)');
    await bad('specAttributes', 'Nope=1', 'Specification attribute "Nope" was not found');
    await bad('specAttributes', 'Color=Black', 'Specification attribute "Color" was not found'); // variation attributes are not specifications
    await bad('specAttributes', 'Material=Plastic', '"Plastic" is not a valid option of "Material"');
    await bad('specAttributes', 'Material=Leather|Mesh', 'accepts only one value');
    await bad('specAttributes', 'Shell weight=heavy', 'is not valid for "Shell weight"');
    await bad('specAttributes', 'Shell weight=3 lb', 'is not valid for "Shell weight"'); // unit not allowed
    await bad('specAttributes', 'Waterproof=perhaps', 'is not valid for "Waterproof"');
    await bad('specAttributes', 'Released=31/01/2026', 'is not valid for "Released"');
    await bad('specAttributes', 'Fits head size=60..54', 'is not valid for "Fits head size"');
    await bad('specAttributes', 'Material=Leather; material=Mesh', 'sets "material" twice');
    await bad('specAttributes', 'Material', 'must look like Name=Value');
    // a [clear] next to a value for the same field is refused, not merged
    const mixed = lines.map((x) => ({ ...x, cells: { ...x.cells } }));
    setCell(mixed, 'sizeChartId', '[clear]', 'HLM-001');
    setCell(mixed, 'sizeChartTitle', 'Helmet Sizes', 'HLM-001');
    expect((await planFor(w, mixed, 'HLM-001')).errors.join(' ')).toContain('cannot be combined with a value');
  });

  it('a spec edit REPLACES the specification values: listed ones change, unlisted ones lose their value, nothing else moves', async () => {
    const w = world();
    const { lines } = exportLines(w);
    setCell(lines, 'specAttributes', 'Material=Mesh; Certifications=ECE|DOT; Extra=Hello', 'HLM-001');
    const plan = await planFor(w, lines, 'HLM-001');
    expect(plan.errors).toEqual([]);
    expect(Object.keys(plan.dto)).toEqual(['attributes']);
    expect(plan.dto.attributes).toEqual([
      { attributeId: 'va1', sortOrder: 0 },
      { attributeId: 'sa1', sortOrder: 1, optionIds: ['so1'].map(() => 'so2') },
      { attributeId: 'sa2', sortOrder: 2, optionIds: ['so4', 'so3'] },
      { attributeId: 'sa8', sortOrder: 8, value: 'Hello' },
    ]);
    fakeUpdate(w, 'p1', plan.dto);
    const after = exportLines(w);
    expect(productCells(after.lines, 'HLM-001').specAttributes).toBe('Material=Mesh; Certifications=DOT|ECE; Extra=Hello');
    // and the product re-imports unchanged
    const again = await planAll(w, after.lines);
    expect(again.every((p) => p.changed === false && p.errors.length === 0)).toBe(true);
  });

  it('applies edits to the real product fields, re-exports them, and the second import is a no-op', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const edits: Record<string, string> = {
      sizeChartTitle: 'Glove Sizes', sizeChartId: 'sc2', hasWarranty: 'false', warrantyMonths: '[clear]', metaTags: 'one; two\\;three', metaImageUrl: '[clear]',
      canonicalUrl: 'https://shop.test/p/new',
    };
    for (const [c, v] of Object.entries(edits)) setCell(lines, c, v, 'HLM-001');
    const plan = await planFor(w, lines, 'HLM-001');
    expect(plan.errors).toEqual([]);
    fakeUpdate(w, 'p1', plan.dto);
    const p = w.state.products[0];
    expect(p).toMatchObject({ sizeChartId: 'sc2', hasWarranty: false, warrantyMonths: null, metaTags: ['one', 'two;three'], metaImage: null, canonicalUrl: 'https://shop.test/p/new' });
    const second = exportLines(w);
    expect(productCells(second.lines, 'HLM-001')).toMatchObject({ sizeChartId: 'sc2', sizeChartTitle: 'Glove Sizes', hasWarranty: 'false', warrantyMonths: '', metaTags: 'one;two\\;three', metaImageUrl: '', canonicalUrl: 'https://shop.test/p/new' });
    expect((await planAll(w, second.lines)).every((x) => x.changed === false && x.errors.length === 0)).toBe(true);
  });

  it('CREATE: every new column reaches ProductsService.create(), and export -> import of the created product is a no-op', async () => {
    const w = world([]);
    const header = ['name', 'productSku', 'variationSku', 'price', 'sizeChartTitle', 'hasWarranty', 'warrantyMonths', 'metaTags', 'metaImageUrl', 'canonicalUrl', 'specAttributes'];
    const cells: any = {
      name: 'Trail Jacket', productSku: 'JKT-1', variationSku: 'JKT-1-A', price: '2500', sizeChartTitle: 'Glove Sizes', hasWarranty: 'true', warrantyMonths: '6',
      metaTags: 'rain; jacket|rain', metaImageUrl: 'https://img.test/j.jpg', canonicalUrl: 'https://shop.test/j', specAttributes: 'Material=Mesh; Waterproof=true; Care note=Wipe; Extra=a\\=b',
    };
    expect(header.every((h) => h in cells)).toBe(true);
    const plan = await planFor(w, [{ line: 2, cells }], 'JKT-1');
    expect(plan.errors).toEqual([]);
    expect(plan.action).toBe('CREATE');
    expect(plan.dto).toMatchObject({
      sizeChartId: 'sc2', hasWarranty: true, warrantyMonths: 6, metaTags: ['rain', 'jacket'], metaImage: 'https://img.test/j.jpg', canonicalUrl: 'https://shop.test/j',
      attributes: [
        { attributeId: 'sa1', sortOrder: 0, optionIds: ['so2'] }, { attributeId: 'sa4', sortOrder: 1, value: true },
        { attributeId: 'sa5', sortOrder: 2, value: 'Wipe' }, { attributeId: 'sa8', sortOrder: 3, value: 'a=b' },
      ],
    });
    const created = fakeCreate(w, plan.dto);
    expect(created).toMatchObject({ sizeChartId: 'sc2', hasWarranty: true, warrantyMonths: 6, metaTags: ['rain', 'jacket'], metaImage: 'https://img.test/j.jpg', canonicalUrl: 'https://shop.test/j' });
    const exported = exportLines(w);
    expect(productCells(exported.lines, 'JKT-1')).toMatchObject({
      sizeChartId: 'sc2', sizeChartTitle: 'Glove Sizes', hasWarranty: 'true', warrantyMonths: '6', metaTags: 'rain;jacket', metaImageUrl: 'https://img.test/j.jpg',
      canonicalUrl: 'https://shop.test/j', specAttributes: 'Material=Mesh; Waterproof=true; Care note=Wipe; Extra=a\\=b',
    });
    const [again] = await planAll(w, exported.lines);
    expect(again.errors).toEqual([]);
    expect(again.changed).toBe(false);
  });

  it('CREATE without any of the new columns sends the same defaults the product form does (no size chart, no warranty, no tags, no attributes)', async () => {
    const w = world([]);
    const plan = await planFor(w, [{ line: 2, cells: { name: 'Bare', productSku: 'BARE-1', variationSku: 'BARE-1-A', price: '10' } }], 'BARE-1');
    expect(plan.errors).toEqual([]);
    expect(plan.dto).toMatchObject({ hasWarranty: false, metaTags: [] });
    for (const k of ['sizeChartId', 'warrantyMonths', 'metaImage', 'canonicalUrl', 'attributes']) expect(plan.dto[k]).toBeUndefined();
  });

  it('CREATE: several variations with specAttributes but no variationAttributes is refused in the preview, not at write time', async () => {
    const w = world([]);
    const cells = { name: 'Two', productSku: 'TWO-1', price: '10', specAttributes: 'Material=Mesh' };
    const plan = await planFor(w, [{ line: 2, cells: { ...cells, variationSku: 'TWO-1-A' } }, { line: 3, cells: { ...cells, variationSku: 'TWO-1-B' } }], 'TWO-1');
    expect(plan.errors.join(' ')).toContain('needs "variationAttributes" when "specAttributes" is set');
  });

  it('a file with a pre-12A-FIX header (none of the new columns) still imports exactly as before', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const legacy = lines.map((l) => ({ line: l.line, cells: Object.fromEntries(Object.entries(l.cells).filter(([k]) => !['sizeChartId', 'sizeChartTitle', 'hasWarranty', 'warrantyMonths', 'metaTags', 'metaImageUrl', 'canonicalUrl', 'specAttributes'].includes(k))) as any }));
    setCell(legacy, 'name', 'Aero Helmet 2', 'HLM-001');
    const plan = await planFor(w, legacy, 'HLM-001');
    expect(plan.errors).toEqual([]);
    expect(Object.keys(plan.dto)).toEqual(['name']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('stock behaviour of the product CSV import (Phase 12A-FIX documentation + proof)', () => {
  it('an update never sends a quantity for an existing variation: quantities and the ledger are untouched', async () => {
    const w = world();
    const { lines } = exportLines(w);
    for (const l of lines) l.cells.stock = '999'; // an old-template stock column
    setCell(lines, 'price', '5000', 'GLV-001');
    const before = new Map(w.state.inventory);
    const plan = await planFor(w, lines, 'GLV-001');
    expect(plan.errors).toEqual([]);
    for (const v of plan.dto.variations) expect('stock' in v).toBe(false); // existing variation: no stock key at all
    fakeUpdate(w, 'p2', plan.dto);
    expect(w.state.products[1].variations[0].price).toBe(5000);
    expect([...w.state.inventory]).toEqual([...before]); // every quantity identical
    expect(w.state.ledger).toEqual([]); // no stock-ledger movement
  });

  it('a NEW variation on an existing product gets a zero-quantity inventory row and no ledger movement (the file\'s stock value is ignored)', async () => {
    const w = world();
    const { lines } = exportLines(w);
    const base = lines.filter((l) => l.cells.productSku === 'GLV-001');
    const extra = { line: 99, cells: { ...base[0].cells, variationId: '', variationSku: 'GLV-001-B', price: '1300', stock: '500' } };
    const plan = await planFor(w, [...base, extra], 'GLV-001');
    expect(plan.errors).toEqual([]);
    const added = plan.dto.variations.find((v: any) => v.sku === 'GLV-001-B');
    expect(added.stock).toBe(0);
    expect(plan.dto.variations.find((v: any) => v.id === 'v3')).not.toHaveProperty('stock');
    fakeUpdate(w, 'p2', plan.dto);
    const created = w.state.products[1].variations.find((v: any) => v.sku === 'GLV-001-B');
    expect(w.state.inventory.get(created.id)).toBe(0); // the row exists, quantity 0
    expect(w.state.inventory.get('v3')).toBe(5); // existing quantity unchanged
    expect(w.state.ledger).toEqual([]);
  });

  it('a NEW product gets one zero-quantity inventory row per variation and an empty ledger', async () => {
    const w = world([]);
    const cells = { name: 'Fresh', productSku: 'FR-1', price: '10', stock: '250' };
    const plan = await planFor(w, [{ line: 2, cells: { ...cells, variationSku: 'FR-1-A' } }, { line: 3, cells: { ...cells, variationSku: 'FR-1-B' } }], 'FR-1');
    expect(plan.errors).toEqual([]);
    expect(plan.dto.variations.map((v: any) => v.stock)).toEqual([0, 0]);
    const p = fakeCreate(w, plan.dto);
    expect(p.variations.map((v: any) => w.state.inventory.get(v.id))).toEqual([0, 0]);
    expect(w.state.ledger).toEqual([]);
  });
});
