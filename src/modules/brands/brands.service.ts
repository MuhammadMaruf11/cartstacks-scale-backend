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
import { CreateBrandDto, QueryBrandsDto, QueryPublicBrandsDto } from './dto/create-brand.dto';
import { UpdateBrandDto } from './dto/update-brand.dto';

const PUBLIC_PRODUCT = { isActive: true, isPublished: true } as const;

const NAME_TAKEN = 'A brand with this name already exists';
const SLUG_TAKEN = 'This slug is already used by another brand';

// Brand is a one-to-many with Product (see schema.prisma). Prompt 4.0 adds
// editable slugs, SEO/social fields, sorting and cache invalidation.
//
// DELETION POLICY: there is intentionally NO hard delete. A brand is referenced
// by products (onDelete: SetNull would silently detach them) and linked to
// shops. `remove()` DEACTIVATES: the brand disappears from the storefront and
// from public filters/payloads, every product keeps its brandId, and it can be
// re-activated at any time.
@Injectable()
export class BrandsService {
  private readonly logger = new Logger(BrandsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // Cached product payloads embed the product's brand {id, name, slug}; drop
  // them whenever a brand's public identity or visibility changes. A purge
  // failure must not turn a committed write into an error (TTL expires anyway).
  private async invalidateProductCache() {
    try {
      await this.redis.delByPattern('product:*');
    } catch (err) {
      this.logger.warn(`Product cache purge failed: ${(err as Error).message}`);
    }
  }

  async create(dto: CreateBrandDto) {
    const name = dto.name.trim();
    const slug = dto.slug ? dto.slug : toSlug(name);
    if (!slug) {
      throw new BadRequestException('Name must contain at least one letter or number');
    }
    await this.assertUnique({ name, slug });

    try {
      return await this.prisma.brand.create({
        data: {
          name,
          slug,
          description: cleanText(dto.description) ?? undefined,
          logo: cleanText(dto.logo) ?? undefined,
          isActive: dto.isActive ?? true,
          seoTitle: cleanText(dto.seoTitle) ?? undefined,
          seoDescription: cleanText(dto.seoDescription) ?? undefined,
          seoKeywords: cleanKeywords(dto.seoKeywords) ?? [],
          seoImage: cleanText(dto.seoImage) ?? undefined,
          canonicalUrl: cleanText(dto.canonicalUrl) ?? undefined,
        },
      });
    } catch (err) {
      // Two simultaneous quick-adds can both pass the check above; the DB
      // unique indexes are the final guard.
      throw this.mapUniqueError(err);
    }
  }

  async findAll(q: QueryBrandsDto = {}) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;

    const and: Prisma.BrandWhereInput[] = [];
    if (q.search) {
      and.push({
        OR: [
          { name: { contains: q.search, mode: 'insensitive' } },
          { slug: { contains: q.search, mode: 'insensitive' } },
        ],
      });
    }
    if (q.isActive !== undefined) and.push({ isActive: q.isActive });
    const ids = parseIdList(q.ids);
    if (ids.length > 0) and.push({ id: { in: ids } });
    // "valid for EVERY selected shop" — one `some` per shop (AND semantics).
    for (const storeId of parseIdList(q.storeIds, 50)) {
      and.push({ stores: { some: { storeId } } });
    }
    const where: Prisma.BrandWhereInput = and.length ? { AND: and } : {};

    const orderBy: Prisma.BrandOrderByWithRelationInput[] =
      q.sortBy === 'newest'
        ? [{ createdAt: 'desc' }]
        : q.sortBy === 'oldest'
          ? [{ createdAt: 'asc' }]
          : q.sortBy === 'updated'
            ? [{ updatedAt: 'desc' }]
            : q.sortBy === 'products'
              ? [{ products: { _count: 'desc' } }, { name: 'asc' }]
              : q.sortBy === 'shops'
                ? [{ stores: { _count: 'desc' } }, { name: 'asc' }]
                : [{ name: 'asc' }];

    const [data, total] = await Promise.all([
      this.prisma.brand.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy,
        include: { _count: { select: { products: true, stores: true } } },
      }),
      this.prisma.brand.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { id },
      include: { _count: { select: { products: true, stores: true } } },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    // An active brand is only PUBLIC while at least one ACTIVE shop carries it;
    // the admin screen uses this to explain why a brand page may be missing.
    const activeShopCount = await this.prisma.storeBrand.count({
      where: { brandId: id, store: { isActive: true } },
    });
    return { ...brand, activeShopCount };
  }

