// PHASE 12A — pure helpers for the product CSV export (no database, no Nest).
import { priceCsvText } from '../../../common/utils/integer-price.util';
import { SENSITIVE_EXPORT_COLUMNS, TEMPLATE_COLUMNS, csvRow, escapeListItem } from './product-import.util';
import { SpecLinkLike, SpecValueRow, specAttributesText } from './product-import-specs.util';

/** The export uses exactly the import template columns, so an export can be edited and imported again. */
export function exportHeader(opts: { includePurchasePrice: boolean }): string[] {
  return TEMPLATE_COLUMNS.filter((c) => opts.includePurchasePrice || !(SENSITIVE_EXPORT_COLUMNS as readonly string[]).includes(c));
}

const money = (d: unknown): string => (d === null || d === undefined ? '' : Number(d).toFixed(2));
const priceText = priceCsvText; // MP07: whole prices without ".00"; legacy decimals as stored (see integer-price.util)
const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const bool = (v: unknown): string => (v ? 'true' : 'false');

interface AttrValueLike {
  customValue?: string | null;
  option?: { label?: string | null } | null;
  attribute?: { name?: string | null; sortOrder?: number | null } | null;
}

/** "Color=Black; Size=M" — attribute name = option label (or the free value). Sorted so the text is stable. */
export function variationAttributesText(values: AttrValueLike[] | null | undefined): string {
  return [...(values ?? [])]
    .filter((v) => v.attribute?.name)
    .sort(
      (a, b) =>
        (a.attribute?.sortOrder ?? 0) - (b.attribute?.sortOrder ?? 0) ||
        String(a.attribute?.name).localeCompare(String(b.attribute?.name)),
    )
    .map((v) => `${v.attribute!.name}=${v.option?.label ?? v.customValue ?? ''}`)
    .join('; ');
}

export interface ExportProductLike {
  id: string;
  sku: string | null;
  name: string;
  slug: string;
  shortDescription?: string | null;
  longDescription?: string | null;
  thumbnail?: string | null;
  gallery?: string[] | null;
  videoUrl?: string | null;
  metaTitle?: string | null;
  metaDescription?: string | null;
  metaTags?: string[] | null;
  metaImage?: string | null;
  canonicalUrl?: string | null;
  sizeChartId?: string | null;
  sizeChart?: { title?: string | null } | null;
  hasWarranty?: boolean | null;
  warrantyMonths?: number | null;
  /** product ↔ attribute links (with the definition) and the stored specification values */
  attributes?: SpecLinkLike[];
  attributeValues?: SpecValueRow[];
  isActive: boolean;
  isPublished: boolean;
  isFeatured: boolean;
  isNew: boolean;
  isBestSelling: boolean;
  categoryId?: string | null;
  category?: { name?: string | null; slug?: string | null } | null;
  brandId?: string | null;
  brand?: { name?: string | null } | null;
  stores?: { storeId: string; store?: { name?: string | null } | null }[];
  variations?: {
    id: string;
    sku: string | null;
    price: unknown;
    salePrice?: unknown;
    purchasePrice?: unknown;
    discountType?: string | null;
    discountValue?: unknown;
    weight?: number | null;
    image?: string | null;
    attributeValues?: AttrValueLike[];
  }[];
}

/**
 * One record per variation (product-level columns repeated on every line, exactly what the importer groups on). A
 * product without variations — or an export without variations — yields one record with the variation columns blank.
 * No inventory quantity, internal id of a user, import bookkeeping or secret is ever included. Columns that are not exported
 * on purpose (immutable / system-managed): createdAt/updatedAt, importRowId, rating/review aggregates, the deprecated
 * variation `stock` column and everything under inventory.
 */
export function productToRecords(p: ExportProductLike, opts: { includeVariations: boolean }): Record<string, string>[] {
  const stores = p.stores ?? [];
  const productCols: Record<string, string> = {
    productId: p.id,
    productSku: text(p.sku),
    name: text(p.name),
    categoryId: text(p.categoryId),
    categoryName: text(p.category?.name),
    categorySlug: text(p.category?.slug),
    brandId: text(p.brandId),
    brandName: text(p.brand?.name),
    sizeChartId: text(p.sizeChartId),
    sizeChartTitle: text(p.sizeChart?.title),
    storeIds: stores.map((s) => s.storeId).join(';'),
    storeNames: stores.map((s) => text(s.store?.name)).filter(Boolean).join(';'),
    slug: text(p.slug),
    shortDescription: text(p.shortDescription),
    longDescription: text(p.longDescription),
    hasWarranty: bool(p.hasWarranty),
    warrantyMonths: text(p.warrantyMonths),
    thumbnailUrl: text(p.thumbnail),
    galleryUrls: (p.gallery ?? []).join(';'),
    videoUrl: text(p.videoUrl),
    metaTitle: text(p.metaTitle),
    metaDescription: text(p.metaDescription),
    metaImageUrl: text(p.metaImage),
    metaTags: (p.metaTags ?? []).map(escapeListItem).join(';'),
    canonicalUrl: text(p.canonicalUrl),
    specAttributes: specAttributesText(p.attributes, p.attributeValues),
    isActive: bool(p.isActive),
    isPublished: bool(p.isPublished),
    isFeatured: bool(p.isFeatured),
    isNew: bool(p.isNew),
    isBestSelling: bool(p.isBestSelling),
  };
  const vars = opts.includeVariations ? (p.variations ?? []) : [];
  if (vars.length === 0) return [{ ...productCols }];
  return vars.map((v) => ({
    ...productCols,
    variationId: v.id,
    variationSku: text(v.sku),
    variationAttributes: variationAttributesText(v.attributeValues),
    price: priceText(v.price),
    salePrice: priceText(v.salePrice),
    discountType: text(v.discountType ?? 'NONE'),
    discountValue: money(v.discountValue ?? 0),
    purchasePrice: priceText(v.purchasePrice),
    weight: v.weight === null || v.weight === undefined ? '' : String(v.weight),
    variationImageUrl: text(v.image),
  }));
}

/** Serialises products to CSV text chunks: [BOM + header line, ...record lines]. Every cell is formula-guarded. */
export function exportCsvLines(products: ExportProductLike[], opts: { includePurchasePrice: boolean; includeVariations: boolean }) {
  const header = exportHeader(opts);
  const lines: string[] = [];
  let rows = 0;
  for (const p of products) {
    for (const rec of productToRecords(p, opts)) {
      lines.push(csvRow(header, rec, true));
      rows++;
    }
  }
  return { header, lines, rows };
}

export const exportFileName = (now: Date = new Date()) =>
  `cartstacks-scale-products-export-${now.toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2')}.csv`;
