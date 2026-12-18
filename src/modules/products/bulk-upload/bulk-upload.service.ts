import { checkWholePrice } from '../../../common/utils/integer-price.util';
import { Injectable, BadRequestException } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import slugify from 'slugify';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { ProductsService } from '../products.service';
import { StoreRelationsService } from '../../stores/store-relations.service';
import {
  SkuDb,
  assertSkusAvailable,
  normalizeSku,
} from '../product-sku.util';

// PHASE 11A — columns this importer understands. Anything else in the header is
// reported back in `warnings` (never silently dropped). colorName / sizeName /
// unitName are recognised only so they can be rejected with a clear message
// (they became dynamic attributes; see the per-row check below).
const SUPPORTED_COLUMNS = new Set([
  'name', 'price', 'categoryId', 'categoryName', 'category', 'categorySlug',
  'productSku', 'variationSku', 'slug', 'shortDescription', 'longDescription',
  'salePrice', 'stock', 'colorName', 'sizeName', 'unitName', 'weight',
  'thumbnailUrl', 'variationImageUrl', 'isActive', 'isFeatured',
  'brandId', 'brandName', 'storeIds', 'storeNames',
]);

// Product-level columns: every row of one product (same productSku) must agree.
// A later row may leave one blank, but never contradict the first row — the
// importer previously used the first row only and silently ignored the rest.
const PRODUCT_LEVEL_COLUMNS = [
  'name', 'slug', 'categoryId', 'categoryName', 'category', 'categorySlug',
  'brandId', 'brandName', 'storeIds', 'storeNames', 'shortDescription',
  'longDescription', 'thumbnailUrl', 'isActive', 'isFeatured',
] as const;

const splitList = (raw?: string): string[] =>
  (raw ?? '')
    .split(/[;|]/)
    .map((t) => t.trim())
    .filter(Boolean);

