/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import {
  EXCLUDE_HISTORICAL_PLACEHOLDER,
  isHistoricalPlaceholderSlug,
} from './historical-placeholder.util';
import { wholePriceErrors } from '../../common/utils/integer-price.util';
import { resolveVariationPricing } from '../../common/utils/price-calc.util';
import { applyProductFormStock } from '../inventory/inventory-adjust.tx';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import {
  Prisma,
  DiscountType,
  OrderStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CloudinaryService } from '../../common/services/cloudinary.service';
import { sanitizeDescriptionHtml } from '../../common/utils/description-sanitizer.util';
import {
  resolveEffectivePrice,
  activePromotionsInclude,
} from '../../common/utils/pricing.util';
import { CreateProductDto } from './dto/create-products.dto';
import { UpdateProductDto } from './dto/update-products.dto';
import { UpdateProductFlagsDto } from './dto/update-product-flags.dto';
import { requiredFlagPermissions } from './product-flag-permissions.util';
import { QueryProductsDto } from './dto/query-products.dto';
import { parseIdList } from '../../common/utils/dto-transforms';
import { PickerProductsDto } from './dto/picker-products.dto';
import { PermissionsService } from '../rbac/permissions.service';
import {
  AttributePlan,
  ProductAttributesService,
  PRODUCT_ATTRIBUTE_INCLUDE,
  VARIATION_ATTRIBUTE_VALUES_INCLUDE,
} from './product-attributes.service';
import { buildVariantLabel } from '../attributes/attribute-engine.util';
import { StoreRelationsService } from '../stores/store-relations.service';
import {
  EXCLUDED_FROM_BEST_SELLING,
  EXCLUDED_PAYMENT_FROM_BEST_SELLING,
} from '../orders/order-reporting.constants';
import { ProductLiveService } from './product-live.service';
import {
  SkuDb,
  assertRequestSkusConsistent,
  assertSkusAvailable,
  mapSkuUniqueViolation,
  normalizeSku,
} from './product-sku.util';

function buildPublicListSelect(now: Date) {
  return {
    id: true,
    name: true,
    slug: true,
    sku: true,
    isFeatured: true,
    isActive: true,
    isBestSelling: true,
    isNew: true,
    thumbnail: true,
    gallery: true,
    updatedAt: true,
    category: { select: { name: true } },
    brand: { select: { id: true, name: true, slug: true, isActive: true } },
    stores: {
      select: {
        store: {
          select: {
            id: true,
            name: true,
            slug: true,
            isActive: true,
          },
        },
      },
    },
    variations: {
      select: {
        id: true,
        price: true,
        salePrice: true,
        weight: true,
        inventory: { select: { quantity: true } },
      },
    },
    ...activePromotionsInclude(now),
  } satisfies Prisma.ProductSelect;
}

const MAX_GALLERY_IMAGES = 10;
const PUBLIC_MAX_LIMIT = 100;
type GalleryToken =
  { kind: 'url'; url: string } | { kind: 'file'; index: number };

function buildPublicDetailInclude() {
  return {
    category: { select: { id: true, name: true, slug: true } },
    brand: { select: { id: true, name: true, slug: true, isActive: true } },
    sizeChart: { select: { id: true, title: true, image: true } },
    variations: {
      select: {
        id: true,
        sku: true,
        price: true,
        salePrice: true,
        discountType: true,
        discountValue: true,
        image: true,
        weight: true,
        attributeValues: {
          select: {
            attributeId: true,
            optionId: true,
            customValue: true,
            option: {
              select: {
                id: true,
                label: true,
                value: true,
                colorHex: true,
                imageUrl: true,
              },
            },
            attribute: {
              select: {
                id: true,
                name: true,
                code: true,
                inputType: true,
                sortOrder: true,
                config: true,
              },
            },
          },
        },
        inventory: { select: { quantity: true } },
      },
    },
    attributes: {
      where: { attribute: { usage: 'SPECIFICATION' as const } },
      orderBy: [{ sortOrder: 'asc' as const }],
      select: {
        attributeId: true,
        sortOrder: true,
        attribute: {
          select: {
            id: true,
            name: true,
            inputType: true,
            usage: true,
            config: true,
          },
        },
      },
    },
    attributeValues: {
      select: {
        attributeId: true,
        optionId: true,
        value: true,
        option: { select: { label: true, colorHex: true } },
      },
    },
  } satisfies Prisma.ProductInclude;
}

