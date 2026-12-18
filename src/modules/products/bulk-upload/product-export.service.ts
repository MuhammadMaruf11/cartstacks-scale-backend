/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
import { EXCLUDE_HISTORICAL_PLACEHOLDER } from '../historical-placeholder.util';
import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { ProductsService } from '../products.service';
import { EXPORT_MAX_PRODUCTS, EXPORT_MAX_SELECTED_IDS } from './product-import.util';
import { exportCsvLines, exportFileName } from './product-export.util';

export type ExportScope = 'all' | 'selected' | 'filtered';
export interface ExportRequest {
  scope?: ExportScope;
  ids?: unknown;
  filters?: unknown;
  includeVariations?: unknown;
}

/** The product-list filters an export may reuse (same names as GET /products). Anything else is dropped. */
const FILTER_KEYS = [
  'search', 'categoryId', 'storeId', 'storeSlug', 'brandId', 'brandSlug', 'inActiveStore', 'minPrice', 'maxPrice',
  'minSalePrice', 'maxSalePrice', 'isFeatured', 'isBestSelling', 'isNew', 'isActive', 'stockStatus', 'hasCampaign',
  'hasFlashSale', 'hasMultipleVariations', 'createdFrom', 'createdTo', 'updatedFrom', 'updatedTo',
] as const;

const PAGE = 200;

const SELECT = {
  id: true, sku: true, name: true, slug: true, shortDescription: true, longDescription: true, thumbnail: true,
  gallery: true, videoUrl: true, metaTitle: true, metaDescription: true, metaTags: true, metaImage: true, canonicalUrl: true,
  hasWarranty: true, warrantyMonths: true, sizeChartId: true, isActive: true, isPublished: true,
  isFeatured: true, isNew: true, isBestSelling: true, categoryId: true, brandId: true,
  category: { select: { name: true, slug: true } },
  sizeChart: { select: { title: true } },
  // specification attributes (product-level custom attributes) — variation attribute values are read per variation below
  attributes: {
    orderBy: { sortOrder: 'asc' as const },
    select: { sortOrder: true, attribute: { select: { id: true, name: true, usage: true, inputType: true } } },
  },
  attributeValues: { select: { attributeId: true, optionId: true, value: true, option: { select: { label: true } } } },
  brand: { select: { name: true } },
  stores: { select: { storeId: true, store: { select: { name: true } } } },
  variations: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true, sku: true, price: true, salePrice: true, purchasePrice: true, discountType: true, discountValue: true,
      weight: true, image: true,
      attributeValues: {
        select: {
          customValue: true,
          option: { select: { label: true } },
          attribute: { select: { name: true, sortOrder: true } },
        },
      },
    },
  },
} as const;

/**
 * PHASE 12A — product CSV export. Read-only: it never writes. Needs products.export (route guard AND re-checked here)
 * plus products.view, because an export shows exactly what the product list shows. The cost price column is only
 * included for users who may manage prices. Output is the import template layout, so it can be edited and re-imported.
 */
@Injectable()
export class ProductExportService {
  private readonly logger = new Logger(ProductExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly permissions: PermissionsService,
  ) {}

  private cleanFilters(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const k of FILTER_KEYS) {
      const v = (raw as any)[k];
      if (typeof v === 'string' && v.trim() !== '') out[k] = v.trim().slice(0, 200);
      else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
    }
    return out;
  }

  async export(actorId: string, req: ExportRequest) {
    if (!(await this.permissions.userHasPermission(actorId, 'products.export'))) {
      throw new ForbiddenException('You do not have permission to export products.');
    }
    if (!(await this.permissions.userHasPermission(actorId, 'products.view'))) {
      throw new ForbiddenException('You need permission to view products to export them.');
    }
    const scope = req?.scope;
    if (scope !== 'all' && scope !== 'selected' && scope !== 'filtered') {
      throw new BadRequestException('Choose what to export: all products, the selected products, or the current filtered results.');
    }
    const includeVariations = req.includeVariations === undefined ? true : req.includeVariations === true;

    let where: any;
    if (scope === 'all') where = { ...EXCLUDE_HISTORICAL_PLACEHOLDER }; // PHASE 08A: never export the hidden placeholder
    else if (scope === 'selected') {
      const ids = Array.isArray(req.ids) ? Array.from(new Set(req.ids.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64))) : [];
      if (ids.length === 0) throw new BadRequestException('Select at least one product to export.');
      if (ids.length > EXPORT_MAX_SELECTED_IDS) {
        throw new BadRequestException(`You can export at most ${EXPORT_MAX_SELECTED_IDS} selected products at a time.`);
      }
      where = { id: { in: ids }, ...EXCLUDE_HISTORICAL_PLACEHOLDER };
    } else {
      // exactly the product list's own filter logic
      where = await this.productsService.buildListWhere(this.cleanFilters(req.filters) as any);
    }

    const total = await this.prisma.product.count({ where });
    if (total === 0) throw new BadRequestException('No products match this export.');
    if (total > EXPORT_MAX_PRODUCTS) {
      throw new BadRequestException(
        `${total} products match, but one export is limited to ${EXPORT_MAX_PRODUCTS}. Narrow the filters or export a selection.`,
      );
    }

    const includePurchasePrice = await this.permissions.userHasPermission(actorId, 'products.manage_price');
    const opts = { includePurchasePrice, includeVariations };

    // Paged read (bounded memory per page); the CSV is assembled once because the response is a single file.
    const chunks: string[] = [];
    let header: string[] = [];
    let rows = 0;
    let products = 0;
    let cursor: string | undefined;
    for (;;) {
      const page: any[] = await this.prisma.product.findMany({
        where,
        select: SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (page.length === 0) break;
      const part = exportCsvLines(page, opts);
      header = part.header;
      chunks.push(...part.lines);
      rows += part.rows;
      products += page.length;
      cursor = page[page.length - 1].id;
      if (page.length < PAGE || products >= EXPORT_MAX_PRODUCTS) break;
    }
    // UTF-8 BOM so Excel reads non-ASCII text correctly; CRLF line ends.
    const csv = '\uFEFF' + [header.join(','), ...chunks].join('\r\n') + '\r\n';
    this.logger.log(`product-export actor=${actorId} scope=${scope} products=${products} rows=${rows} cost=${includePurchasePrice}`);
    return { fileName: exportFileName(), csv, products, rows, includesCostPrice: includePurchasePrice };
  }
}
