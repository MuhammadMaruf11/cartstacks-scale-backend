/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import slugify from 'slugify';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { HTTP_URL_PATTERN } from '../../../common/utils/slug.util';
import { PermissionsService } from '../../rbac/permissions.service';
import { StoreRelationsService } from '../../stores/store-relations.service';
import { ProductsService } from '../products.service';
import {
  SkuDb,
  assertRequestSkusConsistent,
  assertSkusAvailable,
  normalizeSku,
} from '../product-sku.util';
import { requiredFlagPermissions } from '../product-flag-permissions.util';
import {
  CLEAR_TOKEN,
  Cell,
  CsvInputError,
  IGNORED_COLUMNS,
  IMPORT_BATCH_SIZE,
  IMPORT_MAX_LINES,
  PRODUCT_LEVEL_COLUMNS,
  RETIRED_COLUMNS,
  SUPPORTED_COLUMNS,
  TEMPLATE_COLUMNS,
  assertCsvUpload,
  buildSampleRows,
  fieldGuide,
  isHttpUrl,
  parseAttributePairs,
  parseBool,
  parseCount,
  parseCsvBuffer,
  parseDecimal,
  parseMoney,
  parseWholePrice,
  readCell,
  splitEscaped,
  parseSpecPairs,
  safeFileName,
  sampleCsv,
  splitList,
  templateCsv,
  toCsv,
} from './product-import.util';
import { AttrDef, ResolvedAttrValue, freeInputFor, resolveVariationAttributes, toVariationInput } from './product-import-attributes.util';
import { ResolvedSpec, existingSpecSignatures, resolveSpecAttributes } from './product-import-specs.util';

export interface CsvLine {
  /** Spreadsheet line number (header = line 1). */
  line: number;
  cells: Record<string, string>;
}

interface Lookups {
  categories: { id: string; name: string; slug: string }[];
  brands: { id: string; name: string }[];
  stores: { id: string; name: string }[];
  sizeCharts: { id: string; title: string }[];
  /** active + inactive VARIATION attributes with their options (for the variationAttributes column) */
  attributes: AttrDef[];
  /** active + inactive SPECIFICATION attributes with their options (for the specAttributes column) */
  specAttributes: AttrDef[];
}

/** File-wide state shared by every group of one run: what earlier groups already claimed. */
interface Claims {
  parentSkus: Set<string>;
  variationSkus: Set<string>;
  slugs: Set<string>;
  /** ids of existing products an earlier product of this file already updates */
  productIds: Set<string>;
}

export interface Plan {
  errors: string[];
  action: 'CREATE' | 'UPDATE' | null;
  existingId: string | null;
  productSku: string | null;
  productName: string | null;
  dto: any | null;
  /** UPDATE only: does the CSV actually change anything? false => SKIPPED. */
  changed: boolean;
  permissions: string[];
  /** variation counters of this product (new / updated / unchanged), summed into the batch summary */
  stats: { newVariations: number; updatedVariations: number; unchangedVariations: number };
}

interface VarRow {
  line: number;
  id: string | null;
  sku: string | null;
  /** parsed variationAttributes cell (undefined = the cell was blank) */
  attrPairs?: { name: string; value: string }[];
  attrs?: ResolvedAttrValue[];
  attrKey?: string | null;
  price?: number;
  salePrice?: number | null;
  purchasePrice?: number | null;
  discountType?: 'NONE' | 'PERCENTAGE' | 'FLAT';
  discountValue?: number;
  weight?: number | null;
  image?: string | null;
  touched: boolean;
}

type RowOutcome = {
  status: 'CREATED' | 'UPDATED' | 'SKIPPED' | 'FAILED';
  errors?: string[];
  productId?: string;
};

const FLAG_COLUMNS = ['isActive', 'isPublished', 'isFeatured', 'isNew', 'isBestSelling'] as const;
// stock is deliberately NOT here: Inventory owns it (Phase 12A). A CSV never changes an existing quantity or writes a ledger
// movement; the product save itself only adds a zero-quantity inventory row for a newly created variation.
const VARIATION_COLUMNS = [
  'variationSku', 'variationAttributes', 'price', 'salePrice', 'purchasePrice', 'discountType', 'discountValue', 'weight',
  'variationImageUrl',
] as const;
const emptyStats = () => ({ newVariations: 0, updatedVariations: 0, unchangedVariations: 0 });
const MAX_GALLERY = 10; // mirrors ProductsService's MAX_GALLERY_IMAGES
const MAX_META_TAGS = 30; // mirrors ProductsService.normalizeTags()
const MAX_CANONICAL_CHARS = 500; // mirrors the DTO's @MaxLength(500) on canonicalUrl
const RETRY_STATUSES = ['FAILED', 'PROCESSING', 'VALID'] as const; // 11DM-FIX: VALID = rows a crashed run never reached
const LEASE_MS = 10 * 60 * 1000; // a PROCESSING batch whose heartbeat is older than this may be resumed
const clip = (s: string | null | undefined, n: number) => (s == null ? null : s.slice(0, n));

const skuWhere = (skus: string[]) => ({
  OR: skus.map((s) => ({ sku: { equals: s, mode: 'insensitive' as const } })),
});
const eqi = (a?: string | null, b?: string | null) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
const num = (d: any): number | null => (d === null || d === undefined ? null : Number(d));

/**
 * PHASE 11B — product CSV import: preview -> confirm -> retry, with history.
 *
 * Every write goes through the real ProductsService.create()/update() (same DTO rules, sanitising, SKU locking and
 * per-product transaction as the admin form), one product per transaction: a product is either fully written or not
 * at all. A parent Product SKU found in the database (trim + case-insensitive, exactly one match) UPDATES that product;
 * an unknown SKU CREATES one; an ambiguous / cross-table-conflicting SKU is rejected. The plan is built from the stored
 * CSV lines by ONE function (planGroup) used by preview, confirm and retry, so what was previewed is what is imported;
 * confirm / retry re-plan against the live database and fail a row (never guess) if its outcome changed.
 */
