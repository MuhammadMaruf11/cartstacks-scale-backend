/* eslint-disable prettier/prettier */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { cleanKeywords, cleanText, toSlug } from '../../common/utils/slug.util';
import { parseIdList } from '../../common/utils/dto-transforms';
import { CreateStoreDto } from './dto/create-store.dto';
import { QueryStoresDto } from './dto/store-relations.dto';
import { UpdateStoreDto } from './dto/update-store.dto';
import { StoreRelationsService, SHOP_RELATION_MISMATCH } from './store-relations.service';

const NAME_TAKEN = 'A shop/store with this name already exists';
const SLUG_TAKEN = 'This slug is already used by another shop';

const PUBLIC_PRODUCT = { isActive: true, isPublished: true } as const;

export interface CategoryNode {
  id: string;
  name: string;
  slug: string;
  image: string | null;
  productCount: number;
  children: CategoryNode[];
}

// PRODUCT & CATALOG PHASE, section C3 — Store == Shop / Branch / Business
// Outlet. Prompt 3.2 turns it into a full storefront identity that owns
// Products, Categories and Brands (see store-relations.service.ts for the
// relationship rules). It is still NOT a warehouse/inventory-location
// concept: nothing here ever touches Inventory.quantity or
// ProductVariation.stock.
@Injectable()
export class StoresService {
  private readonly logger = new Logger(StoresService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly relations: StoreRelationsService,
    private readonly redis: RedisService,
  ) {}

  // Cached product payloads embed the product's shops — drop them whenever
  // shop membership changes.
  // A purge failure must not turn an already-committed write into an error
  // (the entries expire on their own TTL anyway).
  private async invalidateProductCache() {
    try {
      await this.redis.delByPattern('product:*');
    } catch (err) {
      this.logger.warn(`Product cache purge failed: ${(err as Error).message}`);
    }
  }

  // ===========================================================================
  // CRUD
  // ===========================================================================

  async create(dto: CreateStoreDto) {
    const name = dto.name.trim();
    const slug = dto.slug ? dto.slug : toSlug(name);
    if (!slug) {
      throw new BadRequestException('Name must contain at least one letter or number');
    }
    await this.assertUnique({ name, slug });

    try {
      return await this.prisma.store.create({
        data: {
          ...this.cleanFields(dto),
          name,
          slug,
          isActive: dto.isActive ?? true,
        },
      });
    } catch (err) {
      // Two simultaneous quick-adds can both pass the check above; the DB
      // unique indexes are the final guard.
      throw this.mapUniqueError(err);
    }
  }

  /** Optional text fields: trimmed; blank => null (so they can be cleared on update). */
  private cleanFields(dto: Partial<CreateStoreDto>) {
    return {
      ...(dto.description !== undefined && { description: cleanText(dto.description) }),
      ...(dto.logo !== undefined && { logo: cleanText(dto.logo) }),
      ...(dto.coverImage !== undefined && { coverImage: cleanText(dto.coverImage) }),
      ...(dto.bannerImage !== undefined && { bannerImage: cleanText(dto.bannerImage) }),
      ...(dto.address !== undefined && { address: cleanText(dto.address) }),
      ...(dto.phone !== undefined && { phone: cleanText(dto.phone) }),
      ...(dto.email !== undefined && { email: cleanText(dto.email) }),
      ...(dto.seoTitle !== undefined && { seoTitle: cleanText(dto.seoTitle) }),
      ...(dto.seoDescription !== undefined && { seoDescription: cleanText(dto.seoDescription) }),
      ...(dto.seoKeywords !== undefined && { seoKeywords: cleanKeywords(dto.seoKeywords) }),
      ...(dto.seoImage !== undefined && { seoImage: cleanText(dto.seoImage) }),
      ...(dto.canonicalUrl !== undefined && { canonicalUrl: cleanText(dto.canonicalUrl) }),
      ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
    };
  }

  // Admin list: search + pagination + status + sort, with real counts.
  async findAll(params?: QueryStoresDto) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const and: Prisma.StoreWhereInput[] = [];
    if (params?.search) {
      and.push({
        OR: [
          { name: { contains: params.search, mode: 'insensitive' } },
          { slug: { contains: params.search, mode: 'insensitive' } },
        ],
      });
    }
    if (params?.isActive !== undefined) and.push({ isActive: params.isActive });
    const ids = parseIdList(params?.ids);
    if (ids.length > 0) and.push({ id: { in: ids } });
    const where: Prisma.StoreWhereInput = and.length ? { AND: and } : {};