function buildListSelect(now: Date) {
  return {
    id: true,
    name: true,
    slug: true,
    sku: true,
    isFeatured: true,
    isNew: true,
    isBestSelling: true,
    isActive: true,
    isPublished: true,
    hasWarranty: true,
    warrantyMonths: true,
    shortDescription: true,
    longDescription: true,
    videoUrl: true,
    thumbnail: true,
    gallery: true,
    metaTitle: true,
    metaDescription: true,
    metaTags: true,
    canonicalUrl: true,
    category: { select: { id: true, name: true, slug: true } },
    sizeChart: { select: { id: true, title: true } },
    brand: { select: { id: true, name: true, slug: true } },
    stores: {
      select: { store: { select: { id: true, name: true, slug: true } } },
    },
    variations: {
      select: {
        id: true,
        sku: true,
        // admin-only list (this select is not used by the public API)
        purchasePrice: true,
        price: true,
        salePrice: true,
        discountType: true,
        discountValue: true,
        stock: true,
        image: true,
        combinationKey: true,
        ...VARIATION_ATTRIBUTE_VALUES_INCLUDE,
        inventory: true,
      },
    },
    ...activePromotionsInclude(now),
  } satisfies Prisma.ProductSelect;
}

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly cloudinary: CloudinaryService,
    private readonly permissions: PermissionsService,
    private readonly productAttributes: ProductAttributesService,
    private readonly storeRelations: StoreRelationsService,
    private readonly productLive: ProductLiveService,
  ) {}

  private parseBoolean(value: any): boolean {
    if (value === true || value === 'true' || value === 1 || value === '1') {
      return true;
    }
    return false;
  }

  /**
   * MINI PHASE 00B - server-side pricing of ONE submitted variation. The client's calculated sale price is NOT trusted: the
   * automatic final price is recomputed (percentage kept as sent, amount Math.round'ed). A manual final price (the explicit
   * `finalPriceOverride`, or - for older clients - a `salePrice` that differs from the calculation) must be a whole,
   * non-negative number; fractions / negatives / junk are rejected. Price, discount type and discount value are stored
   * untouched, so the original calculation is never lost.
   */
  private resolveVariationFinalPrice(v: any, label = 'Variation') {
    const override = v.finalPriceOverride !== undefined ? v.finalPriceOverride : v.salePrice;
    const r = resolveVariationPricing({
      price: v.price,
      discountType: v.discountType,
      discountValue: v.discountValue,
      finalPriceOverride: override,
    });
    if (!r.ok) {
      throw new BadRequestException({ message: r.errors.map((e) => `${label}: ${e}`), error: 'Bad Request', statusCode: 400 });
    }
    return r.pricing;
  }

  private asArray(v: any): any[] {
    return Array.isArray(v) ? v : [];
  }

  /**
   * MINI PHASE 07 - server-side guarantee behind the DTO check (variations can arrive as a JSON string in multipart
   * forms, and other callers may skip the pipe): every price / salePrice / purchasePrice must be a whole, non-negative
   * number. Nothing is rounded or truncated - a bad value rejects the whole request before anything is written.
   */
  private assertWholeVariationPrices(rawVariations: unknown, requirePrice: boolean) {
    const errors = wholePriceErrors(this.asArray(this.parseJsonField(rawVariations)), { requirePrice });
    if (errors.length) {
      throw new BadRequestException({ message: errors, error: 'Bad Request', statusCode: 400 });
    }
  }

  private parseGalleryOrder(
    rawOrder: string | undefined,
    fileCount: number,
  ): GalleryToken[] | null {
    if (typeof rawOrder !== 'string' || rawOrder.trim() === '') return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawOrder);
    } catch {
      throw new BadRequestException('galleryOrder must be valid JSON');
    }
    if (!Array.isArray(parsed)) {
      throw new BadRequestException('galleryOrder must be an array');
    }
    if (parsed.length > MAX_GALLERY_IMAGES) {
      throw new BadRequestException(
        `A product can have at most ${MAX_GALLERY_IMAGES} gallery images (received ${parsed.length})`,
      );
    }

    const tokens: GalleryToken[] = [];
    const seenUrls = new Set<string>();
    const seenFiles = new Set<number>();
    parsed.forEach((entry: unknown, i: number) => {
      const at = `galleryOrder[${i}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new BadRequestException(`${at} must be an object`);
      }
      const e = entry as Record<string, unknown>;
      const hasUrl = 'u' in e;
      const hasFile = 'f' in e;
      if (hasUrl === hasFile) {
        throw new BadRequestException(
          `${at} must contain exactly one of "u" (existing image URL) or "f" (uploaded file index)`,
        );
      }

      if (hasUrl) {
        const url = e.u;
        if (
          typeof url !== 'string' ||
          url.length > 2048 ||
          !/^https?:\/\/\S+$/i.test(url)
        ) {
          throw new BadRequestException(`${at}.u must be an http(s) image URL`);
        }
        if (seenUrls.has(url)) {
          throw new BadRequestException(
            `${at}.u duplicates an earlier image (${url})`,
          );
        }
        seenUrls.add(url);
        tokens.push({ kind: 'url', url });
      } else {
        const index = e.f;
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= fileCount
        ) {
          throw new BadRequestException(
            `${at}.f must be the index of an uploaded file (${fileCount} file(s) uploaded)`,
          );
        }
        if (seenFiles.has(index)) {
          throw new BadRequestException(
            `${at}.f repeats uploaded file #${index}`,
          );
        }
        seenFiles.add(index);
        tokens.push({ kind: 'file', index });
      }
    });

    if (seenFiles.size !== fileCount) {
      throw new BadRequestException(
        `galleryOrder must reference every uploaded gallery file exactly once (${seenFiles.size} of ${fileCount} referenced)`,
      );
    }
    return tokens;
  }

  /**
   * Uploads one product image and records its public_id in `uploaded` so the
   * caller can remove it if the request later fails. `uploaded` only ever holds
   * assets created by the current request.
   */
  private async uploadTracked(file: any, uploaded: string[]): Promise<string> {
    const { url, publicId } = await this.cloudinary.uploadImageDetailed(
      file,
      'products',
    );
    if (publicId) uploaded.push(publicId);
    return url;
  }

  /** Removes only the assets this request uploaded (never existing/reused URLs). */
  private async discardUploads(uploaded: string[]): Promise<void> {
    if (uploaded.length === 0) return;
    await this.cloudinary.deleteUploadedImages(uploaded);
  }

  private async uploadGalleryFiles(
    files: any[],
    uploaded: string[],
  ): Promise<string[]> {
    if (files.length === 0) return [];
    // allSettled (not all): every in-flight upload finishes and is recorded, so
    // a sibling failure cannot leave a late-completing upload untracked.
    const results = await Promise.allSettled(
      files.map((file) => this.uploadTracked(file, uploaded)),
    );
    const failed = results.find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    if (failed) throw failed.reason;
    return (results as PromiseFulfilledResult<string>[]).map((r) => r.value);
  }

  private async resolveGallery(
    files: any[] | undefined,
    tokens: GalleryToken[] | null,
    legacy: unknown,
    uploadedIds: string[],
  ): Promise<{ urls: string[]; explicit: boolean }> {
    const incoming = files ?? [];

    if (tokens) {
      const uploaded = await this.uploadGalleryFiles(incoming, uploadedIds);
      return {
        urls: tokens.map((t) =>
          t.kind === 'file' ? uploaded[t.index] : t.url,
        ),
        explicit: true,
      };
    }

    const existing = Array.from(
      new Set(
        Array.isArray(legacy)
          ? (legacy as unknown[]).filter(
              (g): g is string => typeof g === 'string' && g.trim() !== '',
            )
          : [],
      ),
    ).slice(0, MAX_GALLERY_IMAGES);
    const room = Math.max(0, MAX_GALLERY_IMAGES - existing.length);
    const uploaded = await this.uploadGalleryFiles(
      incoming.slice(0, room),
      uploadedIds,
    );
    return { urls: [...existing, ...uploaded], explicit: false };
  }

  private validateMetaImageInput(raw: unknown) {
    if (
      typeof raw === 'string' &&
      raw.trim() !== '' &&
      !/^https?:\/\//i.test(raw.trim())
    ) {
      throw new BadRequestException('metaImage must be an image URL');
    }
  }

  private normalizeTags(v: unknown): string[] {
    const arr = Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : [];
    return Array.from(
      new Set(arr.map((t) => String(t).trim()).filter(Boolean)),
    ).slice(0, 30);
  }

  private async resolveMetaImage(
    files: any[] | undefined,
    raw: unknown,
    uploaded: string[],
  ): Promise<string | null | undefined> {
    if (files?.[0]) return this.uploadTracked(files[0], uploaded);
    if (typeof raw === 'string') {
      const v = raw.trim();
      if (v === '') return null;
      if (!/^https?:\/\//i.test(v))
        throw new BadRequestException('metaImage must be an image URL');
      return v;
    }
    return undefined;
  }

  private parseJsonField(data: any) {
    if (typeof data === 'string') {
      try {
        return JSON.parse(data);
      } catch (e) {
        return data;
      }
    }
    return data;
  }

  private mapVariationImages(
    variationImages?: any[],
    variationImageIndexes?: any,
  ): Map<number, any> {
    const fileForIndex = new Map<number, any>();
    if (!variationImages?.length) return fileForIndex;

    if (Array.isArray(variationImageIndexes)) {
      variationImages.forEach((file, j) => {
        const variationIndex = Number(variationImageIndexes[j]);
        if (!Number.isNaN(variationIndex)) {
          fileForIndex.set(variationIndex, file);
        }
      });
    } else {
      variationImages.forEach((file, i) => fileForIndex.set(i, file));
    }

    return fileForIndex;
  }

  private async resolveVariationImageUrls(
    fileForIndex: Map<number, any>,
    uploaded: string[],
  ): Promise<Map<number, string>> {
    const entries = [...fileForIndex.entries()];
    // allSettled: see uploadGalleryFiles — all uploads finish and are tracked.
    const results = await Promise.allSettled(
      entries.map(([, file]) => this.uploadTracked(file, uploaded)),
    );
    const failed = results.find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    if (failed) throw failed.reason;
    const urls = (results as PromiseFulfilledResult<string>[]).map(
      (r) => r.value,
    );
    const urlForIndex = new Map<number, string>();
    entries.forEach(([index], i) => urlForIndex.set(index, urls[i]));
    return urlForIndex;
  }

  async create(
    dto: CreateProductDto,
    files?: {
      thumbnail?: any[];
      gallery?: any[];
      variationImages?: any[];
      metaImage?: any[];
    },
  ) {
    const existing = await this.prisma.product.findUnique({
      where: { slug: dto.slug },
    });
    if (existing) throw new ConflictException('Slug already in use');

    // SKU RULES (product-sku.util.ts): reject duplicate / colliding SKUs inside the
    // request before anything is uploaded; the DB-backed check runs in the transaction.
    assertRequestSkusConsistent(
      dto.sku,
      this.asArray(this.parseJsonField(dto.variations)),
    );
    this.assertWholeVariationPrices(dto.variations, true);

    const attributePlan = await this.productAttributes.plan({
      productId: null,
      attributes: dto.attributes,
      variations: this.asArray(this.parseJsonField(dto.variations)),
    });

    await this.storeRelations.assertProductFitsStores(
      {
        categoryId: dto.categoryId,
        brandId: dto.brandId,
      },
      Array.isArray(dto.storeIds) ? dto.storeIds : [],
    );

    const galleryTokens = this.parseGalleryOrder(
      dto.galleryOrder,
      files?.gallery?.length ?? 0,
    );
    this.validateMetaImageInput(dto.metaImage);
    // Reject a bad image before ANY file is sent to Cloudinary (no orphans).
    this.cloudinary.assertValidImages(
      Object.values(files ?? {}).flat() as any[],
    );

    const uploadedIds: string[] = [];
    let createdProductId: string;
    try {
      let thumbnailUrl = '';
      if (files?.thumbnail?.[0]) {
        thumbnailUrl = await this.uploadTracked(
          files.thumbnail[0],
          uploadedIds,
        );
      } else if (typeof dto.thumbnail === 'string') {
        thumbnailUrl = dto.thumbnail;
      }

      const { urls: galleryUrls, explicit: galleryExplicit } =
        await this.resolveGallery(
          files?.gallery,
          galleryTokens,
          dto.gallery,
          uploadedIds,
        );

      const metaImageUrl = await this.resolveMetaImage(
        files?.metaImage,
        dto.metaImage,
        uploadedIds,
      );

      const rawVariations = this.parseJsonField(dto.variations);
      const seoData = this.parseJsonField(dto.seo);
      const variationImageIndexes = this.parseJsonField(
        dto.variationImageIndexes,
      );

      const variationFileForIndex = this.mapVariationImages(
        files?.variationImages,
        variationImageIndexes,
      );
      const variationImageUrlForIndex = await this.resolveVariationImageUrls(
        variationFileForIndex,
        uploadedIds,
      );

      const {
        variations,
        seo,
        thumbnail,
        gallery,
        galleryOrder: _galleryOrder,
        metaImage: _metaImage,
        variationImageIndexes: _variationImageIndexes,
        attributes: _attributeInputs,
        ...productData
      } = dto;

      const finalBooleanData = {
        isActive: this.parseBoolean(productData.isActive),
        isPublished:
          productData.isPublished === undefined
            ? true
            : this.parseBoolean(productData.isPublished),
        isFeatured: this.parseBoolean(productData.isFeatured),
        isNew: this.parseBoolean(productData.isNew),
        isBestSelling: this.parseBoolean(productData.isBestSelling),
        hasWarranty: this.parseBoolean(productData.hasWarranty),
      };

      createdProductId = await this.prisma.$transaction(async (tx) => {
        await assertSkusAvailable(tx as unknown as SkuDb, {
          productId: null,
          productSku: productData.sku,
          variations: this.asArray(rawVariations),
        });
        const created = await tx.product.create({
          data: {
            name: productData.name,
            slug: productData.slug,
            sku: normalizeSku(productData.sku),
            // Phase 11B: set only by the CSV importer (HTTP clients cannot send it: the DTO whitelist rejects it).
            importRowId: (dto as any).importRowId ?? null,
            shortDescription: sanitizeDescriptionHtml(
              productData.shortDescription,
            ),
            longDescription: sanitizeDescriptionHtml(productData.longDescription),
            videoUrl: productData.videoUrl || null,
            warrantyMonths: productData.warrantyMonths
              ? Number(productData.warrantyMonths)
              : null,
            ...finalBooleanData,
            categoryId: productData.categoryId || null,
            sizeChartId: productData.sizeChartId || null,
            brandId: productData.brandId || null,
            thumbnail: thumbnailUrl || null,
            gallery: galleryUrls,
            metaTitle:
              (seoData?.metaTitle ?? (dto as any).metaTitle ?? '')
                .toString()
                .trim() || null,
            metaDescription:
              (seoData?.metaDescription ?? (dto as any).metaDescription ?? '')
                .toString()
                .trim() || null,
            metaTags: this.normalizeTags(
              seoData?.metaTags ?? (dto as any).metaTags,
            ),
            metaImage: metaImageUrl ?? null,
            canonicalUrl:
              (seoData?.canonicalUrl ?? (dto as any).canonicalUrl ?? '')
                .toString()
                .trim() || null,
          },
        });

        if (Array.isArray(rawVariations) && rawVariations.length > 0) {
          await this.createVariationsHelper(
            tx,
            created.id,
            rawVariations,
            variationImageUrlForIndex,
            attributePlan,
          );
        }
        await this.productAttributes.applyProductLevel(
          tx,
          created.id,
          attributePlan,
        );

        if (
          Array.isArray(productData.storeIds) &&
          productData.storeIds.length > 0
        ) {
          await tx.productStore.createMany({
            data: productData.storeIds.map((storeId) => ({
              productId: created.id,
              storeId,
            })),
            skipDuplicates: true,
          });
        }

        return created.id;
      });
    } catch (err) {
      // A later upload or the DB write failed: remove ONLY what this request uploaded.
      await this.discardUploads(uploadedIds);
      throw mapSkuUniqueViolation(err);
    }

    await this.invalidateListCache();
    return this.findOne(createdProductId);
  }

  async update(
    id: string,
    dto: UpdateProductDto,
    files?: {
      thumbnail?: any[];
      gallery?: any[];
      variationImages?: any[];
      metaImage?: any[];
    },
  ) {
    const existing = await this.findOne(id);
    const existingSlug =
      typeof existing.data === 'object' &&
      existing.data !== null &&
      'slug' in existing.data
        ? (existing.data as { slug?: string }).slug
        : undefined;

    if (
      dto.storeIds !== undefined ||
      dto.categoryId !== undefined ||
      dto.brandId !== undefined
    ) {
      const cur = existing.data as unknown as {
        categoryId?: string | null;
        brandId?: string | null;
        stores?: { storeId: string }[];
      };
      const pick = <K extends 'categoryId' | 'brandId'>(key: K) =>
        dto[key] !== undefined ? dto[key] || null : (cur[key] ?? null);
      await this.storeRelations.assertProductFitsStores(
        {
          categoryId: pick('categoryId'),
          brandId: pick('brandId'),
        },
        Array.isArray(dto.storeIds)
          ? dto.storeIds
          : (cur.stores ?? []).map((s) => s.storeId),
      );
    }

    // SKU RULES (product-sku.util.ts): request-level checks here; the DB-backed
    // check (changed SKUs only) runs inside the transaction below.
    // The parent SKU only takes part when this request CHANGES it, so an unrelated
    // edit of a legacy product is never blocked (see product-sku.util.ts rule 3).
    const currentParentSku = normalizeSku(
      (existing.data as unknown as { sku?: string | null })?.sku,
    );
    const requestedParentSku = normalizeSku(dto.sku);
    const parentSkuChanged =
      dto.sku !== undefined &&
      requestedParentSku?.toLowerCase() !== currentParentSku?.toLowerCase();
    assertRequestSkusConsistent(
      parentSkuChanged ? requestedParentSku : null,
      this.asArray(this.parseJsonField(dto.variations)),
    );
    this.assertWholeVariationPrices(dto.variations, false);

    const attributePlan = await this.productAttributes.plan({
      productId: id,
      attributes: dto.attributes,
      variations: this.asArray(this.parseJsonField(dto.variations)),
    });
    if (
      attributePlan.engaged &&
      this.asArray(this.parseJsonField(dto.variations)).length === 0
    ) {
      const current = await this.prisma.productAttribute.findMany({
        where: { productId: id, attribute: { usage: 'VARIATION' } },
        select: { attributeId: true },
      });
      const a = current
        .map((c) => c.attributeId)
        .sort()
        .join(',');
      const b = [...attributePlan.variationAttributeIds].sort().join(',');
      if (a !== b) {
        throw new BadRequestException(
          'Changing the variation attributes requires submitting the variations too.',
        );
      }
    }

    const galleryTokens = this.parseGalleryOrder(
      dto.galleryOrder,
      files?.gallery?.length ?? 0,
    );
    this.validateMetaImageInput(dto.metaImage);
    // Reject a bad image before ANY file is sent to Cloudinary (no orphans).
    this.cloudinary.assertValidImages(
      Object.values(files ?? {}).flat() as any[],
    );

    const uploadedIds: string[] = [];
    try {
      let thumbnailUrl: string | null | undefined;
      if (files?.thumbnail?.[0]) {
        thumbnailUrl = await this.uploadTracked(
          files.thumbnail[0],
          uploadedIds,
        );
      } else if (typeof dto.thumbnail === 'string') {
        thumbnailUrl = dto.thumbnail.trim() === '' ? null : dto.thumbnail.trim();
      }

      const { urls: galleryUrls, explicit: galleryExplicit } =
        await this.resolveGallery(
          files?.gallery,
          galleryTokens,
          dto.gallery,
          uploadedIds,
        );

      const metaImageUrl = await this.resolveMetaImage(
        files?.metaImage,
        dto.metaImage,
        uploadedIds,
      );

      const rawVariations = this.parseJsonField(dto.variations);
      const seoData = this.parseJsonField(dto.seo);
      const variationImageIndexes = this.parseJsonField(
        dto.variationImageIndexes,
      );

      const variationFileForIndex = this.mapVariationImages(
        files?.variationImages,
        variationImageIndexes,
      );
      const variationImageUrlForIndex = await this.resolveVariationImageUrls(
        variationFileForIndex,
        uploadedIds,
      );

      const {
        variations,
        seo,
        thumbnail,
        gallery,
        galleryOrder: _galleryOrder,
        metaImage: _metaImage,
        variationImageIndexes: _variationImageIndexes,
        storeIds,
        attributes: _attributeInputs,
        ...productData
      } = dto;

      await this.prisma.$transaction(async (tx) => {
        await assertSkusAvailable(tx as unknown as SkuDb, {
          productId: id,
          productSku: productData.sku,
          variations: this.asArray(rawVariations),
        });
        const updateData: Prisma.ProductUpdateInput = {
          ...productData,
          // blank -> NULL (a '' would otherwise be stored and collide on the UNIQUE index)
          ...(productData.sku !== undefined && {
            sku: normalizeSku(productData.sku),
          }),
          ...(productData.isActive !== undefined && {
            isActive: this.parseBoolean(productData.isActive),
          }),
          ...(productData.isPublished !== undefined && {
            isPublished: this.parseBoolean(productData.isPublished),
          }),
          ...(productData.brandId !== undefined && {
            brandId: productData.brandId || null,
          }),
          ...(productData.categoryId !== undefined && {
            categoryId: productData.categoryId || null,
          }),
          ...(productData.isFeatured !== undefined && {
            isFeatured: this.parseBoolean(productData.isFeatured),
          }),
          ...(productData.isNew !== undefined && {
            isNew: this.parseBoolean(productData.isNew),
          }),
          ...(productData.isBestSelling !== undefined && {
            isBestSelling: this.parseBoolean(productData.isBestSelling),
          }),
          ...(productData.hasWarranty !== undefined && {
            hasWarranty: this.parseBoolean(productData.hasWarranty),
          }),
          ...(productData.shortDescription !== undefined && {
            shortDescription: sanitizeDescriptionHtml(
              productData.shortDescription,
            ),
          }),
          ...(productData.longDescription !== undefined && {
            longDescription: sanitizeDescriptionHtml(productData.longDescription),
          }),
          // "" clears the saved video (the spread above would store an empty string).
          ...(productData.videoUrl !== undefined && {
            videoUrl: (productData.videoUrl ?? '').toString().trim() || null,
          }),
          ...(thumbnailUrl !== undefined && { thumbnail: thumbnailUrl }),
          ...((galleryExplicit || galleryUrls.length > 0) && {
            gallery: galleryUrls,
          }),
          ...(seoData &&
            typeof seoData === 'object' &&
            Object.keys(seoData).length > 0 && {
              metaTitle: (seoData.metaTitle ?? '').toString().trim() || null,
              metaDescription:
                (seoData.metaDescription ?? '').toString().trim() || null,
              metaTags: this.normalizeTags(seoData.metaTags),
              // only when the client sent it: an older client must not wipe an existing override
              ...(seoData.canonicalUrl !== undefined && {
                canonicalUrl:
                  (seoData.canonicalUrl ?? '').toString().trim() || null,
              }),
            }),
          ...(metaImageUrl !== undefined && { metaImage: metaImageUrl }),
        };

        await tx.product.update({
          where: { id },
          data: updateData,
        });

        if (storeIds !== undefined) {
          await tx.productStore.deleteMany({ where: { productId: id } });
          if (storeIds.length > 0) {
            await tx.productStore.createMany({
              data: storeIds.map((storeId) => ({ productId: id, storeId })),
              skipDuplicates: true,
            });
          }
        }

        await this.productAttributes.applyProductLevel(tx, id, attributePlan);

        if (Array.isArray(rawVariations) && rawVariations.length > 0) {
          const keepVariationIds: string[] = [];

          if (attributePlan.engaged) {
            await tx.productVariation.updateMany({
              where: { productId: id },
              data: { combinationKey: null },
            });
          }

          for (let i = 0; i < rawVariations.length; i++) {
            const v = rawVariations[i];
            let variationImageUrl: string | undefined;

            const uploadedUrl = variationImageUrlForIndex.get(i);
            if (uploadedUrl) {
              variationImageUrl = uploadedUrl;
            } else if (typeof v.image === 'string') {
              variationImageUrl = v.image;
            }

            const variationPayload = {
              // key absent => keep the saved SKU (never silently cleared/reassigned)
              ...(v.sku !== undefined && { sku: normalizeSku(v.sku) }),
              price: Number(v.price || 0),
              purchasePrice:
                v.purchasePrice !== undefined && v.purchasePrice !== null
                  ? Number(v.purchasePrice)
                  : null,
              discountType: v.discountType || 'NONE',
              discountValue: v.discountValue ? Number(v.discountValue) : 0,
              salePrice: this.resolveVariationFinalPrice(v, `Variation ${i + 1}`).finalPrice,
              weight: v.weight ? Number(v.weight) : null,
              ...(attributePlan.engaged && {
                combinationKey:
                  attributePlan.variations[i]?.combinationKey ?? null,
              }),
              ...(variationImageUrl !== undefined && {
                image: variationImageUrl,
              }),
            };

            if (v.id) {
              keepVariationIds.push(v.id);

              const owned = await tx.productVariation.findFirst({
                where: { id: v.id, productId: id },
                select: { id: true },
              });
              if (!owned) {
                throw new BadRequestException(
                  `Variation #${i + 1} does not belong to this product.`,
                );
              }
              await tx.productVariation.update({
                where: { id: v.id },
                data: variationPayload,
              });
              if (attributePlan.engaged) {
                await this.productAttributes.applyVariationValues(
                  tx,
                  v.id,
                  attributePlan.variations[i].values,
                );
              }

              // A variation sent without `stock` keeps its stock (never zeroed).
              // 11EC-F: NO read-then-write-absolute any more. The row is ensured atomically (INSERT ... ON CONFLICT DO
              // NOTHING, so no duplicate rows), then the form's figure is applied by the same locked helper the manual
              // inventory endpoint uses: SELECT ... FOR UPDATE, quantity AND the ADJUSTMENT delta both computed from the
              // value read under the lock, ledger row in this transaction. An order deducting / restoring / reopening the
              // same row queues behind the lock instead of being overwritten, and the ledger always matches reality.
              try {
                await applyProductFormStock(tx as any, v.id, v.stock);
              } catch (err) {
                if (err instanceof Error && /non-negative whole number/.test(err.message)) {
                  throw new BadRequestException(`Variation #${i + 1}: stock must be a non-negative whole number.`);
                }
                throw err;
              }
            } else {
              const createdVar = await tx.productVariation.create({
                data: {
                  productId: id,
                  ...variationPayload,
                },
              });

              keepVariationIds.push(createdVar.id);
              if (attributePlan.engaged) {
                await this.productAttributes.applyVariationValues(
                  tx,
                  createdVar.id,
                  attributePlan.variations[i].values,
                );
              }

              await tx.inventory.create({
                data: {
                  productVariationId: createdVar.id,
                  quantity: Number(v.stock ?? 0),
                },
              });
            }
          }

          if (keepVariationIds.length > 0) {
            const unusedVariations = await tx.productVariation.findMany({
              where: {
                productId: id,
                id: { notIn: keepVariationIds },
              },
              select: { id: true },
            });

            for (const varToDel of unusedVariations) {
              const purchased = await tx.purchaseItem.count({
                where: { productVariationId: varToDel.id },
              });
              if (purchased > 0) continue;
              try {
                await tx.productVariation.delete({
                  where: { id: varToDel.id },
                });
              } catch (err) {
                // Ignore foreign key restriction errors if existing orders reference it
              }
            }
          }
        }
      });
    } catch (err) {
      // A later upload or the DB write failed: remove ONLY what this request uploaded.
      await this.discardUploads(uploadedIds);
      throw mapSkuUniqueViolation(err);
    }

    await this.invalidateListCache();
    await this.redis.del(`product:${id}`);
    if (existingSlug) await this.redis.del(`product:${existingSlug}`);
    const nextSlug = (dto as any).slug;
    if (nextSlug && nextSlug !== existingSlug) {
      await this.redis.del(`product:${nextSlug}`);
    }
    // LIVE-UPDATE ORDERING (Pre-V1 stabilization): publish only AFTER the
    // change is committed (transaction above) and EVERY cache key is gone —
    // it used to fire before the per-product keys were deleted, so a browser
    // reacting to the event could re-read a stale cached product. Matches the
    // contract documented on ProductLiveService.publish() and followed by
    // InventoryService / OrdersService / updateFlags().
    this.productLive.publish(id);

    return this.findOne(id);
  }

  async getBestSellingSuggestions(limit = 20) {
    const grouped = await this.prisma.orderItem.groupBy({
      by: ['productId'],
      where: {
        order: {
          status: { notIn: EXCLUDED_FROM_BEST_SELLING },
          paymentStatus: { notIn: EXCLUDED_PAYMENT_FROM_BEST_SELLING },
        },
      },
      _sum: { quantity: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: limit,
    });

    if (grouped.length === 0) return [];

    const productIds = grouped.map((g) => g.productId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        name: true,
        slug: true,
        thumbnail: true,
        isActive: true,
        isPublished: true,
        isBestSelling: true,
      },
    });
    const productById = new Map(products.map((p) => [p.id, p]));

    return grouped
      .map((g) => {
        const product = productById.get(g.productId);
        if (!product) return null;
        return { ...product, unitsSold: g._sum.quantity ?? 0 };
      })
      .filter((p): p is NonNullable<typeof p> => p !== null);
  }

  async updateFlags(id: string, dto: UpdateProductFlagsDto, actorId: string) {
    const hasAnyField =
      dto.isActive !== undefined ||
      dto.isPublished !== undefined ||
      dto.isNew !== undefined ||
      dto.isFeatured !== undefined ||
      dto.isBestSelling !== undefined;
    if (!hasAnyField) {
      throw new BadRequestException(
        'At least one flag field (isActive, isPublished, isNew, isFeatured, isBestSelling) must be provided.',
      );
    }

    const requiredPermissions = requiredFlagPermissions(dto);

    for (const permission of requiredPermissions) {
      const allowed = await this.permissions.userHasPermission(
        actorId,
        permission,
      );
      if (!allowed) {
        throw new ForbiddenException(
          `Missing required permission "${permission}" to change the requested field(s).`,
        );
      }
    }

    const existing = await this.prisma.product.findUnique({
      where: { id },
      select: { id: true, slug: true },
    });
    // PHASE 08A: the placeholder can never be activated / published (it must never become purchasable)
    if (!existing || isHistoricalPlaceholderSlug(existing.slug)) throw new NotFoundException('Product not found');

    await this.prisma.product.update({
      where: { id },
      data: {
        isActive: dto.isActive,
        isPublished: dto.isPublished,
        isNew: dto.isNew,
        isFeatured: dto.isFeatured,
        isBestSelling: dto.isBestSelling,
      },
    });

    await this.invalidateListCache();
    await this.redis.del(`product:${id}`);
    await this.redis.del(`product:${existing.slug}`);
    await this.redis.del(`product:public:${id}`);
    await this.redis.del(`product:public:${existing.slug}`);
    this.productLive.publish(id);

    return this.findOne(id);
  }

  private async createVariationsHelper(
    tx: Prisma.TransactionClient,
    productId: string,
    rawVariations: any[],
    variationImageUrlForIndex: Map<number, string>,
    attributePlan: AttributePlan,
  ) {
    for (let i = 0; i < rawVariations.length; i++) {
      const v = rawVariations[i];
      let variationImageUrl: string | undefined;

      const uploadedUrl = variationImageUrlForIndex.get(i);
      if (uploadedUrl) {
        variationImageUrl = uploadedUrl;
      } else if (typeof v.image === 'string') {
        variationImageUrl = v.image;
      }

      const variant = await tx.productVariation.create({
        data: {
          productId,
          sku: normalizeSku(v.sku),
          price: Number(v.price || 0),
          purchasePrice:
            v.purchasePrice !== undefined && v.purchasePrice !== null
              ? Number(v.purchasePrice)
              : null,
          discountType: v.discountType || 'NONE',
          discountValue: v.discountValue ? Number(v.discountValue) : 0,
          salePrice: this.resolveVariationFinalPrice(v, `Variation ${i + 1}`).finalPrice,
          weight: v.weight ? Number(v.weight) : null,
          combinationKey: attributePlan.engaged
            ? (attributePlan.variations[i]?.combinationKey ?? null)
            : null,
          image: variationImageUrl || null,
        },
      });

      if (attributePlan.engaged) {
        await this.productAttributes.applyVariationValues(
          tx,
          variant.id,
          attributePlan.variations[i].values,
        );
      }

      await tx.inventory.create({
        data: {
          productVariationId: variant.id,
          quantity: Number(v.stock ?? 0),
        },
      });
    }
  }

  private withEffectiveStock<
    V extends { stock?: number; inventory?: { quantity: number } | null },
  >(variation: V): V {
    if (!variation.inventory) return variation;
    return { ...variation, stock: variation.inventory.quantity };
  }

  private publicBrand<T extends { brand?: { isActive?: boolean } | null }>(
    p: T,
    publicOnly?: boolean,
  ): T {
    if (!publicOnly || !p.brand) return p;
    const { isActive, ...brand } = p.brand;
    return { ...p, brand: isActive === false ? null : brand };
  }

  private withEffectiveStockOnProducts<
    P extends {
      variations: {
        stock?: number;
        inventory?: { quantity: number } | null;
        price: any;
        salePrice: any;
      }[];
      campaigns?: {
        campaignId: string;
        campaignPrice: any;
        campaignStockLimit?: number | null;
      }[];
      flashSales?: {
        id: string;
        discountType: DiscountType;
        discountValue: any;
      }[];
    },
  >(product: P): P {
    const { campaigns, flashSales, ...rest } = product as any;
    return {
      ...rest,
      variations: product.variations.map((v: any) => {
        const withStock = this.withEffectiveStock(v);
        const priceResult = resolveEffectivePrice(
          v,
          campaigns ?? [],
          flashSales ?? [],
        );
        return {
          ...withStock,
          effectivePrice: priceResult.unitPrice,
          regularPrice: Number(v.price),
          promotionSource: priceResult.source,
        };
      }),
    };
  }

  private effectivePrice(product: {
    variations: { price: any; salePrice: any }[];
    campaigns?: {
      campaignId: string;
      campaignPrice: any;
      campaignStockLimit?: number | null;
    }[];
    flashSales?: {
      id: string;
      discountType: DiscountType;
      discountValue: any;
    }[];
  }) {
    const prices = product.variations.map(
      (v) =>
        resolveEffectivePrice(
          v,
          product.campaigns ?? [],
          product.flashSales ?? [],
        ).unitPrice,
    );
    return prices.length ? Math.min(...prices) : 0;
  }

  // Storefront ranking sources (public, storefront-visible products only):
  //  - top-rated: real visible customer reviews. Ranked by a Bayesian-weighted
  //    average (so one 5-star review cannot beat 200 reviews at 4.8); products
  //    with no visible reviews are never listed.
  //  - trending: units sold in the last 30 days from real, non-cancelled orders.
  // Two aggregate queries + ONE product fetch (no per-product queries); cached 2 min.
  async findRanked(kind: 'top-rated' | 'trending', rawLimit?: string) {
    const limit = Math.min(60, Math.max(1, Math.floor(Number(rawLimit)) || 12));
    // Shared (Redis) so every instance serves the same ranking, with single-flight on a miss;
    // without Redis it is simply computed from the database.
    return this.redis.getOrSet(`ranked:${kind}:${limit}`, 120, () =>
      this.computeRanked(kind, limit),
    );
  }

  private async computeRanked(kind: 'top-rated' | 'trending', limit: number) {
    const visible = { isActive: true, isPublished: true };
    let ids: string[] = [];
    const stats: Record<
      string,
      { average?: number; count?: number; sold?: number }
    > = {};

    if (kind === 'top-rated') {
      const groups = await this.prisma.review.groupBy({
        by: ['productId'],
        where: { isVisible: true, product: visible },
        _avg: { rating: true },
        _count: { _all: true },
      });
      const totalCount = groups.reduce((n, g) => n + g._count._all, 0);
      const globalMean = totalCount
        ? groups.reduce((n, g) => n + (g._avg.rating ?? 0) * g._count._all, 0) /
          totalCount
        : 0;
      const m = 3; // prior weight: reviews needed before a product's own average dominates
      const ranked = groups
        .filter((g) => g._count._all > 0 && g._avg.rating !== null)
        .map((g) => {
          const v = g._count._all;
          const r = g._avg.rating as number;
          return {
            id: g.productId,
            average: r,
            count: v,
            score: (v / (v + m)) * r + (m / (v + m)) * globalMean,
          };
        })
        .sort(
          (a, b) =>
            b.score - a.score || b.count - a.count || a.id.localeCompare(b.id),
        )
        .slice(0, limit);
      ids = ranked.map((r) => r.id);
      ranked.forEach(
        (r) =>
          (stats[r.id] = {
            average: Math.round(r.average * 10) / 10,
            count: r.count,
          }),
      );
    } else {
      // Tiered; each tier only fills the slots the previous one left and never repeats a product:
      //  1. real units sold in the last 30 days (primary ranking)
      //  2. real units sold in the last 365 days (low-volume stores)
      //  3. too few sales at all (new store): in-stock products, admin-featured first, then
      //     newest. No popularity is invented: these carry no `sold` figure.
      const SOLD_STATUSES: OrderStatus[] = [
        'CONFIRMED',
        'PROCESSING',
        'READY_TO_SHIP',
        'SHIPPED',
        'COMPLETED',
      ];
      const soldTier = (days: number, exclude: string[], take: number) =>
        this.prisma.orderItem.groupBy({
          by: ['productId'],
          where: {
            productId: { notIn: exclude },
            product: visible,
            order: {
              createdAt: {
                gte: new Date(Date.now() - days * 24 * 60 * 60 * 1000),
              },
              status: { in: SOLD_STATUSES },
            },
          },
          _sum: { quantity: true },
          orderBy: [{ _sum: { quantity: 'desc' } }, { productId: 'asc' }],
          take,
        });
      const tier1 = await soldTier(30, [], limit);
      tier1.forEach(
        (g) => (stats[g.productId] = { sold: g._sum.quantity ?? 0 }),
      );
      ids = tier1.map((g) => g.productId);
      if (ids.length < limit) {
        const tier2 = await soldTier(365, ids, limit - ids.length);
        tier2.forEach(
          (g) => (stats[g.productId] = { sold: g._sum.quantity ?? 0 }),
        );
        ids = [...ids, ...tier2.map((g) => g.productId)];
      }
      if (ids.length < limit) {
        const filler = await this.prisma.product.findMany({
          where: {
            ...visible,
            id: { notIn: ids },
            variations: { some: { inventory: { quantity: { gt: 0 } } } },
          },
          orderBy: [
            { isFeatured: 'desc' },
            { createdAt: 'desc' },
            { id: 'asc' },
          ],
          take: limit - ids.length,
          select: { id: true },
        });
        ids = [...ids, ...filler.map((p) => p.id)];
      }
    }

    let data: unknown[] = [];
    if (ids.length > 0) {
      const res = await this.findAll(
        { ids: ids.join(','), limit: String(ids.length) } as QueryProductsDto,
        {
          publicOnly: true,
        },
      );
      const byId = new Map(
        (res.data as { id: string }[]).map((p) => [p.id, p]),
      );
      data = ids.map((id) => byId.get(id)).filter(Boolean);
    }
    return { data, stats };
  }

  // Admin product picker: full-catalog, server-side, paginated search with a tiny
  // projection (no descriptions / galleries / promotions). Searches name, slug, SKU
  // and variation SKU; every word must match (AND), so "red tee 123" narrows down.
  async findForPicker(query: PickerProductsDto) {
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Math.floor(Number(query.limit)) || 20),
    );
    // PHASE 08A: the hidden historical-import placeholder is never offered by a picker / search.
    const and: Prisma.ProductWhereInput[] = [EXCLUDE_HISTORICAL_PLACEHOLDER];

    const ids = query.ids ? parseIdList(query.ids, 100) : null;
    if (ids) and.push({ id: { in: ids.length > 0 ? ids : ['__none__'] } });

    const words = (query.search ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6);
    for (const w of words) {
      const c = { contains: w, mode: 'insensitive' as const };
      and.push({
        OR: [
          { name: c },
          { slug: c },
          { sku: c },
          { variations: { some: { sku: c } } },
        ],
      });
    }
    if (query.categoryId) {
      const subtree = await this.storeRelations.withDescendants(
        query.categoryId,
      );
      and.push({
        categoryId: { in: subtree.length > 0 ? subtree : [query.categoryId] },
      });
    }
    if (query.brandId) and.push({ brandId: query.brandId });
    if (query.status === 'active')
      and.push({ isActive: true, isPublished: true });
    if (query.status === 'hidden')
      and.push({ OR: [{ isActive: false }, { isPublished: false }] });
    if (query.stockStatus === 'in_stock') {
      and.push({
        variations: { some: { inventory: { quantity: { gt: 0 } } } },
      });
    }
    if (query.stockStatus === 'out_of_stock') {
      and.push({
        variations: {
          every: {
            OR: [{ inventory: null }, { inventory: { quantity: { lte: 0 } } }],
          },
        },
      });
    }

    const where: Prisma.ProductWhereInput = { AND: and };
    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      query.sortBy === 'oldest'
        ? [{ createdAt: 'asc' }, { id: 'asc' }]
        : query.sortBy === 'name_asc'
          ? [{ name: 'asc' }, { id: 'asc' }]
          : query.sortBy === 'name_desc'
            ? [{ name: 'desc' }, { id: 'asc' }]
            : query.sortBy === 'updated_desc'
              ? [{ updatedAt: 'desc' }, { id: 'asc' }]
              : [{ createdAt: 'desc' }, { id: 'asc' }];

    const [total, rows] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        orderBy,
        // hydrating by ids returns exactly those (<=100) rows; searching pages normally
        skip: ids ? undefined : (page - 1) * limit,
        take: ids ? 100 : limit,
        select: {
          id: true,
          name: true,
          slug: true,
          sku: true,
          thumbnail: true,
          isActive: true,
          isPublished: true,
          category: { select: { id: true, name: true } },
          brand: { select: { id: true, name: true } },
          variations: {
            select: {
              price: true,
              salePrice: true,
              inventory: { select: { quantity: true } },
            },
          },
        },
      }),
    ]);

    let list = rows;
    if (ids) {
      const byId = new Map(rows.map((r) => [r.id, r]));
      list = ids
        .map((id) => byId.get(id))
        .filter((r): r is (typeof rows)[number] => !!r);
    }

    const data = list.map((p) => {
      const prices = p.variations
        .map((v) => Number(v.price))
        .filter((n) => Number.isFinite(n));
      const sales = p.variations
        .map((v) => (v.salePrice === null ? NaN : Number(v.salePrice)))
        .filter((n) => Number.isFinite(n) && n > 0);
      return {
        id: p.id,
        name: p.name,
        slug: p.slug,
        sku: p.sku,
        thumbnail: p.thumbnail,
        isActive: p.isActive,
        isPublished: p.isPublished,
        category: p.category,
        brand: p.brand,
        variationCount: p.variations.length,
        price: prices.length ? Math.min(...prices) : null,
        salePrice: sales.length ? Math.min(...sales) : null,
        stock: p.variations.reduce(
          (sum, v) => sum + Math.max(0, v.inventory?.quantity ?? 0),
          0,
        ),
      };
    });

    return {
      data,
      meta: {
        total: ids ? data.length : total,
        page,
        limit,
        totalPages: ids ? 1 : Math.ceil(total / limit),
      },
    };
  }

  /**
   * The product list filters (search, category subtree, shop, brand, flags, price, stock status, dates...) as ONE Prisma
   * where. Used by findAll() and by the Phase 12A CSV export, so "export what I filtered" can never differ from the list.
   */
  async buildListWhere(
    query?: QueryProductsDto,
    options?: { publicOnly?: boolean },
  ): Promise<Prisma.ProductWhereInput> {
    const minPrice =
      query?.minPrice !== undefined ? Number(query.minPrice) : undefined;
    const maxPrice =
      query?.maxPrice !== undefined ? Number(query.maxPrice) : undefined;
    const minSalePrice =
      query?.minSalePrice !== undefined
        ? Number(query.minSalePrice)
        : undefined;
    const maxSalePrice =
      query?.maxSalePrice !== undefined
        ? Number(query.maxSalePrice)
        : undefined;

    let lowStockProductIds: string[] | undefined;
    if (query?.stockStatus === 'low_stock') {
      const rows = await this.prisma.$queryRaw<{ productId: string }[]>`
        SELECT DISTINCT pv."productId" AS "productId"
        FROM product_variations pv
        JOIN inventory i ON i."productVariationId" = pv.id
        WHERE i.quantity > 0 AND i.quantity <= i."lowStockThreshold"
      `;
      lowStockProductIds = rows.map((r) => r.productId);
    }

    const andConditions: Prisma.ProductWhereInput[] = [];

    if (query?.categoryId) {
      const subtree = await this.storeRelations.withDescendants(
        query.categoryId,
      );
      andConditions.push({
        categoryId: { in: subtree.length > 0 ? subtree : [query.categoryId] },
      });
    }
    if (query?.storeId) {
      andConditions.push({
        stores: {
          some: {
            storeId: query.storeId,
            ...(options?.publicOnly ? { store: { isActive: true } } : {}),
          },
        },
      });
    }
    if (query?.storeSlug) {
      andConditions.push({
        stores: { some: { store: { slug: query.storeSlug, isActive: true } } },
      });
    }
    if (query?.brandId) {
      andConditions.push(
        options?.publicOnly
          ? { brand: { id: query.brandId, isActive: true } }
          : { brandId: query.brandId },
      );
    }
    if (query?.brandSlug) {
      andConditions.push({ brand: { slug: query.brandSlug, isActive: true } });
    }
    if (query?.ids) {
      const ids = parseIdList(query.ids, 100);
      // An all-blank value must match nothing, not everything.
      andConditions.push({ id: { in: ids.length > 0 ? ids : ['__none__'] } });
    }
    if (query?.inActiveStore === 'true') {
      andConditions.push({ stores: { some: { store: { isActive: true } } } });
    }
    if (query?.search) {
      andConditions.push({
        OR: [
          { name: { contains: query.search, mode: 'insensitive' as const } },
          { slug: { contains: query.search, mode: 'insensitive' as const } },
          { sku: { contains: query.search, mode: 'insensitive' as const } },
          {
            category: {
              name: { contains: query.search, mode: 'insensitive' as const },
            },
          },
          {
            variations: {
              some: {
                sku: { contains: query.search, mode: 'insensitive' as const },
              },
            },
          },
        ],
      });
    }
    if (query?.isFeatured !== undefined) {
      andConditions.push({ isFeatured: this.parseBoolean(query.isFeatured) });
    }
    if (query?.isBestSelling !== undefined) {
      andConditions.push({
        isBestSelling: this.parseBoolean(query.isBestSelling),
      });
    }
    if (query?.isNew !== undefined) {
      andConditions.push({ isNew: this.parseBoolean(query.isNew) });
    }
    if (options?.publicOnly) {
      andConditions.push({ isActive: true, isPublished: true });
    } else if (query?.isActive !== undefined) {
      andConditions.push({ isActive: this.parseBoolean(query.isActive) });
    }
    if (minPrice !== undefined || maxPrice !== undefined) {
      andConditions.push({
        variations: {
          some: {
            ...(minPrice !== undefined && { price: { gte: minPrice } }),
            ...(maxPrice !== undefined && { price: { lte: maxPrice } }),
          },
        },
      });
    }
    if (minSalePrice !== undefined || maxSalePrice !== undefined) {
      andConditions.push({
        variations: {
          some: {
            salePrice: {
              not: null,
              ...(minSalePrice !== undefined && { gte: minSalePrice }),
              ...(maxSalePrice !== undefined && { lte: maxSalePrice }),
            },
          },
        },
      });
    }
    if (query?.stockStatus === 'in_stock') {
      andConditions.push({
        variations: { some: { inventory: { quantity: { gt: 0 } } } },
      });
    }
    if (query?.stockStatus === 'out_of_stock') {
      andConditions.push({
        variations: {
          every: {
            OR: [{ inventory: null }, { inventory: { quantity: { lte: 0 } } }],
          },
        },
      });
    }
    if (query?.stockStatus === 'low_stock') {
      andConditions.push({ id: { in: lowStockProductIds ?? [] } });
    }
    if (query?.hasCampaign !== undefined) {
      andConditions.push({
        campaigns: this.parseBoolean(query.hasCampaign)
          ? { some: {} }
          : { none: {} },
      });
    }
    if (query?.hasFlashSale !== undefined) {
      andConditions.push({
        flashSales: this.parseBoolean(query.hasFlashSale)
          ? { some: {} }
          : { none: {} },
      });
    }
    if (query?.createdFrom || query?.createdTo) {
      andConditions.push({
        createdAt: {
          ...(query.createdFrom && { gte: new Date(query.createdFrom) }),
          ...(query.createdTo && { lte: new Date(query.createdTo) }),
        },
      });
    }
    if (query?.updatedFrom || query?.updatedTo) {
      andConditions.push({
        updatedAt: {
          ...(query.updatedFrom && { gte: new Date(query.updatedFrom) }),
          ...(query.updatedTo && { lte: new Date(query.updatedTo) }),
        },
      });
    }
    if (query?.hasMultipleVariations !== undefined) {
      const grouped = await this.prisma.productVariation.groupBy({
        by: ['productId'],
        _count: { id: true },
      });
      const wantsMultiple = this.parseBoolean(query.hasMultipleVariations);
      const matchingIds = grouped
        .filter((g) => (wantsMultiple ? g._count.id > 1 : g._count.id <= 1))
        .map((g) => g.productId);
      andConditions.push({ id: { in: matchingIds } });
    }

    // PHASE 08A: never list the hidden historical-import placeholder (admin list, public list, export 'filtered' scope)
    andConditions.push(EXCLUDE_HISTORICAL_PLACEHOLDER);
    const where: Prisma.ProductWhereInput = { AND: andConditions };
    return where;
  }

  async findAll(query?: QueryProductsDto, options?: { publicOnly?: boolean }) {
    const page = Math.max(1, Math.floor(Number(query?.page)) || 1);
    const rawLimit = Math.max(1, Math.floor(Number(query?.limit)) || 10);
    const limit = options?.publicOnly
      ? Math.min(rawLimit, PUBLIC_MAX_LIMIT)
      : rawLimit;
    const skip = (page - 1) * limit;
    const now = new Date();
    const listSelect = options?.publicOnly
      ? buildPublicListSelect(now)
      : buildListSelect(now);

    const where = await this.buildListWhere(query, options);
    const sortBy = query?.sortBy ?? 'newest';

    if (
      sortBy === 'price_asc' ||
      sortBy === 'price_desc' ||
      sortBy === 'stock_asc' ||
      sortBy === 'stock_desc'
    ) {
      const all = await this.prisma.product.findMany({
        where,
        select: listSelect,
      });
      const sortKey = (p: (typeof all)[number]) =>
        sortBy === 'stock_asc' || sortBy === 'stock_desc'
          ? Math.min(
              ...p.variations.map((v) => v.inventory?.quantity ?? 0),
              Infinity,
            )
          : this.effectivePrice(p);
      const ascending = sortBy === 'price_asc' || sortBy === 'stock_asc';
      const sorted = [...all].sort((a, b) => {
        const diff = sortKey(a) - sortKey(b);
        return ascending ? diff : -diff;
      });
      const total = sorted.length;
      const data = sorted
        .slice(skip, skip + limit)
        .map((p) =>
          this.publicBrand(
            this.withEffectiveStockOnProducts(p) as any,
            options?.publicOnly,
          ),
        );

      return {
        data,
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      };
    }

    const orderBy: Prisma.ProductOrderByWithRelationInput =
      sortBy === 'best_selling'
        ? { isBestSelling: 'desc' }
        : sortBy === 'oldest'
          ? { createdAt: 'asc' }
          : sortBy === 'name_asc'
            ? { name: 'asc' }
            : sortBy === 'name_desc'
              ? { name: 'desc' }
              : sortBy === 'updated_desc'
                ? { updatedAt: 'desc' }
                : { createdAt: 'desc' };

    const [rawData, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        select: listSelect,
        skip,
        take: limit,
        orderBy,
      }),
      this.prisma.product.count({ where }),
    ]);

    const data = rawData.map((p) =>
      this.publicBrand(
        this.withEffectiveStockOnProducts(p) as any,
        options?.publicOnly,
      ),
    );

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * MINI PHASE 10 - ONE product in exactly the shape GET /products returns for the admin list (same select, same effective
   * stock / effective price resolution), so the Product List can replace a row with authoritative server state after an inline
   * price / stock save. Read-only.
   */
  async getAdminListRow(id: string) {
    const row = await this.prisma.product.findUnique({ where: { id }, select: buildListSelect(new Date()) });
    if (!row) throw new NotFoundException('Product not found');
    return this.withEffectiveStockOnProducts(row as any);
  }

  async getVariationReferences(productId: string) {
    const rows = await this.prisma.productVariation.findMany({
      where: { productId },
      select: {
        id: true,
        _count: {
          select: { purchaseItems: true, orderItems: true, cartItems: true },
        },
      },
    });
    return {
      data: rows.map((r) => ({
        variationId: r.id,
        purchaseItems: r._count.purchaseItems,
        orderItems: r._count.orderItems,
        cartItems: r._count.cartItems,
      })),
    };
  }

  async findOne(idOrSlug: string) {
    // single-flight + hedged read: concurrent misses share one query, and a slow Redis never delays the page
    const normalized = await this.redis.getOrSet(
      `product:${idOrSlug}`,
      300,
      async () => {
        const now = new Date();
        const product = await this.prisma.product.findFirst({
          where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
          include: {
            category: true,
            sizeChart: true,
            brand: true,
            stores: { include: { store: true } },
            variations: {
              include: {
                inventory: true,
                ...VARIATION_ATTRIBUTE_VALUES_INCLUDE,
              },
            },
            ...PRODUCT_ATTRIBUTE_INCLUDE,
            ...activePromotionsInclude(now),
          },
        });

        if (!product || isHistoricalPlaceholderSlug(product.slug)) throw new NotFoundException('Product not found');

        const normalized = this.productAttributes.shapeAdminProduct(
          this.withEffectiveStockOnProducts(product),
        );
        return normalized;
      },
    );
    return { data: normalized };
  }

  async findOnePublic(idOrSlug: string) {
    // single-flight + hedged read: concurrent misses share one query, and a slow Redis never delays the page
    const normalized = await this.redis.getOrSet(
      `product:public:${idOrSlug}`,
      300,
      async () => {
        const now = new Date();
        const product = await this.prisma.product.findFirst({
          where: {
            OR: [{ id: idOrSlug }, { slug: idOrSlug }],
            isActive: true,
            isPublished: true,
            ...EXCLUDE_HISTORICAL_PLACEHOLDER,
          },
          select: {
            id: true,
            name: true,
            slug: true,
            sku: true,
            shortDescription: true,
            longDescription: true,
            // Prompt 5–6: the product video (YouTube / direct file) is part of the
            // public Product Details experience.
            videoUrl: true,
            thumbnail: true,
            gallery: true,
            hasWarranty: true,
            warrantyMonths: true,
            metaTitle: true,
            metaDescription: true,
            metaTags: true,
            metaImage: true,
            canonicalUrl: true,
            isActive: true,
            isPublished: true,
            ...buildPublicDetailInclude(),
            ...activePromotionsInclude(now),
          },
        });

        if (!product) throw new NotFoundException('Product not found');

        // P6: rows saved before write-time sanitizing existed (or written by any
        // path that bypassed it) are cleaned on the way OUT as well, before
        // the result is cached — defence in depth for the dangerouslySetInnerHTML
        // render on the product page.
        const safeProduct = {
          ...product,
          shortDescription: sanitizeDescriptionHtml(product.shortDescription),
          longDescription: sanitizeDescriptionHtml(product.longDescription),
        };
        const normalized = this.productAttributes.shapePublicProduct(
          this.publicBrand(
            this.withEffectiveStockOnProducts(safeProduct) as any,
            true,
          ),
        );
        return normalized;
      },
    );
    return { data: normalized };
  }

  async remove(id: string) {
    await this.findOne(id);
    try {
      const deleted = await this.prisma.product.delete({ where: { id } });
      await this.invalidateListCache();
      // Open product pages re-read it, get a 404 and switch to "unavailable".
      this.productLive.publish(id);
      return deleted;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2003'
      ) {
        throw new ConflictException(
          'This product cannot be deleted because it has existing orders or purchase history.',
        );
      }
      throw err;
    }
  }

  private async invalidateListCache() {
    await this.redis.delByPattern('product:*');
  }
}