@Injectable()
export class ProductImportService {
  private readonly logger = new Logger(ProductImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly storeRelations: StoreRelationsService,
    private readonly permissions: PermissionsService,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------
  // Downloads
  // ---------------------------------------------------------------------------------------------------------------
  template() {
    return templateCsv();
  }

  /**
   * The sample is built from what exists RIGHT NOW (a real category / brand / variation attribute and SKUs that are
   * free), so it goes through exactly the same preview / confirm pipeline as any uploaded file and imports cleanly.
   */
  async sample() {
    const lk = await this.loadLookups();
    const [pSkus, vSkus] = await Promise.all([
      this.prisma.product.findMany({ where: { sku: { startsWith: 'SMP-', mode: 'insensitive' } }, select: { sku: true } }),
      this.prisma.productVariation.findMany({ where: { sku: { startsWith: 'SMP-', mode: 'insensitive' } }, select: { sku: true } }),
    ]);
    const used = new Set([...pSkus, ...vSkus].map((x: any) => String(x.sku).toLowerCase()));
    const safe = (t: string) => !/[;|=]/.test(t);
    const optionBased = ['SELECT', 'RADIO', 'COLOR', 'SWATCH'];
    const attr = lk.attributes.find(
      (a) => a.isActive && optionBased.includes(a.inputType) && safe(a.name) && a.options.filter((o) => o.isActive && safe(o.label)).length >= 2,
    );
    const sorted = [...lk.categories].sort((a, b) => a.name.localeCompare(b.name));
    const rows = buildSampleRows({
      category: sorted[0] ?? null,
      brand: [...lk.brands].sort((a, b) => a.name.localeCompare(b.name))[0] ?? null,
      variationAttribute: attr
        ? { name: attr.name, options: attr.options.filter((o) => o.isActive && safe(o.label)).map((o) => o.label) }
        : null,
      skuTaken: (s) => used.has(s.toLowerCase()),
    });
    return sampleCsv(rows);
  }

  /** Field guide: the registry-generated rules plus the real names the admin may use in the file. */
  async guide() {
    const lk = await this.loadLookups();
    const names = (xs: { name: string }[]) => xs.map((x) => x.name).sort((a, b) => a.localeCompare(b)).slice(0, 200);
    return {
      ...fieldGuide(),
      reference: {
        categories: names(lk.categories),
        brands: names(lk.brands),
        stores: names(lk.stores),
        sizeCharts: lk.sizeCharts.map((c) => ({ name: c.title })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200).map((c) => c.name),
        specificationAttributes: lk.specAttributes
          .filter((a) => a.isActive)
          .slice(0, 100)
          .map((a) => ({ name: a.name, inputType: a.inputType, options: a.options.filter((o) => o.isActive).map((o) => o.label).slice(0, 100) })),
        variationAttributes: lk.attributes
          .filter((a) => a.isActive)
          .slice(0, 100)
          .map((a) => ({ name: a.name, inputType: a.inputType, options: a.options.filter((o) => o.isActive).map((o) => o.label).slice(0, 100) })),
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Permissions
  // ---------------------------------------------------------------------------------------------------------------
  private async assertImportPermission(actorId: string) {
    if (!(await this.permissions.userHasPermission(actorId, 'products.import'))) {
      throw new ForbiddenException('You do not have permission to import products.');
    }
  }

  private async missingPermissions(actorId: string, keys: string[], cache: Map<string, boolean>) {
    const missing: string[] = [];
    for (const k of new Set(keys)) {
      if (!cache.has(k)) cache.set(k, await this.permissions.userHasPermission(actorId, k));
      if (!cache.get(k)) missing.push(k);
    }
    return missing;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Parsing / grouping
  // ---------------------------------------------------------------------------------------------------------------
  private parseCsv(buffer: Buffer): { lines: CsvLine[]; header: string[] } {
    try {
      const parsed = parseCsvBuffer(buffer);
      return { lines: parsed.records.map((r) => ({ line: r.line, cells: r.cells })), header: parsed.header };
    } catch (err) {
      if (err instanceof CsvInputError) throw new BadRequestException(err.message);
      throw new BadRequestException('Could not read the file as CSV.');
    }
  }

  /**
   * Lines that share a productId or a parent SKU (trim, case-insensitive) are the variations of ONE product (a chain
   * of shared keys joins them). A line with neither is always its own product.
   */
  static groupLines(lines: CsvLine[]): CsvLine[][] {
    const parent = lines.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const owner = new Map<string, number>();
    lines.forEach((l, i) => {
      const keys: string[] = [];
      const sku = normalizeSku(l.cells.productSku)?.toLowerCase();
      const id = typeof readCell(l.cells.productId) === 'string' ? String(readCell(l.cells.productId)).toLowerCase() : null;
      if (sku) keys.push(`s:${sku}`);
      if (id) keys.push(`i:${id}`);
      for (const k of keys) {
        const o = owner.get(k);
        if (o === undefined) owner.set(k, i);
        else parent[find(i)] = find(o);
      }
    });
    const groups = new Map<number, CsvLine[]>();
    lines.forEach((l, i) => {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r)!.push(l);
    });
    return [...groups.values()];
  }

  private parentSkusOf(groups: CsvLine[][]): Set<string> {
    const s = new Set<string>();
    for (const g of groups) {
      const k = normalizeSku(g[0].cells.productSku)?.toLowerCase();
      if (k) s.add(k);
    }
    return s;
  }

  private async loadLookups(): Promise<Lookups> {
    const attrSelect = {
      id: true, name: true, code: true, inputType: true, isActive: true, config: true,
      options: { select: { id: true, label: true, value: true, isActive: true } },
    };
    const [categories, brands, stores, sizeCharts, attributes, specAttributes] = await Promise.all([
      this.prisma.category.findMany({ select: { id: true, name: true, slug: true } }),
      this.prisma.brand.findMany({ select: { id: true, name: true } }),
      this.prisma.store.findMany({ select: { id: true, name: true } }),
      this.prisma.sizeChart.findMany({ select: { id: true, title: true } }),
      this.prisma.attribute.findMany({ where: { usage: 'VARIATION' }, select: attrSelect }),
      this.prisma.attribute.findMany({ where: { usage: 'SPECIFICATION' }, select: attrSelect }),
    ]);
    return { categories, brands, stores, sizeCharts, attributes: attributes as AttrDef[], specAttributes: specAttributes as AttrDef[] };
  }

  /** One existing product with everything the planner needs (variations with their attribute values, shops, attributes). */
  private async loadExisting(id: string): Promise<any | null> {
    const ex: any = await this.prisma.product.findUnique({
      where: { id },
      include: {
        variations: {
          include: { attributeValues: { include: { attribute: true } } },
          orderBy: { createdAt: 'asc' },
        },
        stores: true,
      },
    });
    if (!ex) return null;
    ex.__variationAttrs = await this.prisma.productAttribute.count({
      where: { productId: ex.id, attribute: { usage: 'VARIATION' } },
    });
    // The attribute links and specification values are always read: the specAttributes column compares against them, and a
    // product with variation attributes must send its whole selection back on update.
    ex.__links = await this.prisma.productAttribute.findMany({
      where: { productId: ex.id },
      include: { attribute: true },
      orderBy: { sortOrder: 'asc' },
    });
    ex.__specValues = await this.prisma.productAttributeValue.findMany({ where: { productId: ex.id } });
    return ex;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // PLAN — one product (all of its CSV lines) -> validated create/update payload. Never writes.
  // ---------------------------------------------------------------------------------------------------------------
  async planGroup(
    lines: CsvLine[],
    lk: Lookups,
    claims: Claims,
    opts: { attempts?: number } = {},
  ): Promise<Plan> {
    const errors: string[] = [];
    const first = lines[0].cells;
    const parentSku = normalizeSku(first.productSku);
    const plan: Plan = {
      errors,
      action: null,
      existingId: null,
      productSku: parentSku,
      productName: null,
      dto: null,
      changed: false,
      permissions: [],
      stats: emptyStats(),
    };

    // ---- 1. product-level columns: all lines must agree --------------------------------------------------------
    const pv: Record<string, Cell> = {};
    for (const col of PRODUCT_LEVEL_COLUMNS) {
      const distinct = new Map<string, Cell>();
      for (const { cells } of lines) {
        const c = readCell(cells[col]);
        if (c === undefined) continue;
        distinct.set(c === null ? CLEAR_TOKEN : c.toLowerCase(), c);
      }
      if (distinct.size > 1) {
        errors.push(
          `"${col}" has conflicting values across the rows of this product (${[...distinct.values()]
            .map((v) => (v === null ? CLEAR_TOKEN : `"${v}"`))
            .join(' vs ')}) — all rows of one product must agree`,
        );
      }
      pv[col] = distinct.size ? [...distinct.values()][0] : undefined;
    }
    for (const { line, cells } of lines) {
      for (const col of RETIRED_COLUMNS) {
        if (readCell(cells[col])) {
          errors.push(
            `Row ${line}: the "${col}" column is no longer supported (it is now a dynamic attribute) — edit it in the product form`,
          );
        }
      }
    }

    const name = pv.name;
    if (name === null) errors.push('"name" cannot be cleared');
    else if (typeof name === 'string' && name.length > 255) errors.push('"name" is longer than 255 characters');
    plan.productName = typeof name === 'string' ? name : null;

    // ---- 2. references -----------------------------------------------------------------------------------------
    const categoryId = this.resolveCategory(pv, lk, errors);
    const brandId = this.resolveBrand(pv, lk, errors);
    const storeIds = this.resolveStores(pv, lk, errors);
    const sizeChartId = this.resolveSizeChart(pv, lk, errors);

    const flags: Record<string, boolean | undefined> = {};
    for (const f of FLAG_COLUMNS) {
      const c = pv[f];
      if (c === undefined) continue;
      if (c === null) {
        errors.push(`"${f}" cannot be cleared`);
        continue;
      }
      const b = parseBool(c);
      if (b === undefined) errors.push(`"${f}" must be true or false (got "${c}")`);
      else flags[f] = b;
    }

    // hasWarranty / warrantyMonths (independent columns, exactly like the product form's two fields)
    let hasWarranty: boolean | undefined;
    if (pv.hasWarranty === null) errors.push('"hasWarranty" cannot be cleared');
    else if (pv.hasWarranty !== undefined) {
      const b = parseBool(pv.hasWarranty);
      if (b === undefined) errors.push(`"hasWarranty" must be true or false (got "${pv.hasWarranty}")`);
      else hasWarranty = b;
    }
    let warrantyMonths: number | null | undefined;
    if (pv.warrantyMonths === null) warrantyMonths = null;
    else if (pv.warrantyMonths !== undefined) {
      const n = parseCount(pv.warrantyMonths);
      if (n === undefined || n < 1) errors.push(`"warrantyMonths" must be a whole number of at least 1 (got "${pv.warrantyMonths}") — use ${CLEAR_TOKEN} to remove it`);
      else warrantyMonths = n;
    }
    // SEO: tags, canonical override (metaImage is a hosted URL, validated by url() below)
    let metaTags: string[] | undefined;
    if (pv.metaTags === null) metaTags = [];
    else if (typeof pv.metaTags === 'string') {
      metaTags = Array.from(new Set(splitEscaped(pv.metaTags, ';|')));
      if (metaTags.length > MAX_META_TAGS) {
        errors.push(`"metaTags" has ${metaTags.length} tags (maximum ${MAX_META_TAGS})`);
        metaTags = undefined;
      }
    }
    let canonicalUrl: Cell = pv.canonicalUrl;
    if (typeof canonicalUrl === 'string') {
      if (canonicalUrl.length > MAX_CANONICAL_CHARS) {
        errors.push(`"canonicalUrl" is longer than ${MAX_CANONICAL_CHARS} characters`);
        canonicalUrl = undefined;
      } else if (!HTTP_URL_PATTERN.test(canonicalUrl)) {
        errors.push('"canonicalUrl" must be a full http(s) URL');
        canonicalUrl = undefined;
      }
    }

    const url = (col: string, c: Cell): Cell => {
      if (c && !isHttpUrl(c)) {
        errors.push(`"${col}" must be a full http(s) URL`);
        return undefined;
      }
      return c;
    };
    const thumbnail = url('thumbnailUrl', pv.thumbnailUrl);
    const videoUrl = url('videoUrl', pv.videoUrl);
    const metaImage = url('metaImageUrl', pv.metaImageUrl);
    let gallery: string[] | undefined;
    if (pv.galleryUrls === null) {
      errors.push('"galleryUrls" cannot be cleared by CSV (the product update API only replaces a gallery)');
    } else if (pv.galleryUrls) {
      gallery = splitList(pv.galleryUrls);
      if (gallery.length > MAX_GALLERY) errors.push(`"galleryUrls" has ${gallery.length} images (maximum ${MAX_GALLERY})`);
      for (const g of gallery) if (!isHttpUrl(g)) errors.push(`"galleryUrls" contains an invalid URL: "${g}"`);
      gallery = Array.from(new Set(gallery));
    }

    // ---- 3. variation-level rows -------------------------------------------------------------------------------
    const vrows = lines.map((l) => this.parseVariationRow(l, errors));

    // ---- 4. productId / parent SKU -> create or update ---------------------------------------------------------
    const idsSeen = new Set<string>();
    const skusSeen = new Map<string, string>();
    for (const { line, cells } of lines) {
      const idc = readCell(cells.productId);
      if (idc === null) errors.push(`Row ${line}: "productId" cannot be cleared`);
      else if (idc) idsSeen.add(idc);
      const sk = normalizeSku(cells.productSku);
      if (sk) skusSeen.set(sk.toLowerCase(), sk);
    }
    if (idsSeen.size > 1) errors.push(`The rows of one product carry different productId values (${[...idsSeen].join(', ')})`);
    if (skusSeen.size > 1) errors.push(`The rows of one product carry different productSku values (${[...skusSeen.values()].join(', ')})`);
    const productId = idsSeen.size === 1 ? [...idsSeen][0] : null;

    let existing: any = null;
    if (errors.length === 0 && productId) {
      existing = await this.loadExisting(productId);
      if (!existing) {
        errors.push(`Product id "${productId}" does not exist. A productId never creates a product — remove it (and use productSku) to create a new one`);
      } else if (parentSku && !eqi(existing.sku, parentSku)) {
        errors.push(`productSku "${parentSku}" does not match the SKU of this product (${existing.sku ? `"${existing.sku}"` : 'none'}). A SKU cannot be changed by CSV`);
      }
    } else if (errors.length === 0 && parentSku) {
      const [prods, varHits] = await Promise.all([
        this.prisma.product.findMany({ where: skuWhere([parentSku]), select: { id: true, name: true } }),
        this.prisma.productVariation.findMany({ where: skuWhere([parentSku]), select: { id: true } }),
      ]);
      if (prods.length > 1) {
        errors.push(
          `Parent SKU "${parentSku}" is ambiguous: it matches ${prods.length} existing products that differ only by letter case — fix the duplicates first`,
        );
      } else if (varHits.length > 0) {
        errors.push(
          `"${parentSku}" is already used as a variation SKU. Parent and variation SKUs must be different identifiers`,
        );
      } else if (prods.length === 1) {
        existing = await this.loadExisting(prods[0].id);
        if (!existing) errors.push(`Product for SKU "${parentSku}" disappeared while planning — try again`);
      }
    }
    if (existing && claims.productIds.has(existing.id)) {
      errors.push('Another product in this file already updates this same product (it is matched through a different productId / productSku) — keep one set of rows per product');
    }
    if (!existing && errors.length === 0 && name === undefined) errors.push('Missing required field "name" (needed to create a product)');
    plan.action = existing ? 'UPDATE' : 'CREATE';
    plan.existingId = existing?.id ?? null;

    // ---- 4b. variationAttributes -> real attribute / option ids -------------------------------------------------
    const allowAttr = new Set<string>();
    const allowOpt = new Set<string>();
    for (const v of existing?.variations ?? []) {
      for (const av of v.attributeValues ?? []) {
        allowAttr.add(av.attributeId);
        if (av.optionId) allowOpt.add(av.optionId);
      }
    }
    const attrErrorsBefore = errors.length;
    for (const r of vrows) {
      if (!r.attrPairs) continue;
      const res = resolveVariationAttributes(r.attrPairs, lk.attributes, { attributeIds: allowAttr, optionIds: allowOpt });
      res.errors.forEach((m) => errors.push(`Row ${r.line}: ${m}`));
      r.attrs = res.values;
      r.attrKey = res.combinationKey;
    }
    if (errors.length === attrErrorsBefore) {
      const withAttrs = vrows.filter((r) => r.attrs && r.attrs.length > 0);
      const sig = (r: VarRow) => r.attrs!.map((v) => v.attributeId).sort().join('|');
      if (new Set(withAttrs.map(sig)).size > 1) errors.push('Every variation of a product must set the same attribute names in "variationAttributes"');
      const firstByKey = new Map<string, VarRow>();
      for (const r of withAttrs) {
        const prev = r.attrKey ? firstByKey.get(r.attrKey) : undefined;
        if (prev) errors.push(`Row ${r.line}: has the same variationAttributes combination as row ${prev.line} — each combination can exist only once`);
        else if (r.attrKey) firstByKey.set(r.attrKey, r);
      }
    }

    // ---- 4c. specAttributes -> real attribute / option ids (undefined = blank cell = keep what the product has) ------
    let specEntries: ResolvedSpec[] | undefined;
    if (pv.specAttributes === null) specEntries = [];
    else if (typeof pv.specAttributes === 'string') {
      const parsed = parseSpecPairs(pv.specAttributes);
      parsed.errors.forEach((m) => errors.push(m));
      const attached = new Set<string>((existing?.__links ?? []).map((l: any) => l.attributeId as string));
      const usedOptions = new Set<string>(allowOpt);
      for (const v of existing?.__specValues ?? []) if (v.optionId) usedOptions.add(v.optionId);
      const res = resolveSpecAttributes(parsed.pairs, lk.specAttributes, { attributeIds: attached, optionIds: usedOptions });
      res.errors.forEach((m) => errors.push(m));
      specEntries = res.entries;
    }

    // ---- 5. variation SKUs: file-level and database-level -----------------------------------------------------
    try {
      assertRequestSkusConsistent(parentSku, vrows.map((r) => ({ sku: r.sku })));
    } catch (e: any) {
      errors.push(e?.message ?? 'SKU conflict');
    }
    const vskus = Array.from(new Set(vrows.map((r) => r.sku).filter((s): s is string => !!s)));
    for (const s of vskus) {
      const k = s.toLowerCase();
      if (claims.variationSkus.has(k)) {
        errors.push(`Variation SKU "${s}" is also used by another product in this file`);
      } else if (claims.parentSkus.has(k)) {
        errors.push(`Variation SKU "${s}" is also used as a parent productSku in this file — parent and variation SKUs must be different identifiers`);
      }
    }
    const matchedByRow = new Map<VarRow, any>(); // CSV row -> existing variation
    for (const r of vrows) {
      if (!r.id) continue;
      const ev = existing?.variations.find((v: any) => v.id === r.id);
      if (!existing) errors.push(`Row ${r.line}: variationId only updates a variation of an existing product — remove it to create a new variation`);
      else if (!ev) errors.push(`Row ${r.line}: variation id "${r.id}" does not belong to this product`);
      else if (r.sku && !eqi(ev.sku, r.sku)) {
        errors.push(`Row ${r.line}: variationSku "${r.sku}" does not match the SKU of that variation (${ev.sku ? `"${ev.sku}"` : 'none'}). A SKU cannot be changed by CSV`);
      } else matchedByRow.set(r, ev);
    }
    if (vskus.length > 0 && errors.length === 0) {
      const [vHits, pHits] = await Promise.all([
        this.prisma.productVariation.findMany({ where: skuWhere(vskus), select: { id: true, sku: true, productId: true } }),
        this.prisma.product.findMany({ where: skuWhere(vskus), select: { id: true, sku: true, name: true } }),
      ]);
      for (const r of vrows) {
        if (!r.sku || matchedByRow.has(r)) continue;
        const vh = vHits.filter((h: any) => eqi(h.sku, r.sku));
        const ph = pHits.filter((h: any) => eqi(h.sku, r.sku));
        if (ph.length > 0) {
          errors.push(`Row ${r.line}: variation SKU "${r.sku}" is already used as the parent SKU of product "${ph[0].name}"`);
        } else if (vh.length > 1) {
          errors.push(`Row ${r.line}: variation SKU "${r.sku}" is ambiguous — it matches ${vh.length} existing variations that differ only by letter case`);
        } else if (vh.length === 1) {
          if (existing && vh[0].productId === existing.id) {
            matchedByRow.set(r, existing.variations.find((v: any) => v.id === vh[0].id));
          } else {
            errors.push(`Row ${r.line}: variation SKU "${r.sku}" is already used by a variation of another product`);
          }
        }
      }
    }

    // ---- 6. build payloads -------------------------------------------------------------------------------------
    if (errors.length > 0) return plan;

    const p = {
      name, categoryId, brandId, storeIds, flags, thumbnail, videoUrl, gallery, pv,
      sizeChartId, hasWarranty, warrantyMonths, metaTags, metaImage, canonicalUrl, specEntries,
    };
    if (existing) this.buildUpdate(plan, existing, vrows, matchedByRow, p, claims, errors);
    else await this.buildCreate(plan, vrows, p, claims, errors, opts.attempts ?? 0);
    if (errors.length > 0) return plan;

    // ---- 7. final database checks (read-only; the write repeats them atomically) --------------------------------
    try {
      await assertSkusAvailable(
        this.prisma as unknown as SkuDb,
        {
          productId: existing?.id ?? null,
          productSku: existing ? undefined : parentSku,
          variations: (plan.dto.variations ?? []).map((v: any) => ({ id: v.id ?? null, sku: v.sku })),
        },
        { lock: false },
      );
    } catch (e: any) {
      errors.push(e?.message || 'SKU conflict');
    }
    const touchesRelations = !existing || plan.dto.categoryId !== undefined || plan.dto.brandId !== undefined || plan.dto.storeIds !== undefined;
    if (errors.length === 0 && touchesRelations) {
      try {
        await this.storeRelations.assertProductFitsStores(
          {
            categoryId: plan.dto.categoryId !== undefined ? plan.dto.categoryId || null : existing?.categoryId ?? null,
            brandId: plan.dto.brandId !== undefined ? plan.dto.brandId || null : existing?.brandId ?? null,
          },
          Array.isArray(plan.dto.storeIds) ? plan.dto.storeIds : (existing?.stores ?? []).map((s: any) => s.storeId),
        );
      } catch (e: any) {
        errors.push(e?.message || 'Category/brand is not available in the selected shop');
      }
    }

    plan.permissions = [
      existing ? 'products.update' : 'products.create',
      ...requiredFlagPermissions(flags as any),
    ];
    if (errors.length === 0 && existing && !plan.changed) plan.dto = null;
    if (errors.length === 0) {
      if (existing) claims.productIds.add(existing.id);
      for (const v of vskus) claims.variationSkus.add(v.toLowerCase());
      if (plan.dto?.slug) claims.slugs.add(String(plan.dto.slug).toLowerCase());
    }
    return plan;
  }

  // ---- reference resolution -------------------------------------------------------------------------------------
  private resolveCategory(pv: Record<string, Cell>, lk: Lookups, errors: string[]): string | null | undefined {
    const id = pv.categoryId;
    const nm = pv.categoryName !== undefined ? pv.categoryName : pv.category;
    const sl = pv.categorySlug;
    const provided = [id, nm, sl].filter((c) => c !== undefined);
    if (provided.length === 0) return undefined;
    if (provided.some((c) => c === null)) {
      if (provided.every((c) => c === null)) return null;
      errors.push(`Category: ${CLEAR_TOKEN} cannot be combined with a value`);
      return undefined;
    }
    if (id) {
      if (lk.categories.some((c) => c.id === id)) return id;
      errors.push(`Category id "${id}" does not exist`);
      return undefined;
    }
    const n = nm?.toLowerCase();
    const s = sl?.toLowerCase();
    const matches = lk.categories.filter(
      (c) => (n && c.name.trim().toLowerCase() === n) || (s && c.slug.trim().toLowerCase() === s),
    );
    if (matches.length === 1) return matches[0].id;
    errors.push(`Category "${nm || sl}" was not found, or matches more than one category — use categoryId instead`);
    return undefined;
  }

  private resolveBrand(pv: Record<string, Cell>, lk: Lookups, errors: string[]): string | null | undefined {
    const id = pv.brandId;
    const nm = pv.brandName;
    const provided = [id, nm].filter((c) => c !== undefined);
    if (provided.length === 0) return undefined;
    if (provided.some((c) => c === null)) {
      if (provided.every((c) => c === null)) return null;
      errors.push(`Brand: ${CLEAR_TOKEN} cannot be combined with a value`);
      return undefined;
    }
    if (id) {
      if (lk.brands.some((b) => b.id === id)) return id;
      errors.push(`Brand id "${id}" does not exist`);
      return undefined;
    }
    const matches = lk.brands.filter((b) => b.name.trim().toLowerCase() === nm!.toLowerCase());
    if (matches.length === 1) return matches[0].id;
    errors.push(`Brand "${nm}" was not found, or matches more than one brand — use brandId instead`);
    return undefined;
  }

  private resolveSizeChart(pv: Record<string, Cell>, lk: Lookups, errors: string[]): string | null | undefined {
    const id = pv.sizeChartId;
    const nm = pv.sizeChartTitle;
    const provided = [id, nm].filter((c) => c !== undefined);
    if (provided.length === 0) return undefined;
    if (provided.some((c) => c === null)) {
      if (provided.every((c) => c === null)) return null;
      errors.push(`Size chart: ${CLEAR_TOKEN} cannot be combined with a value`);
      return undefined;
    }
    if (id) {
      if (lk.sizeCharts.some((c) => c.id === id)) return id;
      errors.push(`Size chart id "${id}" does not exist`);
      return undefined;
    }
    const matches = lk.sizeCharts.filter((c) => c.title.trim().toLowerCase() === nm!.toLowerCase());
    if (matches.length === 1) return matches[0].id;
    errors.push(`Size chart "${nm}" was not found, or matches more than one size chart — use sizeChartId instead`);
    return undefined;
  }

  private resolveStores(pv: Record<string, Cell>, lk: Lookups, errors: string[]): string[] | undefined {
    const ids = pv.storeIds;
    const names = pv.storeNames;
    const provided = [ids, names].filter((c) => c !== undefined);
    if (provided.length === 0) return undefined;
    if (provided.some((c) => c === null)) {
      if (provided.every((c) => c === null)) return [];
      errors.push(`Shops: ${CLEAR_TOKEN} cannot be combined with a value`);
      return undefined;
    }
    const out = new Set<string>();
    for (const id of splitList(ids)) {
      if (lk.stores.some((s) => s.id === id)) out.add(id);
      else errors.push(`Shop id "${id}" does not exist`);
    }
    for (const n of splitList(names)) {
      const m = lk.stores.filter((s) => s.name.trim().toLowerCase() === n.toLowerCase());
      if (m.length === 1) out.add(m[0].id);
      else errors.push(`Shop "${n}" was not found, or matches more than one shop — use storeIds instead`);
    }
    return [...out];
  }

  // ---- one CSV line's variation-level cells ----------------------------------------------------------------------
  private parseVariationRow(l: CsvLine, errors: string[]): VarRow {
    const c = l.cells;
    const e = (msg: string) => errors.push(`Row ${l.line}: ${msg}`);
    const r: VarRow = { line: l.line, id: null, sku: null, touched: VARIATION_COLUMNS.some((k) => readCell(c[k]) !== undefined) };

    const vid = readCell(c.variationId);
    if (vid === null) e('"variationId" cannot be cleared');
    else if (vid !== undefined) r.id = vid;
    const av = readCell(c.variationAttributes);
    if (av === null) e('"variationAttributes" cannot be cleared by CSV');
    else if (av !== undefined) {
      const parsed = parseAttributePairs(av);
      parsed.errors.forEach(e);
      r.attrPairs = parsed.pairs;
    }

    const sku = readCell(c.variationSku);
    if (sku === null) e('"variationSku" cannot be cleared by CSV');
    else if (sku !== undefined) {
      const n = normalizeSku(sku);
      if (n && n.length > 255) e('"variationSku" is longer than 255 characters');
      else r.sku = n;
    }

    const money = (col: string, allowClear: boolean): number | null | undefined => {
      const v = readCell(c[col]);
      if (v === undefined) return undefined;
      if (v === null) {
        if (!allowClear) e(`"${col}" cannot be cleared`);
        return allowClear ? null : undefined;
      }
      const n = parseWholePrice(v);
      if (n === undefined) {
        e(`Invalid "${col}" ("${v}") — use a whole, non-negative number (no decimals; prices are never rounded)`);
        return undefined;
      }
      return n;
    };
    const price = money('price', false);
    if (price !== undefined && price !== null) r.price = price;
    const sale = money('salePrice', true);
    if (sale === 0) e('"salePrice" must be greater than 0 (use [clear] to remove the sale price)');
    else if (sale !== undefined) r.salePrice = sale;
    const purchase = money('purchasePrice', true);
    if (purchase !== undefined) r.purchasePrice = purchase;

    const dt = readCell(c.discountType);
    if (dt === null) e('"discountType" cannot be cleared (use NONE)');
    else if (dt !== undefined) {
      const up = dt.toUpperCase();
      if (up === 'NONE' || up === 'PERCENTAGE' || up === 'FLAT') r.discountType = up;
      else e(`"discountType" must be NONE, PERCENTAGE or FLAT (got "${dt}")`);
    }
    const dv = readCell(c.discountValue);
    if (dv === null) e('"discountValue" cannot be cleared (use 0)');
    else if (dv !== undefined) {
      const n = parseMoney(dv);
      if (n === undefined) e(`Invalid "discountValue" ("${dv}")`);
      else if ((r.discountType ?? readCell(c.discountType)?.toString().toUpperCase()) === 'PERCENTAGE' && n > 100) {
        e('"discountValue" cannot exceed 100 for a PERCENTAGE discount');
      } else r.discountValue = n;
    }

    const wt = readCell(c.weight);
    if (wt === null) r.weight = null;
    else if (wt !== undefined) {
      const n = parseDecimal(wt);
      if (n === undefined || n === 0) e(`Invalid "weight" ("${wt}") — must be a number greater than 0 (or [clear])`);
      else r.weight = n;
    }
    const im = readCell(c.variationImageUrl);
    if (im === null) r.image = null; // rejected for an UPDATE in buildUpdate (the update API cannot clear it)
    else if (im !== undefined) {
      if (!isHttpUrl(im)) e('"variationImageUrl" must be a full http(s) URL');
      else r.image = im;
    }
    return r;
  }

  // ---- CREATE ----------------------------------------------------------------------------------------------------
  private async buildCreate(
    plan: Plan,
    vrows: VarRow[],
    p: any,
    claims: Claims,
    errors: string[],
    attempts: number,
  ) {
    const { name, pv } = p;
    vrows.forEach((r) => {
      if (r.price === undefined) errors.push(`Row ${r.line}: Invalid or missing "price"`);
    });
    const anyAttrs = vrows.some((r) => r.attrs && r.attrs.length > 0);
    if (anyAttrs) {
      for (const r of vrows) {
        if (!r.attrs || r.attrs.length === 0) errors.push(`Row ${r.line}: set "variationAttributes" — every variation of a new product must set them when one does`);
      }
    }
    const specEntries: ResolvedSpec[] = p.specEntries ?? [];
    if (specEntries.length > 0 && !anyAttrs && vrows.length > 1) {
      errors.push('A product with several variations needs "variationAttributes" when "specAttributes" is set (without a variation attribute a product can only have one variation)');
    }

    // slug: explicit column wins and must be free; otherwise generated from the name (first free "-N" suffix).
    const explicit = typeof pv.slug === 'string' ? pv.slug : null;
    if (pv.slug === null) errors.push('"slug" cannot be cleared');
    const base = explicit ?? slugify(String(name ?? ''), { lower: true, strict: true });
    if (!base) {
      errors.push('A slug could not be generated from the name — add a "slug" column value');
      return;
    }
    const candidates = explicit ? [base] : [base, ...Array.from({ length: 50 }, (_, i) => `${base}-${i + 2}`)];
    const taken = new Set(
      (await this.prisma.product.findMany({ where: { slug: { in: candidates } }, select: { slug: true } })).map((x: any) => x.slug.toLowerCase()),
    );
    const isTaken = (s: string) => taken.has(s.toLowerCase()) || claims.slugs.has(s.toLowerCase());
    // A retried CREATE with no parent SKU cannot be recognised afterwards: if its slug exists now, the previous
    // attempt may have committed. Refuse rather than create a duplicate.
    if (!plan.productSku && attempts > 0 && isTaken(base)) {
      errors.push(
        `A product with the slug "${base}" already exists — it may have been created by the previous attempt. Check the product list; add a productSku to make imports repeatable`,
      );
      return;
    }
    const slug = candidates.find((s) => !isTaken(s));
    if (!slug) {
      errors.push(explicit ? `Slug "${explicit}" is already used by another product` : 'No free slug could be generated — set a unique "slug"');
      return;
    }
    if (errors.length > 0) return;

    plan.dto = {
      name,
      slug,
      sku: plan.productSku ?? undefined,
      categoryId: p.categoryId || undefined,
      brandId: p.brandId || undefined,
      storeIds: p.storeIds ?? [],
      shortDescription: typeof pv.shortDescription === 'string' ? pv.shortDescription : undefined,
      longDescription: typeof pv.longDescription === 'string' ? pv.longDescription : undefined,
      isActive: p.flags.isActive ?? true,
      isPublished: p.flags.isPublished ?? true,
      isFeatured: p.flags.isFeatured ?? false,
      isNew: p.flags.isNew ?? false,
      isBestSelling: p.flags.isBestSelling ?? false,
      thumbnail: p.thumbnail || undefined,
      gallery: p.gallery ?? [],
      videoUrl: p.videoUrl || undefined,
      metaTitle: typeof pv.metaTitle === 'string' ? pv.metaTitle : undefined,
      metaDescription: typeof pv.metaDescription === 'string' ? pv.metaDescription : undefined,
      metaTags: p.metaTags ?? [],
      metaImage: p.metaImage || undefined,
      canonicalUrl: typeof p.canonicalUrl === 'string' ? p.canonicalUrl : undefined,
      sizeChartId: p.sizeChartId || undefined,
      hasWarranty: p.hasWarranty ?? false,
      warrantyMonths: p.warrantyMonths ?? undefined,
      ...(anyAttrs || specEntries.length > 0
        ? {
            attributes: [
              ...(anyAttrs ? vrows[0].attrs!.map((v, i) => ({ attributeId: v.attributeId, sortOrder: i })) : []),
              ...specEntries.map((e, i) => ({
                attributeId: e.attributeId,
                sortOrder: (anyAttrs ? vrows[0].attrs!.length : 0) + i,
                ...(e.optionIds ? { optionIds: e.optionIds } : { value: e.value }),
              })),
            ],
          }
        : {}),
      variations: vrows.map((r) => ({
        sku: r.sku ?? undefined,
        price: r.price,
        salePrice: r.salePrice ?? undefined,
        purchasePrice: r.purchasePrice ?? undefined,
        discountType: r.discountType ?? 'NONE',
        discountValue: r.discountValue ?? 0,
        // The CSV never sets a quantity. ProductsService.create() still adds this variation's inventory row, with quantity 0
        // and no ledger movement; the real quantity is set in Inventory afterwards.
        stock: 0,
        weight: r.weight ?? undefined,
        image: r.image || undefined,
        ...(anyAttrs ? { attributeValues: r.attrs!.map(toVariationInput) } : {}),
      })),
    };
    plan.stats.newVariations = vrows.length;
    plan.changed = true;
  }

  // ---- UPDATE (existing product found by parent SKU) -------------------------------------------------------------
  private buildUpdate(
    plan: Plan,
    ex: any,
    vrows: VarRow[],
    matchedByRow: Map<VarRow, any>,
    p: any,
    claims: Claims,
    errors: string[],
  ) {
    const { name, pv } = p;
    const dto: any = {};
    let changed = false;
    const set = (key: string, value: any, current: any) => {
      if (value === undefined) return;
      const same = Array.isArray(value)
        ? Array.isArray(current) && value.length === current.length && value.every((x: any, i: number) => x === current[i])
        : value === current;
      if (!same) {
        dto[key] = value;
        changed = true;
      }
    };

    if (typeof name === 'string') set('name', name, ex.name);
    if (pv.slug === null) errors.push('"slug" cannot be cleared');
    else if (typeof pv.slug === 'string' && pv.slug.toLowerCase() !== String(ex.slug).toLowerCase()) {
      if (claims.slugs.has(pv.slug.toLowerCase())) errors.push(`Slug "${pv.slug}" is also used by another product in this file`);
      else {
        dto.slug = pv.slug;
        changed = true;
      }
    }
    set('shortDescription', pv.shortDescription === null ? '' : pv.shortDescription, ex.shortDescription ?? '');
    set('longDescription', pv.longDescription === null ? '' : pv.longDescription, ex.longDescription ?? '');
    set('categoryId', p.categoryId === null ? '' : p.categoryId, ex.categoryId ?? '');
    set('brandId', p.brandId === null ? '' : p.brandId, ex.brandId ?? '');
    if (p.storeIds !== undefined) {
      const cur = (ex.stores ?? []).map((s: any) => s.storeId).sort();
      const next = [...p.storeIds].sort();
      if (cur.length !== next.length || cur.some((x: string, i: number) => x !== next[i])) {
        dto.storeIds = p.storeIds;
        changed = true;
      }
    }
    // thumbnail "" clears (update() stores NULL for it)
    if (pv.thumbnailUrl === null) set('thumbnail', '', ex.thumbnail ?? '');
    else set('thumbnail', p.thumbnail || undefined, ex.thumbnail ?? '');
    if (p.gallery) set('gallery', p.gallery, ex.gallery ?? []);
    if (pv.videoUrl === null) set('videoUrl', '', ex.videoUrl ?? '');
    else set('videoUrl', p.videoUrl || undefined, ex.videoUrl ?? '');
    for (const f of ['metaTitle', 'metaDescription'] as const) {
      if (pv[f] === null) set(f, null, ex[f] ?? null);
      else if (typeof pv[f] === 'string') set(f, pv[f], ex[f] ?? null);
    }
    for (const f of FLAG_COLUMNS) set(f, p.flags[f], ex[f]);
    // PHASE 12A-FIX: the remaining product CRUD fields. null = clear; undefined = blank cell = leave as it is.
    set('sizeChartId', p.sizeChartId, ex.sizeChartId ?? null);
    set('hasWarranty', p.hasWarranty, ex.hasWarranty);
    set('warrantyMonths', p.warrantyMonths, ex.warrantyMonths ?? null);
    set('metaTags', p.metaTags, ex.metaTags ?? []);
    // metaImage '' clears (update() stores NULL for it); an http(s) URL replaces it
    if (pv.metaImageUrl === null) set('metaImage', '', ex.metaImage ?? '');
    else set('metaImage', p.metaImage || undefined, ex.metaImage ?? '');
    if (pv.canonicalUrl === null) set('canonicalUrl', null, ex.canonicalUrl ?? null);
    else if (typeof p.canonicalUrl === 'string') set('canonicalUrl', p.canonicalUrl, ex.canonicalUrl ?? null);

    // specification attributes: the cell REPLACES them, so only a real difference is sent
    const desiredSpec: ResolvedSpec[] | undefined = p.specEntries;
    let specChanged = false;
    if (desiredSpec !== undefined) {
      const cur = existingSpecSignatures(ex.__specValues);
      const next = new Map(desiredSpec.map((e) => [e.attributeId, e.signature] as const));
      specChanged = cur.size !== next.size || [...next].some(([id, sig]) => cur.get(id) !== sig);
    }
    const attributesPayload = (): any[] => {
      const links: any[] = ex.__links ?? [];
      const spec: any[] = ex.__specValues ?? [];
      const wanted = specChanged && desiredSpec ? new Map(desiredSpec.map((e) => [e.attributeId, e] as const)) : null;
      const out: any[] = [];
      for (const l of links) {
        const base: any = { attributeId: l.attributeId, sortOrder: l.sortOrder };
        if (l.attribute?.usage === 'VARIATION') {
          out.push(base);
          continue;
        }
        if (wanted) {
          const d = wanted.get(l.attributeId);
          if (d) out.push(d.optionIds ? { ...base, optionIds: d.optionIds } : { ...base, value: d.value });
          else if (!spec.some((x: any) => x.attributeId === l.attributeId)) out.push(base); // linked without a value: keep the link
          continue; // a listed-away attribute loses its link and values: the cell REPLACES them
        }
        const vals = spec.filter((x: any) => x.attributeId === l.attributeId);
        const optionIds = vals.filter((x: any) => x.optionId).map((x: any) => x.optionId);
        if (optionIds.length > 0) out.push({ ...base, optionIds });
        else out.push({ ...base, value: vals.find((x: any) => !x.optionId)?.value ?? null });
      }
      if (wanted) {
        let n = links.length;
        for (const d of desiredSpec!) {
          if (links.some((l: any) => l.attributeId === d.attributeId)) continue;
          out.push({ attributeId: d.attributeId, sortOrder: n++, ...(d.optionIds ? { optionIds: d.optionIds } : { value: d.value }) });
        }
      }
      return out;
    };

    // ---- variations ----
    const touchedRows = vrows.filter((r) => r.touched);
    if (touchedRows.length > 0) {
      if (touchedRows.some((r) => r.image === null)) {
        errors.push('"variationImageUrl" cannot be cleared by CSV on an existing product (the update API cannot clear it)');
      }
      const links: any[] = ex.__links ?? [];
      const hasAttrs = (ex.__variationAttrs ?? 0) > 0;
      const existingAttrIds = links.filter((l) => l.attribute?.usage === 'VARIATION').map((l) => l.attributeId as string);
      if (!hasAttrs && touchedRows.some((r) => r.attrs && r.attrs.length > 0)) {
        errors.push('This product has no variation attributes, and CSV cannot add them — set them in the product form first');
      }
      if (hasAttrs) {
        const want = [...existingAttrIds].sort().join('|');
        for (const r of touchedRows) {
          if (r.attrs && r.attrs.length > 0 && r.attrs.map((v) => v.attributeId).sort().join('|') !== want) {
            errors.push(`Row ${r.line}: "variationAttributes" must set exactly the attributes this product uses (${links.filter((l) => l.attribute?.usage === 'VARIATION').map((l) => l.attribute.name).join(', ')})`);
          }
        }
      }
      const matched = new Map<string, VarRow>(); // existing variation id -> CSV row
      const added: VarRow[] = [];
      for (const r of touchedRows) {
        let ev = matchedByRow.get(r);
        // identity by attribute combination when the row carries no id / SKU
        if (!ev && !r.sku && r.attrKey) ev = ex.variations.find((v: any) => v.combinationKey === r.attrKey);
        if (!ev && !r.sku) {
          if (ex.variations.length === 1 && vrows.length === 1 && !hasAttrs) ev = ex.variations[0];
          else if (ex.variations.length > 0) {
            errors.push(`Row ${r.line}: this product already has variations — add a "variationId" or "variationSku" (or the "variationAttributes" combination) to say which one to update, or a new "variationSku" to add one`);
            continue;
          }
        }
        if (ev) {
          if (matched.has(ev.id)) errors.push(`Row ${r.line}: updates the same variation as row ${matched.get(ev.id)!.line}`);
          else matched.set(ev.id, r);
          if (hasAttrs && r.attrs && r.attrs.length > 0) {
            for (const v of r.attrs) {
              const cur = (ev.attributeValues ?? []).find((x: any) => x.attributeId === v.attributeId);
              if (!cur || cur.valueKey !== v.valueKey) {
                errors.push(`Row ${r.line}: the attribute values of an existing variation cannot be changed by CSV (set "${v.attributeName}" in the product form)`);
                break;
              }
            }
          }
        } else {
          if (r.price === undefined) errors.push(`Row ${r.line}: Invalid or missing "price" for a new variation`);
          if (hasAttrs) {
            if (!r.attrs || r.attrs.length === 0) errors.push(`Row ${r.line}: this product uses variation attributes, so a new variation needs "variationAttributes"`);
            else {
              const clash = ex.variations.find((v: any) => v.combinationKey && v.combinationKey === r.attrKey);
              if (clash) errors.push(`Row ${r.line}: the "variationAttributes" combination already exists on variation "${clash.sku ?? clash.id}" — use its variationSku to update it`);
            }
          }
          added.push(r);
        }
      }
      if (errors.length === 0) {
        let variationsChanged = added.length > 0;
        const stats = emptyStats();
        stats.newVariations = added.length;
        const out: any[] = ex.variations.map((ev: any) => {
          const r = matched.get(ev.id);
          const v: any = {
            id: ev.id, // the SKU key is left out on purpose: an absent key keeps the saved SKU
            price: r?.price ?? Number(ev.price),
            purchasePrice: r?.purchasePrice !== undefined ? r.purchasePrice : num(ev.purchasePrice),
            discountType: r?.discountType ?? ev.discountType,
            discountValue: r?.discountValue ?? Number(ev.discountValue),
            salePrice: r?.salePrice !== undefined ? r.salePrice : num(ev.salePrice),
            weight: r?.weight !== undefined ? r.weight : ev.weight ?? null,
            ...((r?.image || ev.image) && { image: r?.image || ev.image }),
            // NO stock key: an absent key leaves the existing inventory quantity untouched and writes no ledger movement
            // (update() only ensures an inventory row exists — a missing one is created with quantity 0).
          };
          if (hasAttrs) {
            v.attributeValues = (ev.attributeValues ?? []).map((av: any) =>
              av.optionId
                ? { attributeId: av.attributeId, optionId: av.optionId }
                : { attributeId: av.attributeId, value: freeInputFor({ inputType: av.attribute?.inputType } as any, String(av.customValue ?? '')) },
            );
          }
          if (r) {
            const diff =
              v.price !== Number(ev.price) ||
              v.purchasePrice !== num(ev.purchasePrice) ||
              v.discountType !== ev.discountType ||
              v.discountValue !== Number(ev.discountValue) ||
              v.salePrice !== num(ev.salePrice) ||
              v.weight !== (ev.weight ?? null) ||
              (r.image && r.image !== ev.image);
            if (diff) {
              variationsChanged = true;
              stats.updatedVariations++;
            } else stats.unchangedVariations++;
          }
          return v;
        });
        for (const r of added) {
          out.push({
            sku: r.sku ?? undefined,
            price: r.price,
            purchasePrice: r.purchasePrice ?? undefined,
            discountType: r.discountType ?? 'NONE',
            discountValue: r.discountValue ?? 0,
            salePrice: r.salePrice ?? undefined,
            weight: r.weight ?? undefined,
            image: r.image || undefined,
            stock: 0, // update() creates this NEW variation's inventory row with quantity 0 (no ledger movement); Inventory owns the quantity
            ...(hasAttrs ? { attributeValues: r.attrs!.map(toVariationInput) } : {}),
          });
        }
        plan.stats = stats;
        if (variationsChanged) {
          if (specChanged && !hasAttrs && out.length > 1) {
            errors.push('This product has several variations but no variation attributes, so "specAttributes" cannot be changed in the same import as its variations (change them in two separate files, or use the product form)');
          }
          dto.variations = out;
          // The update API replaces the whole attribute selection, so send back exactly what the product has now.
          if (hasAttrs || specChanged) dto.attributes = attributesPayload();
          changed = true;
        }
      }
    }
    // a specification-only change (no variation rows changed) still has to send the whole attribute selection
    if (specChanged) {
      if (dto.attributes === undefined) dto.attributes = attributesPayload();
      changed = true;
    }
    plan.dto = dto;
    plan.changed = changed;
  }

  // ===============================================================================================================
  // PREVIEW — validate everything, write nothing to the catalogue, persist the plan as a PREVIEWED batch
  // ===============================================================================================================
  async preview(file: { buffer: Buffer; originalname?: string; mimetype?: string; size?: number } | undefined, actorId: string) {
    await this.assertImportPermission(actorId);
    let buffer: Buffer;
    try {
      buffer = assertCsvUpload(file);
    } catch (err) {
      throw new BadRequestException(err instanceof CsvInputError ? err.message : 'The uploaded file could not be read.');
    }
    const { lines, header } = this.parseCsv(buffer);
    // A file needs at least one way to identify a product. Every other column is optional: "price" is required per row
    // where a variation is created, and optional when an existing product / variation is updated.
    if (!['name', 'productSku', 'productId'].some((c) => header.includes(c))) {
      throw new BadRequestException('The file has no "name", "productSku" or "productId" column. Download the template for the expected header.');
    }
    if (lines.length === 0) throw new BadRequestException('The uploaded file has no data rows.');
    if (lines.length > IMPORT_MAX_LINES) {
      throw new BadRequestException(`This file has ${lines.length} rows — please split it into batches of ${IMPORT_MAX_LINES} or fewer.`);
    }
    const unknown = header.filter((h) => h && !SUPPORTED_COLUMNS.has(h));
    const warnings: string[] = unknown.length
      ? [`Ignored unsupported column(s): ${unknown.join(', ')}. Their values were NOT imported.`]
      : [];
    const ignored = IGNORED_COLUMNS.filter((c) => header.includes(c));
    for (const c of ignored) {
      const n = lines.filter((l) => (l.cells[c] ?? '').trim() !== '').length;
      if (n > 0) {
        warnings.push(`The "${c}" column was ignored (${n} row${n === 1 ? '' : 's'} had a value). Stock is managed in Inventory; an import never changes an existing quantity or writes a stock movement. A newly created variation only gets a zero-quantity inventory row from the normal product save.`);
      }
    }

    const fileHash = createHash('sha256').update(buffer).digest('hex');
    const previous = await this.prisma.productImportBatch.findFirst({
      where: { fileHash, status: { in: ['COMPLETED', 'COMPLETED_WITH_ERRORS'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true },
    });
    if (previous) {
      warnings.push(
        `This exact file was already imported on ${previous.createdAt.toISOString().slice(0, 10)}. Importing it again only re-applies the same values (existing SKUs are updated, never duplicated).`,
      );
    }

    const groups = ProductImportService.groupLines(lines);
    const lk = await this.loadLookups();
    const claims: Claims = { parentSkus: this.parentSkusOf(groups), variationSkus: new Set(), slugs: new Set(), productIds: new Set() };
    const permCache = new Map<string, boolean>();

    const rows: any[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      let plan: Plan;
      try {
        plan = await this.planGroup(g, lk, claims);
      } catch (err) {
        this.logger.error(`product-import preview: ${err instanceof Error ? err.name : 'error'}`);
        plan = { errors: ['Could not validate this product (internal error)'], action: null, existingId: null, productSku: normalizeSku(g[0].cells.productSku), productName: null, dto: null, changed: false, permissions: [], stats: emptyStats() };
      }
      if (plan.errors.length === 0) {
        const missing = await this.missingPermissions(actorId, plan.permissions, permCache);
        if (missing.length) plan.errors.push(`You do not have permission for this row (${missing.join(', ')})`);
      }
      const status =
        plan.errors.length > 0 ? 'INVALID' : plan.action === 'UPDATE' && !plan.changed ? 'SKIPPED' : 'VALID';
      rows.push({
        groupIndex: i,
        lines: g.map((l) => l.line),
        productSku: clip(plan.productSku, 255),
        productName: clip(plan.productName, 255),
        action: plan.action,
        status,
        errors: plan.errors.length ? plan.errors : undefined,
        raw: g,
        productId: plan.existingId ?? undefined,
        stats: plan.errors.length === 0 ? plan.stats : undefined,
        processedAt: status === 'SKIPPED' ? new Date() : undefined,
      });
    }

    const count = (st: string) => rows.filter((r) => r.status === st).length;
    const sum = (key: 'newVariations' | 'updatedVariations' | 'unchangedVariations', pred: (r: any) => boolean) =>
      rows.filter(pred).reduce((n, r) => n + (r.stats?.[key] ?? 0), 0);
    const live = (r: any) => r.status === 'VALID' || r.status === 'SKIPPED';
    const summary = {
      newProducts: rows.filter((r) => r.status === 'VALID' && r.action === 'CREATE').length,
      updatedProducts: rows.filter((r) => r.status === 'VALID' && r.action === 'UPDATE').length,
      unchangedProducts: count('SKIPPED'),
      invalidProducts: count('INVALID'),
      newVariations: sum('newVariations', live),
      updatedVariations: sum('updatedVariations', live),
      unchangedVariations: sum('unchangedVariations', live),
      // rows rejected because of a SKU problem (duplicate, already used, ambiguous, mismatch)
      skuConflicts: rows.filter((r) => r.status === 'INVALID' && (r.errors ?? []).some((m: string) => /sku/i.test(m))).length,
    };
    const batch = await this.prisma.$transaction(async (tx) => {
      const b = await tx.productImportBatch.create({
        data: {
          fileName: safeFileName(file?.originalname),
          fileHash,
          fileSize: buffer.length,
          summary,
          totalLines: lines.length,
          totalProducts: groups.length,
          validRows: count('VALID'),
          invalidRows: count('INVALID'),
          skippedRows: count('SKIPPED'),
          warnings: warnings.length ? warnings : undefined,
          createdById: actorId,
        },
      });
      for (let i = 0; i < rows.length; i += 100) {
        await tx.productImportRow.createMany({ data: rows.slice(i, i + 100).map((r) => ({ ...r, batchId: b.id })) });
      }
      return b;
    });
    return this.getBatch(batch.id, true);
  }

  // ===============================================================================================================
  // READ — history, one batch, rows
  // ===============================================================================================================
  private readonly rowSelect = {
    id: true, groupIndex: true, lines: true, productSku: true, productName: true, action: true, status: true,
    errors: true, productId: true, attempts: true, processedAt: true, stats: true,
  } as const;

  async listBatches(page: number, limit: number) {
    const take = Math.min(Math.max(limit || 20, 1), 100);
    const skip = (Math.max(page || 1, 1) - 1) * take;
    const [items, total] = await Promise.all([
      this.prisma.productImportBatch.findMany({ orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.productImportBatch.count(),
    ]);
    return { items, total, page: Math.max(page || 1, 1), limit: take };
  }

  async getBatch(id: string, withRows = false) {
    const batch = await this.prisma.productImportBatch.findUnique({ where: { id } });
    if (!batch) throw new NotFoundException('Import not found');
    if (!withRows) return batch;
    const rows = await this.prisma.productImportRow.findMany({
      where: { batchId: id },
      orderBy: { groupIndex: 'asc' },
      select: this.rowSelect,
    });
    return { ...batch, rows };
  }

  async getRows(id: string, q: { status?: string; page: number; limit: number }) {
    const take = Math.min(Math.max(q.limit || 50, 1), 200);
    const skip = (Math.max(q.page || 1, 1) - 1) * take;
    const where: any = { batchId: id };
    if (q.status) where.status = q.status;
    const [items, total] = await Promise.all([
      this.prisma.productImportRow.findMany({ where, orderBy: { groupIndex: 'asc' }, skip, take, select: this.rowSelect }),
      this.prisma.productImportRow.count({ where }),
    ]);
    return { items, total, page: Math.max(q.page || 1, 1), limit: take };
  }

  async discard(id: string) {
    const { count } = await this.prisma.productImportBatch.updateMany({
      where: { id, status: 'PREVIEWED' },
      data: { status: 'CANCELLED' },
    });
    if (count === 0) {
      await this.getBatch(id); // 404 when unknown
      throw new ConflictException('Only an unconfirmed preview can be discarded.');
    }
    return this.getBatch(id);
  }

  /** Invalid + failed rows, in the template layout plus an `importError` column — fix and upload again. */
  async failedCsv(id: string) {
    const batch = await this.getBatch(id);
    const rows = await this.prisma.productImportRow.findMany({
      where: { batchId: id, status: { in: ['INVALID', 'FAILED'] } },
      orderBy: { groupIndex: 'asc' },
      select: { raw: true, errors: true },
    });
    const extra: string[] = [];
    const out: Record<string, unknown>[] = [];
    for (const r of rows) {
      const msg = Array.isArray(r.errors) ? (r.errors as string[]).join(' | ') : '';
      for (const l of (r.raw as unknown as CsvLine[]) ?? []) {
        for (const k of Object.keys(l.cells)) {
          if (!(TEMPLATE_COLUMNS as readonly string[]).includes(k) && k !== 'importError' && !extra.includes(k)) extra.push(k);
        }
        out.push({ ...l.cells, importError: msg });
      }
    }
    const header = [...TEMPLATE_COLUMNS, ...extra, 'importError'];
    const base = batch.fileName.replace(/\.csv$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'products';
    return { fileName: `${base}-failed-rows.csv`, csv: toCsv(header, out, true), count: rows.length };
  }

  /**
   * Error report: one line per validation / import error — spreadsheet row number, the identifier of that row (variation
   * SKU, product SKU / id or name) and the exact message. Covers invalid rows and rows that failed while importing.
   */
  async errorReportCsv(id: string) {
    const batch = await this.getBatch(id);
    const rows = await this.prisma.productImportRow.findMany({
      where: { batchId: id, status: { in: ['INVALID', 'FAILED'] } },
      orderBy: { groupIndex: 'asc' },
      select: { raw: true, errors: true, status: true },
    });
    const out: Record<string, unknown>[] = [];
    for (const r of rows) {
      const lines = ((r.raw as unknown as CsvLine[]) ?? []) as CsvLine[];
      const msgs = Array.isArray(r.errors) ? (r.errors as string[]) : [];
      for (const m of msgs.length ? msgs : ['Unknown error']) {
        const hit = /^Row (\d+): ([\s\S]*)$/.exec(m);
        const line = hit ? lines.find((l) => l.line === Number(hit[1])) ?? lines[0] : lines[0];
        const c = line?.cells ?? {};
        out.push({
          row: hit ? Number(hit[1]) : line?.line ?? '',
          identifier: c.variationSku || c.variationId || c.productSku || c.productId || c.name || '',
          productSku: c.productSku ?? '',
          variationSku: c.variationSku ?? '',
          productName: c.name ?? '',
          stage: r.status === 'FAILED' ? 'import' : 'validation',
          error: hit ? hit[2] : m,
        });
      }
    }
    out.sort((a, b) => Number(a.row) - Number(b.row));
    const base = batch.fileName.replace(/\.csv$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'products';
    return {
      fileName: `${base}-error-report.csv`,
      csv: toCsv(['row', 'identifier', 'productSku', 'variationSku', 'productName', 'stage', 'error'], out, true),
      count: out.length,
    };
  }

  // ===============================================================================================================
  // CONFIRM / RETRY
  // ===============================================================================================================
  async confirm(id: string, actorId: string) {
    await this.assertImportPermission(actorId);
    const target = await this.getBatch(id); // 404 when unknown
    // The same file being imported by another confirmation right now would only race the same SKUs: refuse it.
    const running = await this.prisma.productImportBatch.findFirst({
      where: { fileHash: target.fileHash, id: { not: id }, status: { in: ['PROCESSING'] } },
      select: { id: true },
    });
    if (running) {
      throw new ConflictException('The same file is already being imported. Wait for it to finish, then open the import history.');
    }
    const now = new Date();
    const claimed = await this.prisma.productImportBatch.updateMany({
      where: { id, status: 'PREVIEWED' },
      data: { status: 'PROCESSING', lockedAt: now, confirmedAt: now },
    });
    if (claimed.count === 0) {
      await this.getBatch(id);
      throw new ConflictException('This import was already confirmed or discarded. Open the import history to see its result.');
    }
    return this.run(id, actorId, ['VALID'], false, now);
  }

  async retryFailed(id: string, actorId: string) {
    await this.assertImportPermission(actorId);
    const batch = await this.getBatch(id);
    // 11DM-FIX: rows a crashed run never reached are still VALID. Once the batch has been confirmed they are as
    // retryable as FAILED / stranded PROCESSING rows. A PREVIEWED batch is not confirmed yet, so its VALID rows do not count.
    const retryable: any[] = batch.status === 'PREVIEWED' ? ['FAILED', 'PROCESSING'] : [...RETRY_STATUSES];
    const failed = await this.prisma.productImportRow.count({
      where: { batchId: id, status: { in: retryable } },
    });
    if (failed === 0) {
      throw new BadRequestException(
        'There are no failed or unprocessed rows to retry. Rows that failed validation must be fixed in the file and uploaded again.',
      );
    }
    const now = new Date();
    const claimed = await this.prisma.productImportBatch.updateMany({
      where: {
        id,
        OR: [
          { status: 'COMPLETED_WITH_ERRORS' },
          { status: 'PROCESSING', lockedAt: { lt: new Date(now.getTime() - LEASE_MS) } },
        ],
      },
      data: { status: 'PROCESSING', lockedAt: now },
    });
    if (claimed.count === 0) throw new ConflictException('This import is still running or has nothing to retry.');
    return this.run(id, actorId, [...RETRY_STATUSES], true, now);
  }

  /**
   * `lease` is the lockedAt value THIS request wrote when it claimed the batch (11DM-FIX). Every heartbeat moves it and
   * only succeeds while the stored value is still exactly ours; if another request took an expired lease over, this one
   * stops and never settles the batch. Everything that can fail (including the setup reads) sits inside the try so the
   * batch is always settled (or its lease expires and a retry can take it over).
   */
  private async run(batchId: string, actorId: string, statuses: string[], retry: boolean, lease: Date) {
    let lost = false;
    let sinceFlush = 0;
    try {
      const all = await this.prisma.productImportRow.findMany({
        where: { batchId },
        orderBy: { groupIndex: 'asc' },
        select: { id: true, status: true, raw: true, attempts: true, action: true },
      });
      const groups = all.map((r: any) => r.raw as unknown as CsvLine[]);
      const claims: Claims = { parentSkus: this.parentSkusOf(groups), variationSkus: new Set(), slugs: new Set(), productIds: new Set() };
      const lk = await this.loadLookups();
      const permCache = new Map<string, boolean>();

      for (const row of all as any[]) {
        if (!statuses.includes(row.status)) continue;
        // Exact lease ownership before every row: a request whose lease was taken over stops here.
        const next = new Date();
        const beat = await this.prisma.productImportBatch.updateMany({
          where: { id: batchId, lockedAt: lease },
          data: { lockedAt: next },
        });
        if (beat.count === 0) {
          lost = true;
          break;
        }
        lease = next;
        // Atomic per-row claim: two concurrent runs can never both process the same row.
        const claim = await this.prisma.productImportRow.updateMany({
          where: { id: row.id, status: { in: statuses as any[] } },
          data: { status: 'PROCESSING', attempts: { increment: 1 } },
        });
        if (claim.count === 0) continue;

        let outcome: RowOutcome;
        try {
          outcome = await this.executeRow(row, lk, claims, actorId, permCache, retry);
        } catch (err) {
          outcome = { status: 'FAILED', errors: [this.safeMessage(err)] };
        }
        await this.prisma.productImportRow.update({
          where: { id: row.id },
          data: {
            status: outcome.status,
            errors: outcome.errors?.length ? outcome.errors : Prisma.DbNull,
            productId: outcome.productId ?? undefined,
            processedAt: new Date(),
          },
        });
        // Every IMPORT_BATCH_SIZE products the batch counters are written, so progress is visible and a crash loses little.
        if (++sinceFlush >= IMPORT_BATCH_SIZE) {
          sinceFlush = 0;
          await this.flushProgress(batchId, lease);
        }
      }
    } finally {
      // only the lease owner settles the batch; a request that lost the lease must not clear the new owner's lock
      if (!lost) await this.finalize(batchId, lease);
    }
    return this.getBatch(batchId, true);
  }

  private async executeRow(
    row: { id: string; raw: unknown; attempts: number; action: string | null },
    lk: Lookups,
    claims: Claims,
    actorId: string,
    permCache: Map<string, boolean>,
    retry: boolean,
  ): Promise<RowOutcome> {
    const lines = row.raw as unknown as CsvLine[];
    // Re-plan against the LIVE database: the preview may be minutes old.
    const plan = await this.planGroup(lines, lk, claims, { attempts: row.attempts });
    if (plan.errors.length > 0) return { status: 'FAILED', errors: plan.errors };
    const missing = await this.missingPermissions(actorId, plan.permissions, permCache);
    if (missing.length) return { status: 'FAILED', errors: [`You do not have permission for this row (${missing.join(', ')})`] };

    if (plan.action !== row.action) {
      // A CREATE that now finds its SKU in the database may only be recovered as an UPDATE when this exact import row
      // is PROVEN to have created that product (Product.importRowId === this row's id, written by create() itself).
      // Anything else — a product another admin created after the preview, or one made by a different row/import —
      // is never touched.
      const owned =
        retry && row.action === 'CREATE' && plan.action === 'UPDATE' && !!plan.existingId
          ? await this.prisma.product.findUnique({ where: { id: plan.existingId }, select: { importRowId: true } })
          : null;
      if (!owned || owned.importRowId !== row.id) {
        const independent = row.action === 'CREATE' && plan.action === 'UPDATE';
        return {
          status: 'FAILED',
          errors: [
            independent
              ? `A product with SKU "${plan.productSku}" already exists and this import cannot prove it created it (it may have been added by someone else after the preview). It was NOT changed. Review that product, then upload the file again to preview it.`
              : `This row changed since the preview (it was going to ${String(row.action).toLowerCase()} a product, it would now ${String(plan.action).toLowerCase()} one). Upload the file again to preview it.`,
          ],
        };
      }
    }
    if (plan.action === 'UPDATE') {
      if (!plan.changed) return { status: 'SKIPPED', productId: plan.existingId! };
      await this.productsService.update(plan.existingId!, plan.dto);
      return { status: 'UPDATED', productId: plan.existingId! };
    }
    // importRowId lets a later retry prove that THIS row created the product even if the reply to create() was lost.
    const res: any = await this.productsService.create({ ...plan.dto, importRowId: row.id });
    return { status: 'CREATED', productId: res?.data?.id };
  }

  private async flushProgress(batchId: string, lease: Date) {
    try {
      const grouped = await this.prisma.productImportRow.groupBy({ by: ['status'], where: { batchId }, _count: { _all: true } });
      const n = (st: string) => grouped.find((g: any) => g.status === st)?._count._all ?? 0;
      await this.prisma.productImportBatch.updateMany({
        where: { id: batchId, lockedAt: lease },
        data: { createdRows: n('CREATED'), updatedRows: n('UPDATED'), skippedRows: n('SKIPPED'), failedRows: n('FAILED') },
      });
    } catch {
      /* progress is informational only; the final settle below is authoritative */
    }
  }

  private async finalize(batchId: string, lease: Date) {
    const grouped = await this.prisma.productImportRow.groupBy({
      by: ['status'],
      where: { batchId },
      _count: { _all: true },
    });
    const n = (st: string) => grouped.find((g: any) => g.status === st)?._count._all ?? 0;
    const failed = n('FAILED') + n('PROCESSING'); // a row stranded in PROCESSING is retryable, so it counts as failed
    const invalid = n('INVALID');
    const valid = n('VALID'); // never reached by this run (crash / stopped early): unresolved, retryable
    const done: any[] = await this.prisma.productImportRow.findMany({
      where: { batchId, status: { in: ['CREATED', 'UPDATED'] } },
      select: { status: true, stats: true },
    });
    const vsum = (key: string, st?: string) =>
      done.filter((r) => !st || r.status === st).reduce((t, r) => t + (Number(r.stats?.[key]) || 0), 0);
    const summary = {
      newProducts: n('CREATED'),
      updatedProducts: n('UPDATED'),
      unchangedProducts: n('SKIPPED'),
      failedProducts: failed,
      invalidProducts: invalid,
      unprocessedProducts: valid,
      newVariations: vsum('newVariations'),
      updatedVariations: vsum('updatedVariations'),
      unchangedVariations: vsum('unchangedVariations'),
    };
    const settled = await this.prisma.productImportBatch.updateMany({
      where: { id: batchId, lockedAt: lease },
      data: {
        summary,
        // 11DM-FIX: COMPLETED only when nothing is left unresolved
        status: failed + invalid + valid > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED',
        validRows: valid,
        invalidRows: invalid,
        createdRows: n('CREATED'),
        updatedRows: n('UPDATED'),
        skippedRows: n('SKIPPED'),
        failedRows: failed,
        lockedAt: null,
        completedAt: new Date(),
      },
    });
    if (settled.count === 0) {
      this.logger.warn(`product-import ${batchId}: lease was taken over; the new owner settles the batch`);
    }
  }

  /** Reasons shown to the admin: validation/conflict text only — never stack traces, SQL or internals. */
  private safeMessage(err: unknown): string {
    if (err instanceof HttpException) {
      const r: any = err.getResponse();
      const m = typeof r === 'string' ? r : r?.message;
      return Array.isArray(m) ? m.join('; ') : String(m ?? err.message);
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return `Duplicate value for ${(err.meta?.target as string[])?.join?.(', ') || 'a unique field'}`;
    }
    this.logger.error(`product-import row failed: ${err instanceof Error ? err.name : 'error'}`);
    return 'Unexpected error while saving this product';
  }
}
