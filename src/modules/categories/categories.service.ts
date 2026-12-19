/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { cleanText } from '../../common/utils/slug.util';
import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CloudinaryService } from '../../common/services/cloudinary.service';
import { StoreRelationsService } from '../stores/store-relations.service';
import { CreateCategoryDto } from './dto/create-categories.dto';
import { UpdateCategoryDto } from './dto/update-categories.dto';

const CACHE_KEY_TREE = 'categories:tree';
const CACHE_KEY_MENU = 'categories:menu:v2'; // v2: recursive children (old cached shape had groups/items)
const CACHE_TTL = 60 * 30;

type RawCategoryNode = {
  id: string;
  name: string;
  slug: string;
  children?: RawCategoryNode[];
};

@Injectable()
export class CategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly cloudinary: CloudinaryService,
    private readonly storeRelations: StoreRelationsService,
  ) {}

  async create(dto: CreateCategoryDto, imageFile?: any) {
    // UNLIMITED TREE: the parent can be ANY existing category at any depth.
    if (dto.parentId) {
      const parent = await this.prisma.category.findUnique({
        where: { id: dto.parentId },
        select: { id: true },
      });
      if (!parent) throw new BadRequestException('Parent category not found');
    }
    const existing = await this.prisma.category.findFirst({
      where: { parentId: dto.parentId ?? null, slug: dto.slug },
    });
    if (existing)
      throw new ConflictException('Slug already in use under this parent');

    // Image is optional either way: a real uploaded file takes precedence,
    // otherwise fall back to whatever URL string (if any) was sent directly
    // — keeps existing JSON-only API consumers working unchanged.
    const image = imageFile
      ? await this.cloudinary.uploadImage(imageFile, 'categories')
      : dto.image;

    const category = await this.prisma.category.create({
      data: {
        ...dto,
        image,
        canonicalUrl: cleanText(dto.canonicalUrl) ?? null,
      },
    });
    await this.invalidateCache();
    return category;
  }

  async findAll(params?: {
    page?: number;
    limit?: number;
    search?: string;
    parentId?: string | null;
    rootOnly?: boolean;
  }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    let parentIdCondition: any = undefined;

    if (params?.rootOnly) {
      parentIdCondition = null;
    } else if (params?.parentId !== undefined) {
      parentIdCondition = params.parentId ? params.parentId : null;
    } else if (!params?.search) {
      parentIdCondition = null;
    }

    const whereClause: any = {
      ...(params?.search
        ? { name: { contains: params.search, mode: 'insensitive' } }
        : {}),
      ...(parentIdCondition !== undefined
        ? { parentId: parentIdCondition }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.category.findMany({
        where: whereClause,
        include: {
          parent: { select: { id: true, name: true, slug: true } },
          _count: { select: { children: true } },
        },
        skip,
        take: limit,
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.category.count({ where: whereClause }),
    ]);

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

  // ---------------------------------------------------------------------------
  // UNLIMITED CATEGORY TREE (Prompt 3.3) — the tree is built in memory from ONE
  // flat query by following parentId, so there is no fixed depth anywhere
  // (the previous version nested exactly three levels of `include`).
  // ---------------------------------------------------------------------------

  private nest<T extends { id: string; parentId: string | null }>(
    rows: T[],
  ): (T & { children: any[] })[] {
    const byParent = new Map<string | null, T[]>();
    for (const r of rows) {
      byParent.set(r.parentId, [...(byParent.get(r.parentId) ?? []), r]);
    }
    const seen = new Set<string>(); // safety net against a pre-existing cycle
    const build = (parent: string | null): (T & { children: any[] })[] =>
      (byParent.get(parent) ?? [])
        .filter((r) => !seen.has(r.id) && (seen.add(r.id), true))
        .map((r) => ({ ...r, children: build(r.id) }));
    return build(null);
  }

  /** Public tree: ACTIVE categories only; a child of an inactive parent is hidden with it. */
  async findTree() {
    return this.redis.getOrSet(CACHE_KEY_TREE, CACHE_TTL, async () => {
      const rows = await this.prisma.category.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      });
      return this.nest(rows);
    });
  }

  /**
   * Admin tree: EVERY category (active or not) at any depth, with product
   * counts — `productCount` (assigned to the node) and `totalProducts`
   * (node + all descendants, the number selecting it lists).
   */
  async findAdminTree() {
    const [rows, counts] = await Promise.all([
      this.prisma.category.findMany({
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.product.groupBy({
        by: ['categoryId'],
        where: { categoryId: { not: null } },
        _count: { _all: true },
      }),
    ]);
    const direct = new Map(
      counts.map((c) => [c.categoryId as string, c._count._all]),
    );
    const tree = this.nest(rows);
    const decorate = (node: any): { total: number; descendants: number } => {
      let total = direct.get(node.id) ?? 0;
      let descendants = 0;
      for (const child of node.children) {
        const r = decorate(child);
        total += r.total;
        descendants += 1 + r.descendants;
      }
      node.productCount = direct.get(node.id) ?? 0;
      node.totalProducts = total;
      node.descendantCount = descendants;
      return { total, descendants };
    };
    tree.forEach(decorate);
    return tree;
  }

  /** Header menu: recursive `children` of any depth (name + slug only). */
  async findMenu() {
    return this.redis.getOrSet(CACHE_KEY_MENU, CACHE_TTL, async () => {
      const tree = (await this.findTree()) as RawCategoryNode[];
      const slim = (n: RawCategoryNode): any => ({
        name: n.name,
        slug: n.slug,
        children: (n.children ?? []).map(slim),
      });
      return tree.map(slim);
    });
  }

  async findOne(idOrSlug: string) {
    const category = await this.prisma.category.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      include: {
        parent: true,
        children: {
          include: {
            children: true,
          },
        },
        categoryBanners: { where: { isActive: true } },
      },
    });
    if (!category) throw new NotFoundException('Category not found');

    // Breadcrumb: root → … → parent, any depth (walks up parentId).
    const ancestors: { id: string; name: string; slug: string }[] = [];
    const seen = new Set<string>([category.id]);
    let cursor = category.parentId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const row = await this.prisma.category.findUnique({
        where: { id: cursor },
        select: { id: true, name: true, slug: true, parentId: true },
      });
      if (!row) break;
      ancestors.unshift({ id: row.id, name: row.name, slug: row.slug });
      cursor = row.parentId;
    }
    return { ...category, ancestors };
  }

  // Walks UP from `newParentId` following each ancestor's own parentId; if
  // that walk ever reaches `categoryId` itself, the new parent is either
  // categoryId itself or one of categoryId's own descendants — either way,
  // making it categoryId's parent would create a cycle. `seen` is a plain
  // safety net against looping forever if the tree somehow already
  // contains a cycle from before this check existed.
  private async assertNoCycle(categoryId: string, newParentId: string) {
    if (newParentId === categoryId) {
      throw new BadRequestException('A category cannot be its own parent.');
    }
    let cursor: string | null = newParentId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === categoryId) {
        throw new BadRequestException(
          'This would create a circular category relationship — the selected parent is a descendant of this category.',
        );
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const parentRow: { parentId: string | null } | null =
        await this.prisma.category.findUnique({
          where: { id: cursor },
          select: { parentId: true },
        });
      cursor = parentRow?.parentId ?? null;
    }
  }

  async update(id: string, dto: UpdateCategoryDto, imageFile?: any) {
    const current = await this.findOne(id);
    const nextParentId =
      dto.parentId !== undefined ? (dto.parentId ?? null) : current.parentId;
    const nextSlug = dto.slug ?? current.slug;

    // CATEGORY HIERARCHY CYCLE PREVENTION (Product & Catalog phase,
    // section C4) — the Category model's `parentId` self-relation already
    // supports arbitrary depth (see schema.prisma), but nothing previously
    // stopped a category from being set as its own parent, or as the
    // parent of one of its own ancestors (an indirect cycle) — either
    // would turn the tree into a loop and break every recursive
    // read (findTree()/findMenu() below, the public category routes, and
    // any future breadcrumb/ancestor-path logic). Only checked when the
    // parent is actually changing to a new non-null value — a no-op
    // update or clearing the parent (making it top-level) can't create a
    // cycle.
    if (nextParentId !== null && nextParentId !== current.parentId) {
      const parentExists = await this.prisma.category.findUnique({
        where: { id: nextParentId },
        select: { id: true },
      });
      if (!parentExists)
        throw new BadRequestException('Parent category not found');
      await this.assertNoCycle(id, nextParentId);
    }

    if (nextParentId !== current.parentId || nextSlug !== current.slug) {
      const conflict = await this.prisma.category.findFirst({
        where: { parentId: nextParentId, slug: nextSlug, NOT: { id } },
      });
      if (conflict)
        throw new ConflictException('Slug already in use under this parent');
    }

    // A newly uploaded file replaces the image. Otherwise, editing without
    // touching the image must leave the existing one alone — only overwrite
    // it if the caller explicitly sent a new `image` URL string (e.g. a
    // non-file API consumer); an absent field must not clear it.
    const image = imageFile
      ? await this.cloudinary.uploadImage(imageFile, 'categories')
      : dto.image;

    const data = {
      ...dto,
      ...(image !== undefined && { image }),
      // '' clears the override (NULL); undefined leaves it untouched
      ...(dto.canonicalUrl !== undefined && {
        canonicalUrl: cleanText(dto.canonicalUrl) ?? null,
      }),
    };
    let updated;
    if (nextParentId !== current.parentId) {
      // SHOP ECOSYSTEM (Prompt 3.2): moving a category changes which shops it
      // is "effective" in (a shop that linked the OLD parent no longer covers
      // it). Apply the move and verify, in one transaction, that no product
      // that uses this category (or a descendant) in a shop is left invalid —
      // otherwise roll the move back.
      updated = await this.prisma.$transaction(async (tx) => {
        const result = await tx.category.update({ where: { id }, data });
        const subtree = await this.storeRelations.withDescendants(id, tx);
        await this.storeRelations.assertNoViolations(
          tx,
          { check: 'category', categoryIds: subtree },
          'Cannot move this category',
        );
        return result;
      });
    } else {
      updated = await this.prisma.category.update({ where: { id }, data });
    }
    await this.invalidateCache();
    return updated;
  }

  async remove(id: string) {
    await this.findOne(id);
    const deleted = await this.prisma.category.delete({ where: { id } });
    await this.invalidateCache();
    return deleted;
  }

  private async invalidateCache() {
    await this.redis.del(CACHE_KEY_TREE);
    await this.redis.del(CACHE_KEY_MENU);
  }
}