  async update(id: string, dto: UpdateBrandDto) {
    const existing = await this.prisma.brand.findUnique({
      where: { id },
      select: { id: true, name: true, slug: true },
    });
    if (!existing) throw new NotFoundException('Brand not found');

    const data: Prisma.BrandUpdateInput = {};
    let nextName: string | undefined;
    let nextSlug: string | undefined;

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!toSlug(name)) {
        throw new BadRequestException('Name must contain at least one letter or number');
      }
      if (name !== existing.name) {
        data.name = name;
        nextName = name;
      }
    }
    // The slug is the public URL: it is NOT silently regenerated when the name
    // changes (that used to break existing links); it changes only when the
    // admin sends a different slug on purpose.
    if (dto.slug && dto.slug !== existing.slug) {
      data.slug = dto.slug;
      nextSlug = dto.slug;
    }

    await this.assertUnique({ name: nextName, slug: nextSlug }, id);

    if (dto.description !== undefined) data.description = cleanText(dto.description);
    if (dto.logo !== undefined) data.logo = cleanText(dto.logo);
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.seoTitle !== undefined) data.seoTitle = cleanText(dto.seoTitle);
    if (dto.seoDescription !== undefined) data.seoDescription = cleanText(dto.seoDescription);
    if (dto.seoKeywords !== undefined) data.seoKeywords = cleanKeywords(dto.seoKeywords);
    if (dto.seoImage !== undefined) data.seoImage = cleanText(dto.seoImage);
    if (dto.canonicalUrl !== undefined) data.canonicalUrl = cleanText(dto.canonicalUrl);

    try {
      const updated = await this.prisma.brand.update({ where: { id }, data });
      await this.invalidateProductCache();
      return updated;
    } catch (err) {
      throw this.mapUniqueError(err);
    }
  }

  // See DELETION POLICY above. Idempotent.
  async remove(id: string) {
    const existing = await this.prisma.brand.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new NotFoundException('Brand not found');
    const updated = await this.prisma.brand.update({ where: { id }, data: { isActive: false } });
    await this.invalidateProductCache();
    return updated;
  }

  // ---------------------------------------------------------------------------
  // PUBLIC (storefront). A brand is publicly visible only when it is active AND
  // carried by at least one ACTIVE shop.
  // ---------------------------------------------------------------------------
  async findPublicList(q: QueryPublicBrandsDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 24;
    const where: Prisma.BrandWhereInput = {
      isActive: true,
      stores: { some: { store: { isActive: true } } },
      ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.brand.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          logo: true,
          stores: {
            where: { store: { isActive: true } },
            select: { store: { select: { id: true, name: true, slug: true } } },
          },
        },
      }),
      this.prisma.brand.count({ where }),
    ]);

    const counts = rows.length
      ? await this.prisma.product.groupBy({
          by: ['brandId'],
          where: {
            brandId: { in: rows.map((r) => r.id) },
            stores: { some: { store: { isActive: true } } },
            ...PUBLIC_PRODUCT,
          },
          _count: { _all: true },
        })
      : [];
    const byBrand = new Map(counts.map((c) => [c.brandId as string, c._count._all]));

    return {
      data: rows.map(({ stores, ...b }) => ({
        ...b,
        shops: stores.map((s) => s.store),
        productCount: byBrand.get(b.id) ?? 0,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findPublicBySlug(slug: string) {
    const brand = await this.prisma.brand.findFirst({
      where: { slug, isActive: true, stores: { some: { store: { isActive: true } } } },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        logo: true,
        seoTitle: true,
        seoDescription: true,
        seoKeywords: true,
        seoImage: true,
        canonicalUrl: true,
        stores: {
          where: { store: { isActive: true } },
          select: { store: { select: { id: true, name: true, slug: true, logo: true } } },
        },
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');

    const shops = brand.stores.map((s) => s.store);
    const [counts, productCount] = await Promise.all([
      this.prisma.productStore.groupBy({
        by: ['storeId'],
        where: {
          storeId: { in: shops.map((s) => s.id) },
          product: { brandId: brand.id, ...PUBLIC_PRODUCT },
        },
        _count: { _all: true },
      }),
      this.prisma.product.count({
        where: {
          brandId: brand.id,
          ...PUBLIC_PRODUCT,
          stores: { some: { store: { isActive: true } } },
        },
      }),
    ]);
    const byShop = new Map(counts.map((c) => [c.storeId, c._count._all]));
    const { stores: _stores, ...rest } = brand;
    return {
      ...rest,
      productCount,
      shops: shops.map((s) => ({ ...s, productCount: byShop.get(s.id) ?? 0 })),
    };
  }

  /** Case-insensitive name + slug uniqueness (the DB index on name is case-sensitive). */
  private async assertUnique(next: { name?: string; slug?: string }, excludeId?: string) {
    const or: Prisma.BrandWhereInput[] = [];
    if (next.name) or.push({ name: { equals: next.name, mode: 'insensitive' } });
    if (next.slug) or.push({ slug: next.slug });
    if (or.length === 0) return;
    const clash = await this.prisma.brand.findFirst({
      where: { OR: or, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { name: true, slug: true },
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
}