// BULK UPLOAD (see latest audit, "Task 2"). Deliberate scope, documented
// here rather than in scattered comments:
//
// - CSV ONLY for this pass. Excel (.xlsx) parsing needs a binary-format
//   library and adds real complexity (styles, multiple sheets, formula
//   cells) this task said not to invent without a safe, simple path — CSV
//   is exportable from every spreadsheet tool and is a standard, minimal
//   dependency (`csv-parse`) to support. If Excel is genuinely required
//   later, converting a parsed worksheet into the same RawRow[] shape this
//   file already works with is a bounded follow-up, not a rewrite.
// - Images are referenced by URL (e.g. an existing Cloudinary URL copied
//   from Media Center), never uploaded as part of the bulk file.
//   ProductsService.create() already accepts a plain string URL for
//   thumbnail/gallery/variation image with zero changes needed (see its
//   existing `typeof dto.thumbnail === 'string'` fallback) — reusing that
//   is what "do not introduce a second image-storage system" means here.
// - EVERY product write goes through the real
//   ProductsService.create(dto) — the exact same method, DTO validation,
//   transaction, sanitization, and pricing/stock rules the single-product
//   admin form uses. This file's only job is: parse the file, group rows
//   into one CreateProductDto-shaped object per product, resolve the
//   human-readable columns (category names) to the IDs
//   `create()` already knows how to consume, and report row-level results.
//   It is NOT a second product-creation system.
@Injectable()
export class BulkUploadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly storeRelations: StoreRelationsService,
  ) {}

  private parseCsv(buffer: Buffer): {
    rows: Record<string, string>[];
    header: string[];
  } {
    let header: string[] = [];
    try {
      const rows = parse(buffer, {
        columns: (h: string[]) => {
          header = h.map((x) => x.trim());
          return header;
        },
        skip_empty_lines: true,
        trim: true,
        bom: true,
      }) as Record<string, string>[];
      return { rows, header };
    } catch (err: any) {
      throw new BadRequestException(
        `Could not parse the file as CSV: ${err.message}`,
      );
    }
  }

  async process(buffer: Buffer, dryRun: boolean) {
    const { rows, header } = this.parseCsv(buffer);
    const unknownColumns = header.filter(
      (h) => h && !SUPPORTED_COLUMNS.has(h),
    );
    const warnings: string[] = unknownColumns.length
      ? [
          `Ignored unsupported column(s): ${unknownColumns.join(', ')}. Their values were NOT imported.`,
        ]
      : [];
    if (rows.length === 0) {
      throw new BadRequestException('The uploaded file has no data rows.');
    }
    if (rows.length > 500) {
      // Bounded, not arbitrary: each accepted row triggers its own
      // ProductsService.create() call (its own transaction) — an unbounded
      // file turns one request into an unbounded number of DB
      // transactions with no way to report partial progress back to the
      // client mid-request. 500 is a generous single-batch ceiling for a
      // synchronous request/response upload; a queued/background importer
      // for larger files is future scope, not something to improvise here.
      throw new BadRequestException(
        `This file has ${rows.length} rows — please split it into batches of 500 or fewer.`,
      );
    }

    // Attach 1-based line numbers (row 1 = the first data row, after the
    // header) for error reporting that actually matches what the admin
    // sees when they open the file in a spreadsheet.
    const numberedRows = rows.map((row, i) => ({ row, line: i + 2 }));

    // Group into products. A row with a non-empty `productSku` joins any
    // earlier row sharing that same value (multiple variations of one
    // product); a row with no productSku is always its own single-variation
    // product — never silently merged with an unrelated row.
    const groups: { key: string; rows: typeof numberedRows }[] = [];
    const groupIndexBySku = new Map<string, number>();
    for (const entry of numberedRows) {
      // case-insensitive: "ABC" and "abc" are the same parent identifier
      const sku = normalizeSku(entry.row.productSku)?.toLowerCase();
      if (sku) {
        const existingIndex = groupIndexBySku.get(sku);
        if (existingIndex !== undefined) {
          groups[existingIndex].rows.push(entry);
          continue;
        }
        groupIndexBySku.set(sku, groups.length);
      }
      groups.push({ key: sku || `__row_${entry.line}`, rows: [entry] });
    }

    // Pre-load lookup tables once, not per-row/per-group — the whole point
    // of this section is avoiding an N+1 query pattern across up to 500
    // rows' worth of category/color/size/unit references.
    const categories = await this.prisma.category.findMany({
      select: { id: true, name: true, slug: true },
    });
    const brands = await this.prisma.brand.findMany({
      select: { id: true, name: true },
    });
    const stores = await this.prisma.store.findMany({
      select: { id: true, name: true },
    });

    // Brand: id wins, else a unique case-insensitive name match (same
    // convention as categories). `undefined` = not provided at all.
    const resolveBrand = (
      row: Record<string, string>,
    ): { id?: string; error?: string } => {
      const id = row.brandId?.trim();
      const name = row.brandName?.trim();
      if (!id && !name) return {};
      if (id) {
        return brands.some((b) => b.id === id)
          ? { id }
          : { error: `Brand id "${id}" does not exist` };
      }
      const matches = brands.filter(
        (b) => b.name.trim().toLowerCase() === name!.toLowerCase(),
      );
      return matches.length === 1
        ? { id: matches[0].id }
        : { error: `Brand "${name}" was not found, or matches more than one brand — use brandId instead` };
    };

    // Shops/platforms: `storeIds` and/or `storeNames`, separated by ";" or "|".
    // Every entry must resolve; a product keeps ONE sku across all of them.
    const resolveStores = (
      row: Record<string, string>,
    ): { ids: string[]; errors: string[] } => {
      const ids = new Set<string>();
      const errors: string[] = [];
      for (const id of splitList(row.storeIds)) {
        if (stores.some((st) => st.id === id)) ids.add(id);
        else errors.push(`Shop id "${id}" does not exist`);
      }
      for (const name of splitList(row.storeNames)) {
        const matches = stores.filter(
          (st) => st.name.trim().toLowerCase() === name.toLowerCase(),
        );
        if (matches.length === 1) ids.add(matches[0].id);
        else errors.push(`Shop "${name}" was not found, or matches more than one shop — use storeIds instead`);
      }
      return { ids: [...ids], errors };
    };

    // SKU rule (product-sku.util.ts): parent and variation SKUs are separate
    // identifiers and may never collide anywhere in the file.
    const parentSkusInFile = new Set(
      rows
        .map((r) => normalizeSku(r.productSku)?.toLowerCase())
        .filter((x): x is string => !!x),
    );

    const resolveCategoryId = (row: Record<string, string>): string | null => {
      const id = row.categoryId?.trim();
      if (id) return categories.some((c) => c.id === id) ? id : null;
      const name = (row.categoryName || row.category)?.trim().toLowerCase();
      const slug = row.categorySlug?.trim().toLowerCase();
      if (!name && !slug) return undefined as unknown as null; // not provided at all
      const matches = categories.filter(
        (c) =>
          (name && c.name.trim().toLowerCase() === name) ||
          (slug && c.slug.trim().toLowerCase() === slug),
      );
      return matches.length === 1 ? matches[0].id : null;
    };

    const results: {
      rows: number[];
      productName: string;
      status: 'ok' | 'error';
      message?: string;
      productId?: string;
    }[] = [];

    let created = 0;
    let failed = 0;
    // Tracks slugs already claimed *within this batch* — the sequential
    // for-loop below means a real (non-dry-run) create() for group 1 is
    // already committed to the DB before group 2's uniqueness check runs,
    // so the DB check alone is sufficient there. In dry-run mode nothing is
    // ever written, so two rows that would generate the same slug (e.g.
    // identical product names with no productSku) would otherwise both
    // report "ok" independently — this set makes the dry-run preview
    // accurate to what actually happens on a real run.
    const slugsClaimedThisBatch = new Set<string>();
    // Same reasoning as slugsClaimedThisBatch, for variation SKUs — a
    // duplicate across two different product groups in the same file
    // wouldn't be caught by the DB-only check in dry-run mode, and in a
    // real run would only be caught by group N+1's check after group N
    // already committed (still correct, but silently the "wrong" one of
    // the two would win rather than both being reported).
    const variationSkusClaimedThisBatch = new Set<string>();

    for (const group of groups) {
      const lineNumbers = group.rows.map((r) => r.line);
      const first = group.rows[0].row;
      const productName = first.name?.trim();

      // --- Row/group-level validation (before ever touching create()) ---
      const errors: string[] = [];

      if (!productName) errors.push('Missing required field "name"');

      const categoryProvided =
        !!first.categoryId?.trim() ||
        !!first.categoryName?.trim() ||
        !!first.category?.trim() ||
        !!first.categorySlug?.trim();
      const categoryId = categoryProvided ? resolveCategoryId(first) : undefined;
      if (categoryProvided && !categoryId) {
        errors.push(
          first.categoryId
            ? `Category id "${first.categoryId}" does not exist`
            : `Category "${first.categoryName || first.category || first.categorySlug}" was not found, or matches more than one category — use categoryId instead`,
        );
      }

      const brand = resolveBrand(first);
      if (brand.error) errors.push(brand.error);
      const storeResolution = resolveStores(first);
      errors.push(...storeResolution.errors);

      // Later rows of the same product must not contradict the first row.
      for (const { row, line } of group.rows.slice(1)) {
        for (const col of PRODUCT_LEVEL_COLUMNS) {
          const a = (row[col] ?? '').trim();
          const b = (first[col] ?? '').trim();
          if (a && a.toLowerCase() !== b.toLowerCase()) {
            errors.push(
              `Row ${line}: "${col}" differs from the first row of this product ("${a}" vs "${b}") — all rows of one product must agree`,
            );
          }
        }
      }

      const groupParentSku = normalizeSku(first.productSku);
      const groupVariationSkus = new Set<string>();

      const variationDtos: any[] = [];
      for (const { row, line } of group.rows) {
        const rowErrors: string[] = [];

        const priceCheck = checkWholePrice(row.price);
        const price = priceCheck.ok ? priceCheck.value : NaN;
        if (!priceCheck.ok) {
          rowErrors.push(
            row.price === undefined || row.price === ''
              ? 'Invalid or missing "price"'
              : `Invalid "price" (${priceCheck.reason})`,
          );
        }
        let salePrice: number | undefined;
        if (row.salePrice !== undefined && row.salePrice !== '') {
          const saleCheck = checkWholePrice(row.salePrice);
          if (!saleCheck.ok) {
            rowErrors.push(`Invalid "salePrice" (${saleCheck.reason})`);
          } else {
            salePrice = saleCheck.value;
          }
        }
        const stock = row.stock !== undefined && row.stock !== '' ? Number(row.stock) : 0;
        if (Number.isNaN(stock) || stock < 0) {
          rowErrors.push('Invalid "stock" (must be a non-negative number)');
        }
        let weight: number | undefined;
        if (row.weight !== undefined && row.weight !== '') {
          weight = Number(row.weight);
          if (Number.isNaN(weight) || weight < 0) {
            rowErrors.push('Invalid "weight"');
            weight = undefined;
          }
        }

        // PROMPT 3 (dynamic attribute engine): Color / Size / Unit were
        // retired as hardcoded variation fields. Bulk upload is NOT yet
        // attribute-aware (planned: Prompt 3.1), so rather than silently
        // dropping these columns the row is rejected with a clear message.
        for (const [col, label] of [
          ['colorName', 'color'],
          ['sizeName', 'size'],
          ['unitName', 'unit'],
        ] as const) {
          if (row[col]?.trim()) {
            rowErrors.push(
              `The \"${col}\" column is no longer supported (${label} is now a dynamic attribute); bulk upload will support attributes in a later update`,
            );
          }
        }

        const vsku = normalizeSku(row.variationSku);
        if (vsku) {
          const k = vsku.toLowerCase();
          if (
            variationSkusClaimedThisBatch.has(k) ||
            groupVariationSkus.has(k)
          ) {
            rowErrors.push(`Duplicate variation SKU "${vsku}" also used elsewhere in this file`);
          } else if (parentSkusInFile.has(k)) {
            rowErrors.push(
              `Variation SKU "${vsku}" is also used as a parent productSku in this file — parent and variation SKUs must be different identifiers`,
            );
          } else {
            groupVariationSkus.add(k);
          }
        }

        if (rowErrors.length > 0) {
          errors.push(`Row ${line}: ${rowErrors.join('; ')}`);
          continue;
        }

        // PHASE 12A: Inventory owns stock — a CSV never sets a quantity. ProductsService.create() adds a zero-quantity inventory row
        // for each new variation (no ledger movement); the real quantity is set in Inventory.
        const stockNote = 'The "stock" column was ignored: stock is managed in Inventory and a CSV upload never sets a quantity or writes a stock movement (the product save only adds a zero-quantity inventory row for each new variation).';
        if (stock > 0 && !warnings.includes(stockNote)) warnings.push(stockNote);
        variationDtos.push({
          sku: normalizeSku(row.variationSku) ?? undefined,
          price,
          salePrice,
          stock: 0,
          weight,
          image: row.variationImageUrl?.trim() || undefined,
        });
      }

      // Database SKU availability (read-only here; ProductsService.create()
      // repeats it atomically inside its transaction on a real run).
      if (errors.length === 0) {
        try {
          await assertSkusAvailable(
            this.prisma as unknown as SkuDb,
            {
              productId: null,
              productSku: groupParentSku,
              variations: variationDtos.map((v) => ({ sku: v.sku })),
            },
            { lock: false },
          );
        } catch (err: any) {
          errors.push(err?.message || 'SKU conflict');
        }
      }

      // Shop <-> category/brand rules. A real run gets these from create();
      // the dry run must report the same thing without writing.
      if (errors.length === 0 && dryRun) {
        try {
          await this.storeRelations.assertProductFitsStores(
            { categoryId: categoryId || null, brandId: brand.id ?? null },
            storeResolution.ids,
          );
        } catch (err: any) {
          errors.push(err?.message || 'Category/brand is not available in the selected shop');
        }
      }

      if (errors.length === 0) {
        for (const k of groupVariationSkus) variationSkusClaimedThisBatch.add(k);
      }

      if (errors.length > 0) {
        failed += group.rows.length;
        results.push({
          rows: lineNumbers,
          productName: productName || '(missing name)',
          status: 'error',
          message: errors.join(' | '),
        });
        continue;
      }

      // Slug: explicit column wins; otherwise generated from the name and
      // checked for uniqueness the same way the admin create form's own
      // slug field would need to be — never silently reusing an existing
      // slug, which would otherwise surface as an opaque constraint error
      // from create() instead of a clear row-level one.
      let slug = first.slug?.trim() || slugify(productName, { lower: true, strict: true });
      const slugTaken = await this.prisma.product.findUnique({
        where: { slug },
        select: { id: true },
      });
      if (slugTaken || slugsClaimedThisBatch.has(slug)) {
        slug = `${slug}-${Date.now().toString(36)}`;
      }
      slugsClaimedThisBatch.add(slug);

      const dto: any = {
        name: productName,
        slug,
        sku: groupParentSku ?? undefined,
        categoryId: categoryId || undefined,
        brandId: brand.id,
        storeIds: storeResolution.ids,
        shortDescription: first.shortDescription?.trim() || undefined,
        longDescription: first.longDescription?.trim() || undefined,
        isActive:
          first.isActive === undefined || first.isActive === ''
            ? true
            : ['true', '1', 'yes'].includes(first.isActive.trim().toLowerCase()),
        isFeatured: ['true', '1', 'yes'].includes(
          (first.isFeatured || '').trim().toLowerCase(),
        ),
        thumbnail: first.thumbnailUrl?.trim() || undefined,
        variations: variationDtos,
      };

      if (dryRun) {
        results.push({
          rows: lineNumbers,
          productName,
          status: 'ok',
          message: `Would create with ${variationDtos.length} variation(s)`,
        });
        continue;
      }

      try {
        const result = await this.productsService.create(dto);
        created += 1;
        results.push({
          rows: lineNumbers,
          productName,
          status: 'ok',
          // ProductsService.create() returns `{ data: <full product> }`
          // (it internally re-fetches via findOne() before returning — see
          // its own implementation) — not a bare id/string.
          productId: (result as any)?.data?.id,
        });
      } catch (err: any) {
        failed += group.rows.length;
        let message = err?.message || 'Failed to create product';
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          message = `Duplicate value for ${(err.meta?.target as string[])?.join(', ') || 'a unique field'}`;
        }
        results.push({ rows: lineNumbers, productName, status: 'error', message });
      }
    }

    return {
      dryRun,
      totalRows: rows.length,
      totalProducts: groups.length,
      created,
      failed,
      warnings,
      results,
    };
  }
}