    const orderBy: Prisma.StoreOrderByWithRelationInput[] =
      params?.sortBy === 'name'
        ? [{ name: 'asc' }]
        : params?.sortBy === 'newest'
          ? [{ createdAt: 'desc' }]
          : params?.sortBy === 'oldest'
            ? [{ createdAt: 'asc' }]
            : params?.sortBy === 'updated'
              ? [{ updatedAt: 'desc' }]
              : params?.sortBy === 'products'
                ? [{ products: { _count: 'desc' } }, { name: 'asc' }]
                : [{ sortOrder: 'asc' }, { name: 'asc' }];

    const [rows, total] = await Promise.all([
      this.prisma.store.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: { _count: { select: { products: true, categories: true, brands: true } } },
      }),
      this.prisma.store.count({ where }),
    ]);

    // `_count.categories` = categories LINKED to the shop; a linked parent also
    // covers its whole subtree, so also report how many categories the shop
    // actually covers (same number the storefront navigation shows).
    const covered = await this.relations.effectiveActiveCategoryCounts(rows.map((r) => r.id));
    const data = rows.map((r) => ({ ...r, coveredCategoryCount: covered.get(r.id) ?? 0 }));

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const store = await this.prisma.store.findUnique({
      where: { id },
      include: {
        _count: { select: { products: true, categories: true, brands: true } },
        categories: {
          select: {
            category: { select: { id: true, name: true, slug: true, parentId: true, isActive: true } },
          },
        },
        brands: {
          select: { brand: { select: { id: true, name: true, slug: true, logo: true, isActive: true } } },
        },
      },
    });
    if (!store) throw new NotFoundException('Shop/store not found');
    const { categories, brands, ...rest } = store;
    const covered = await this.relations.effectiveActiveCategoryCounts([id]);
    return {
      ...rest,
      coveredCategoryCount: covered.get(id) ?? 0,
      categories: categories.map((c) => c.category),
      brands: brands.map((b) => b.brand),
    };
  }

  async update(id: string, dto: UpdateStoreDto) {
    const existing = await this.prisma.store.findUnique({
      where: { id },
      select: { id: true, name: true, slug: true },
    });
    if (!existing) throw new NotFoundException('Shop/store not found');

    let nextName: string | undefined;
    let nextSlug: string | undefined;
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!toSlug(name)) {
        throw new BadRequestException('Name must contain at least one letter or number');
      }
      if (name !== existing.name) nextName = name;
    }
    // The slug is the public URL: NOT silently regenerated when the name
    // changes (that used to break existing links); it changes only when the
    // admin sends a different slug on purpose.
    if (dto.slug && dto.slug !== existing.slug) nextSlug = dto.slug;

    await this.assertUnique({ name: nextName, slug: nextSlug }, id);

    try {
      const updated = await this.prisma.store.update({
        where: { id },
        data: {
          ...this.cleanFields(dto),
          ...(nextName ? { name: nextName } : {}),
          ...(nextSlug ? { slug: nextSlug } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });
      await this.invalidateProductCache();
      return updated;
    } catch (err) {
      throw this.mapUniqueError(err);
    }
  }

  // No hard delete — same reasoning as BrandsService.remove(): a store is
  // linked to products, categories and brands, and deleting it would silently
  // detach all of them. Deactivating hides it from the storefront and is
  // reversible (PATCH isActive: true).
  async remove(id: string) {
    const existing = await this.prisma.store.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new NotFoundException('Shop/store not found');
    const updated = await this.prisma.store.update({ where: { id }, data: { isActive: false } });
    await this.invalidateProductCache();
    return updated;
  }

  // ===========================================================================
  // Catalog options for the product form
  // ===========================================================================

  /** Categories/brands valid for a product assigned to ALL the given shops. */
  async catalogOptions(storeIdsCsv: string) {
    const ids = parseIdList(storeIdsCsv, 51);
    if (ids.length > 50) throw new BadRequestException('Too many shops');
    return this.relations.catalogOptions(ids);
  }

  // ===========================================================================
  // Shop ↔ Category / Brand links
  // ===========================================================================

  /**
   * Replace the Shop's category links. Removing a link is refused (409,
   * transactionally rolled back) while products in that Shop still depend on
   * it. Linking a category also covers all of its descendants.
   */
  async setCategories(storeId: string, categoryIds: string[]) {
    await this.assertStoreExists(storeId);
    const wanted = Array.from(new Set(categoryIds));
    await this.assertAllExist('category', wanted);

    await this.prisma.$transaction(async (tx) => {
      await tx.storeCategory.deleteMany({ where: { storeId, categoryId: { notIn: wanted } } });
      if (wanted.length > 0) {
        await tx.storeCategory.createMany({
          data: wanted.map((categoryId) => ({ storeId, categoryId })),
          skipDuplicates: true,
        });
      }
      await this.relations.assertNoViolations(
        tx,
        { storeId, check: 'category' },
        'Cannot remove that category from the shop',
      );
    });
    await this.invalidateProductCache();
    return this.findOne(storeId);
  }

  async setBrands(storeId: string, brandIds: string[]) {
    await this.assertStoreExists(storeId);
    const wanted = Array.from(new Set(brandIds));
    await this.assertAllExist('brand', wanted);

    await this.prisma.$transaction(async (tx) => {
      await tx.storeBrand.deleteMany({ where: { storeId, brandId: { notIn: wanted } } });
      if (wanted.length > 0) {
        await tx.storeBrand.createMany({
          data: wanted.map((brandId) => ({ storeId, brandId })),
          skipDuplicates: true,
        });
      }
      await this.relations.assertNoViolations(
        tx,
        { storeId, check: 'brand' },
        'Cannot remove that brand from the shop',
      );
    });
    await this.invalidateProductCache();
    return this.findOne(storeId);
  }

  // ---- reverse direction (from the Category / Brand screens) ---------------

  async storesForCategory(categoryId: string) {
    const links = await this.prisma.storeCategory.findMany({
      where: { categoryId },
      select: { store: { select: { id: true, name: true, slug: true, isActive: true, logo: true } } },
    });
    return { data: links.map((l) => l.store) };
  }

  async storesForBrand(brandId: string) {
    const links = await this.prisma.storeBrand.findMany({
      where: { brandId },
      select: { store: { select: { id: true, name: true, slug: true, isActive: true, logo: true } } },
    });
    const counts = await this.prisma.productStore.groupBy({
      by: ['storeId'],
      where: { product: { brandId } },
      _count: { _all: true },
    });
    const byStore = new Map(counts.map((c) => [c.storeId, c._count._all]));
    return {
      data: links.map((l) => ({ ...l.store, productCount: byStore.get(l.store.id) ?? 0 })),
    };
  }

  /** Replace the set of Shops a Category belongs to (no duplicate Category records). */
  async setStoresForCategory(categoryId: string, storeIds: string[]) {
    const cat = await this.prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } });
    if (!cat) throw new NotFoundException('Category not found');
    const wanted = Array.from(new Set(storeIds));
    await this.assertAllExist('store', wanted);

    const touched = await this.prisma.$transaction(async (tx) => {
      const before = await tx.storeCategory.findMany({ where: { categoryId }, select: { storeId: true } });
      const removed = before.map((b) => b.storeId).filter((id) => !wanted.includes(id));
      await tx.storeCategory.deleteMany({ where: { categoryId, storeId: { notIn: wanted } } });
      if (wanted.length > 0) {
        await tx.storeCategory.createMany({
          data: wanted.map((storeId) => ({ storeId, categoryId })),
          skipDuplicates: true,
        });
      }
      for (const storeId of removed) {
        await this.relations.assertNoViolations(
          tx,
          { storeId, check: 'category' },
          'Cannot remove this category from a shop',
        );
      }
      return wanted;
    });
    await this.invalidateProductCache();
    return this.storesForCategory(categoryId).then((r) => ({ ...r, touched: touched.length }));
  }

  async setStoresForBrand(brandId: string, storeIds: string[]) {
    const brand = await this.prisma.brand.findUnique({ where: { id: brandId }, select: { id: true } });
    if (!brand) throw new NotFoundException('Brand not found');
    const wanted = Array.from(new Set(storeIds));
    await this.assertAllExist('store', wanted);

    await this.prisma.$transaction(async (tx) => {
      const before = await tx.storeBrand.findMany({ where: { brandId }, select: { storeId: true } });
      const removed = before.map((b) => b.storeId).filter((id) => !wanted.includes(id));
      await tx.storeBrand.deleteMany({ where: { brandId, storeId: { notIn: wanted } } });
      if (wanted.length > 0) {
        await tx.storeBrand.createMany({
          data: wanted.map((storeId) => ({ storeId, brandId })),
          skipDuplicates: true,
        });
      }
      for (const storeId of removed) {
        await this.relations.assertNoViolations(
          tx,
          { storeId, brandId, check: 'brand' },
          'Cannot remove this brand from a shop',
        );
      }
    });
    await this.invalidateProductCache();
    return this.storesForBrand(brandId);
  }

  // ===========================================================================
  // Shop products
  // ===========================================================================

  async listProducts(storeId: string, q: { page?: number; limit?: number; search?: string }) {
    await this.assertStoreExists(storeId);
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const where: Prisma.ProductWhereInput = {
      stores: { some: { storeId } },
      ...(q.search
        ? {
            OR: [
              { name: { contains: q.search, mode: 'insensitive' } },
              { sku: { contains: q.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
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
        },
      }),
      this.prisma.product.count({ where }),
    ]);
    return { data: rows, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * Assign products to a Shop. Each product's deepest category and brand must
   * already belong to the Shop; otherwise 409 (SHOP_RELATION_MISMATCH) — unless
   * `autoAssociate` is set, in which case the missing category/brand links are
   * created in the same transaction.
   */
  async addProducts(storeId: string, productIds: string[], autoAssociate = false) {
    await this.assertStoreExists(storeId);
    const ids = Array.from(new Set(productIds));
    if (ids.length === 0) throw new BadRequestException('Select at least one product');

    const products = await this.prisma.product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        categoryId: true,
        brandId: true,
      },
    });
    if (products.length !== ids.length) throw new BadRequestException('One or more products no longer exist');

    await this.prisma.$transaction(async (tx) => {
      const eff = (await this.relations.effectiveCategoryIds([storeId], tx)).get(storeId) ?? new Set<string>();
      const brandLinks = new Set(
        (await tx.storeBrand.findMany({ where: { storeId }, select: { brandId: true } })).map((b) => b.brandId),
      );

      const missingCategories = new Set<string>();
      const missingBrands = new Set<string>();
      const details: { productId: string; name: string; problem: string }[] = [];
      for (const p of products) {
        const deepest = this.relations.deepestCategoryId(p);
        if (deepest && !eff.has(deepest)) {
          missingCategories.add(deepest);
          details.push({ productId: p.id, name: p.name, problem: 'category' });
        }
        if (p.brandId && !brandLinks.has(p.brandId)) {
          missingBrands.add(p.brandId);
          details.push({ productId: p.id, name: p.name, problem: 'brand' });
        }
      }

      if (details.length > 0 && !autoAssociate) {
        const names = Array.from(new Set(details.map((d) => d.name))).slice(0, 5).join(', ');
        throw new ConflictException({
          code: SHOP_RELATION_MISMATCH,
          message: `${new Set(details.map((d) => d.productId)).size} product(s) use a category or brand this shop doesn't carry yet (${names}). Link them to the shop first, or add the products together with their category/brand.`,
          details,
          canAutoAssociate: true,
        });
      }

      if (missingCategories.size > 0) {
        await tx.storeCategory.createMany({
          data: [...missingCategories].map((categoryId) => ({ storeId, categoryId })),
          skipDuplicates: true,
        });
      }
      if (missingBrands.size > 0) {
        await tx.storeBrand.createMany({
          data: [...missingBrands].map((brandId) => ({ storeId, brandId })),
          skipDuplicates: true,
        });
      }
      await tx.productStore.createMany({
        data: ids.map((productId) => ({ productId, storeId })),
        skipDuplicates: true,
      });
    });

    await this.invalidateProductCache();
    return { added: ids.length, shopId: storeId };
  }

  async removeProducts(storeId: string, productIds: string[]) {
    await this.assertStoreExists(storeId);
    const res = await this.prisma.productStore.deleteMany({
      where: { storeId, productId: { in: productIds } },
    });
    await this.invalidateProductCache();
    return { removed: res.count, shopId: storeId };
  }

  // ===========================================================================
  // Public (storefront)
  // ===========================================================================

  async findPublicList(q: { page?: number; limit?: number; search?: string }) {
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 12, 48);
    const where: Prisma.StoreWhereInput = {
      isActive: true,
      ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.store.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          logo: true,
          coverImage: true,
          _count: {
            select: {
              products: { where: { product: PUBLIC_PRODUCT } },
              brands: { where: { brand: { isActive: true } } },
            },
          },
        },
      }),
      this.prisma.store.count({ where }),
    ]);
    // Category count = ACTIVE categories the shop covers (linked nodes + all
    // descendants), identical to what the shop page's navigation lists.
    const covered = await this.relations.effectiveActiveCategoryCounts(rows.map((r) => r.id));
    const data = rows.map((r) => ({
      ...r,
      _count: { ...r._count, categories: covered.get(r.id) ?? 0 },
    }));
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * One active Shop with its OWN category tree and brands — the data a Shop
   * page needs for scoped navigation. Inactive/unknown => 404.
   */
  async findPublicBySlug(slug: string) {
    const store = await this.prisma.store.findFirst({
      where: { slug, isActive: true },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        logo: true,
        coverImage: true,
        bannerImage: true,
        address: true,
        phone: true,
        email: true,
        seoTitle: true,
        seoDescription: true,
        seoKeywords: true,
        seoImage: true,
        canonicalUrl: true,
        _count: { select: { products: { where: { product: PUBLIC_PRODUCT } } } },
      },
    });
    if (!store) throw new NotFoundException('Shop not found');

    const eff = (await this.relations.effectiveCategoryIds([store.id])).get(store.id) ?? new Set<string>();
    const cats = eff.size
      ? await this.prisma.category.findMany({
          where: { id: { in: [...eff] }, isActive: true },
          select: { id: true, name: true, slug: true, parentId: true, image: true, sortOrder: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        })
      : [];
    const byParent = new Map<string | null, typeof cats>();
    for (const c of cats) {
      // A node whose parent isn't available in this shop is a top-level entry.
      const key = c.parentId && eff.has(c.parentId) ? c.parentId : null;
      byParent.set(key, [...(byParent.get(key) ?? []), c]);
    }

    // Public products of this shop per category node (direct)…
    const direct = await this.prisma.product.groupBy({
      by: ['categoryId'],
      where: { categoryId: { not: null }, stores: { some: { storeId: store.id } }, ...PUBLIC_PRODUCT },
      _count: { _all: true },
    });
    const directCount = new Map(direct.map((d) => [d.categoryId as string, d._count._all]));

    const build = (parent: string | null): CategoryNode[] =>
      (byParent.get(parent) ?? []).map((c) => {
        const children = build(c.id);
        return {
          id: c.id,
          name: c.name,
          slug: c.slug,
          image: c.image,
          productCount:
            (directCount.get(c.id) ?? 0) + children.reduce((sum, ch) => sum + ch.productCount, 0),
          children,
        };
      });
    const tree: CategoryNode[] = build(null);

    const brandLinks = await this.prisma.storeBrand.findMany({
      where: { storeId: store.id, brand: { isActive: true } },
      select: { brand: { select: { id: true, name: true, slug: true, logo: true } } },
    });
    const counts = await this.prisma.product.groupBy({
      by: ['brandId'],
      where: { brandId: { not: null }, stores: { some: { storeId: store.id } }, ...PUBLIC_PRODUCT },
      _count: { _all: true },
    });
    const countByBrand = new Map(counts.map((c) => [c.brandId as string, c._count._all]));

    const { _count, ...rest } = store;
    return {
      ...rest,
      productCount: _count.products,
      categoryCount: cats.length, // active categories the shop covers (all depths)
      categories: tree,
      brands: brandLinks
        .map((l) => ({ ...l.brand, productCount: countByBrand.get(l.brand.id) ?? 0 }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  // ===========================================================================
  // helpers
  // ===========================================================================

  /** Case-insensitive name + slug uniqueness (the DB index on name is case-sensitive). */
  private async assertUnique(next: { name?: string; slug?: string }, excludeId?: string) {
    const or: Prisma.StoreWhereInput[] = [];
    if (next.name) or.push({ name: { equals: next.name, mode: 'insensitive' } });
    if (next.slug) or.push({ slug: next.slug });
    if (or.length === 0) return;
    const clash = await this.prisma.store.findFirst({
      where: { OR: or, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { slug: true },
    });
    if (!clash) return;
    if (next.slug && clash.slug === next.slug) throw new ConflictException(SLUG_TAKEN);
    throw new ConflictException(NAME_TAKEN);
  }

  private mapUniqueError(err: unknown): unknown {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const target = JSON.stringify(err.meta?.target ?? '');
      return new ConflictException(target.includes('slug') ? SLUG_TAKEN : NAME_TAKEN);
    }
    return err;
  }

  private async assertStoreExists(id: string) {
    const s = await this.prisma.store.findUnique({ where: { id }, select: { id: true } });
    if (!s) throw new NotFoundException('Shop/store not found');
  }

  private async assertAllExist(kind: 'category' | 'brand' | 'store', ids: string[]) {
    if (ids.length === 0) return;
    const where = { id: { in: ids } };
    const count =
      kind === 'category'
        ? await this.prisma.category.count({ where })
        : kind === 'brand'
          ? await this.prisma.brand.count({ where })
          : await this.prisma.store.count({ where });
    if (count !== ids.length) throw new BadRequestException(`One or more ${kind}s no longer exist`);
  }
}