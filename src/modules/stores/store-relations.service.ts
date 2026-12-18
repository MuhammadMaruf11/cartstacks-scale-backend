import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * SHOP ↔ CATEGORY ↔ BRAND ↔ PRODUCT RULES (Prompt 3.2) — single source of truth.
 *
 *  1. A Shop carries Categories (StoreCategory) and Brands (StoreBrand). The
 *     same Category/Brand record can belong to many Shops — never duplicated.
 *  2. Linking a Category to a Shop also makes ALL its descendants available in
 *     that Shop (the unlimited parent/child hierarchy is preserved). The set of
 *     categories usable in a Shop is therefore  linked nodes ∪ their descendants
 *     ("effective categories").
 *  3. A Product assigned to a Shop must satisfy, for EVERY Shop it is in:
 *       • its category node (Product.categoryId — ANY depth of the unlimited
 *         category tree) is an effective category of the Shop (if it has one);
 *       • its brand is linked to the Shop (if it has one).
 *     A product with no category / no brand is not constrained on that axis.
 *  4. The rule is enforced in the backend: on product create/update, when
 *     assigning products to a Shop, when un-linking a Category/Brand from a Shop
 *     and when a Category is moved to a new parent. Violations raise 409 with
 *     `code: 'SHOP_RELATION_MISMATCH'` and a readable message.
 */
export const SHOP_RELATION_MISMATCH = 'SHOP_RELATION_MISMATCH';

type Db = PrismaService | Prisma.TransactionClient;

export interface ProductRelationInput {
  categoryId?: string | null;
  brandId?: string | null;
}

export interface RelationViolation {
  storeId: string;
  productId: string;
  kind: 'category' | 'brand';
}

@Injectable()
export class StoreRelationsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The category node that decides whether a product fits a Shop. */
  deepestCategoryId(p: ProductRelationInput): string | null {
    return p.categoryId || null;
  }

  // -------------------------------------------------------------------------
  // Effective categories
  // -------------------------------------------------------------------------

  /** storeId -> Set of category ids usable in that Shop (linked + descendants). */
  async effectiveCategoryIds(
    storeIds: string[],
    db: Db = this.prisma,
  ): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>(storeIds.map((id) => [id, new Set()]));
    if (storeIds.length === 0) return out;

    const rows = await db.$queryRaw<{ storeId: string; categoryId: string }[]>(Prisma.sql`
      WITH RECURSIVE eff("storeId", "categoryId") AS (
        SELECT sc."storeId", sc."categoryId"
        FROM "store_categories" sc
        WHERE sc."storeId" IN (${Prisma.join(storeIds)})
        UNION
        SELECT e."storeId", c."id"
        FROM "categories" c
        JOIN eff e ON c."parentId" = e."categoryId"
      )
      SELECT "storeId", "categoryId" FROM eff
    `);
    for (const r of rows) out.get(r.storeId)?.add(r.categoryId);
    return out;
  }

  /**
   * ACTIVE categories each Shop covers (linked nodes + all their descendants,
   * any depth). One number per Shop, used wherever a Shop shows a category
   * count so it always agrees with the navigation tree and the filter.
   */
  async effectiveActiveCategoryCounts(
    storeIds: string[],
    db: Db = this.prisma,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>(storeIds.map((id) => [id, 0]));
    if (storeIds.length === 0) return out;
    const rows = await db.$queryRaw<{ storeId: string; n: bigint }[]>(Prisma.sql`
      WITH RECURSIVE eff("storeId", "categoryId") AS (
        SELECT sc."storeId", sc."categoryId"
        FROM "store_categories" sc
        WHERE sc."storeId" IN (${Prisma.join(storeIds)})
        UNION
        SELECT e."storeId", c."id"
        FROM "categories" c
        JOIN eff e ON c."parentId" = e."categoryId"
      )
      SELECT e."storeId" AS "storeId", COUNT(*)::bigint AS n
      FROM eff e
      JOIN "categories" c ON c."id" = e."categoryId" AND c."isActive" = true
      GROUP BY e."storeId"
    `);
    for (const r of rows) out.set(r.storeId, Number(r.n));
    return out;
  }

  /** The category plus all of its descendants. */
  async withDescendants(categoryId: string, db: Db = this.prisma): Promise<string[]> {
    const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      WITH RECURSIVE sub("id") AS (
        SELECT c."id" FROM "categories" c WHERE c."id" = ${categoryId}
        UNION
        SELECT c."id" FROM "categories" c JOIN sub s ON c."parentId" = s."id"
      )
      SELECT "id" FROM sub
    `);
    return rows.map((r) => r.id);
  }

  /** The given categories plus all their ancestors (used to keep cascading pickers navigable). */
  async withAncestors(categoryIds: string[], db: Db = this.prisma): Promise<Set<string>> {
    if (categoryIds.length === 0) return new Set();
    const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      WITH RECURSIVE anc("id", "parentId") AS (
        SELECT c."id", c."parentId" FROM "categories" c
        WHERE c."id" IN (${Prisma.join(categoryIds)})
        UNION
        SELECT c."id", c."parentId" FROM "categories" c
        JOIN anc a ON c."id" = a."parentId"
      )
      SELECT "id" FROM anc
    `);
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Options a product form may offer when the product is assigned to ALL of
   * `storeIds`: categories/brands valid for every one of those Shops.
   *  - categoryIds     : effective in every Shop (a deepest category must be one of these)
   *  - pathCategoryIds : those plus their ancestors (so cascading pickers can reach them)
   */
  async catalogOptions(storeIds: string[]) {
    if (storeIds.length === 0) {
      return { categoryIds: [] as string[], pathCategoryIds: [] as string[], brandIds: [] as string[] };
    }
    const eff = await this.effectiveCategoryIds(storeIds);
    let common: Set<string> | null = null;
    for (const id of storeIds) {
      const set = eff.get(id) ?? new Set<string>();
      common = common === null ? new Set(set) : new Set([...common].filter((x) => set.has(x)));
    }
    const categoryIds = [...(common ?? [])];
    const path = await this.withAncestors(categoryIds);

    const brandRows = await this.prisma.storeBrand.findMany({
      where: { storeId: { in: storeIds } },
      select: { storeId: true, brandId: true },
    });
    const perStore = new Map<string, Set<string>>();
    for (const r of brandRows) {
      if (!perStore.has(r.storeId)) perStore.set(r.storeId, new Set());
      perStore.get(r.storeId)!.add(r.brandId);
    }
    let brands: Set<string> | null = null;
    for (const id of storeIds) {
      const set = perStore.get(id) ?? new Set<string>();
      brands = brands === null ? new Set(set) : new Set([...brands].filter((x) => set.has(x)));
    }
    return {
      categoryIds,
      pathCategoryIds: [...path],
      brandIds: [...(brands ?? [])],
    };
  }

  // -------------------------------------------------------------------------
  // Validation — one product against a set of Shops
  // -------------------------------------------------------------------------

  /** Problems (human readable) of a product against the given Shops; [] when valid. */
  async problemsFor(
    product: ProductRelationInput,
    storeIds: string[],
    db: Db = this.prisma,
  ): Promise<{ storeId: string; kind: 'category' | 'brand'; message: string }[]> {
    if (storeIds.length === 0) return [];
    const deepest = this.deepestCategoryId(product);
    const [eff, stores, links, category, brand] = await Promise.all([
      deepest ? this.effectiveCategoryIds(storeIds, db) : Promise.resolve(new Map<string, Set<string>>()),
      db.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true } }),
      product.brandId
        ? db.storeBrand.findMany({
            where: { brandId: product.brandId, storeId: { in: storeIds } },
            select: { storeId: true },
          })
        : Promise.resolve([] as { storeId: string }[]),
      deepest ? db.category.findUnique({ where: { id: deepest }, select: { name: true } }) : null,
      product.brandId ? db.brand.findUnique({ where: { id: product.brandId }, select: { name: true } }) : null,
    ]);
    const nameOf = new Map(stores.map((s) => [s.id, s.name]));
    const brandStores = new Set(links.map((l) => l.storeId));

    const problems: { storeId: string; kind: 'category' | 'brand'; message: string }[] = [];
    for (const storeId of storeIds) {
      const shop = nameOf.get(storeId) ?? 'this shop';
      if (deepest && !eff.get(storeId)?.has(deepest)) {
        problems.push({
          storeId,
          kind: 'category',
          message: `The category “${category?.name ?? deepest}” is not available in ${shop}`,
        });
      }
      if (product.brandId && !brandStores.has(storeId)) {
        problems.push({
          storeId,
          kind: 'brand',
          message: `The brand “${brand?.name ?? product.brandId}” is not available in ${shop}`,
        });
      }
    }
    return problems;
  }

  /**
   * A stale quick-add / deleted record used to hit the foreign key and surface
   * as a generic 500. Reject it with a clear 400 instead. (Inactive brands and
   * shops are deliberately still assignable — an inactive shop is a valid
   * pre-launch / hidden outlet.)
   */
  private async assertBrandAndStoresExist(
    brandId: string | null | undefined,
    storeIds: string[],
    db: Db,
  ) {
    if (brandId) {
      const brand = await db.brand.findUnique({ where: { id: brandId }, select: { id: true } });
      if (!brand) throw new BadRequestException('The selected brand no longer exists');
    }
    const ids = Array.from(new Set(storeIds));
    if (ids.length > 0) {
      const count = await db.store.count({ where: { id: { in: ids } } });
      if (count !== ids.length) {
        throw new BadRequestException('One or more selected shops no longer exist');
      }
    }
  }

  /** Throws 409 SHOP_RELATION_MISMATCH when the product doesn't fit every given Shop. */
  async assertProductFitsStores(
    product: ProductRelationInput,
    storeIds: string[],
    db: Db = this.prisma,
  ) {
    await this.assertBrandAndStoresExist(product.brandId, storeIds, db);
    const problems = await this.problemsFor(product, storeIds, db);
    if (problems.length === 0) return;
    throw new ConflictException({
      code: SHOP_RELATION_MISMATCH,
      message:
        problems.map((p) => p.message).join('; ') +
        '. Link it to the shop first, or choose a different category/brand.',
      details: problems,
    });
  }

  // -------------------------------------------------------------------------
  // Guards for removing / moving things that products depend on
  // -------------------------------------------------------------------------

  /** Products (in a Shop) whose deepest category is not effective there. */
  async categoryViolations(
    db: Db,
    opts: { storeId?: string; categoryIds?: string[] } = {},
  ): Promise<RelationViolation[]> {
    const storeCond = opts.storeId ? Prisma.sql`AND ps."storeId" = ${opts.storeId}` : Prisma.empty;
    const catCond =
      opts.categoryIds && opts.categoryIds.length > 0
        ? Prisma.sql`AND p."categoryId" IN (${Prisma.join(opts.categoryIds)})`
        : Prisma.empty;
    const seedCond = opts.storeId ? Prisma.sql`WHERE sc."storeId" = ${opts.storeId}` : Prisma.empty;

    const rows = await db.$queryRaw<{ storeId: string; productId: string }[]>(Prisma.sql`
      WITH RECURSIVE eff("storeId", "categoryId") AS (
        SELECT sc."storeId", sc."categoryId" FROM "store_categories" sc ${seedCond}
        UNION
        SELECT e."storeId", c."id" FROM "categories" c JOIN eff e ON c."parentId" = e."categoryId"
      )
      SELECT ps."storeId" AS "storeId", p."id" AS "productId"
      FROM "product_stores" ps
      JOIN "products" p ON p."id" = ps."productId"
      WHERE p."categoryId" IS NOT NULL
        ${storeCond}
        ${catCond}
        AND NOT EXISTS (
          SELECT 1 FROM eff e
          WHERE e."storeId" = ps."storeId"
            AND e."categoryId" = p."categoryId"
        )
      LIMIT 50
    `);
    return rows.map((r) => ({ ...r, kind: 'category' as const }));
  }

  /** Products (in a Shop) whose brand is not linked to that Shop. */
  async brandViolations(
    db: Db,
    opts: { storeId?: string; brandId?: string } = {},
  ): Promise<RelationViolation[]> {
    const storeCond = opts.storeId ? Prisma.sql`AND ps."storeId" = ${opts.storeId}` : Prisma.empty;
    const brandCond = opts.brandId ? Prisma.sql`AND p."brandId" = ${opts.brandId}` : Prisma.empty;
    const rows = await db.$queryRaw<{ storeId: string; productId: string }[]>(Prisma.sql`
      SELECT ps."storeId" AS "storeId", p."id" AS "productId"
      FROM "product_stores" ps
      JOIN "products" p ON p."id" = ps."productId"
      WHERE p."brandId" IS NOT NULL
        ${storeCond}
        ${brandCond}
        AND NOT EXISTS (
          SELECT 1 FROM "store_brands" sb
          WHERE sb."storeId" = ps."storeId" AND sb."brandId" = p."brandId"
        )
      LIMIT 50
    `);
    return rows.map((r) => ({ ...r, kind: 'brand' as const }));
  }

  /**
   * Call INSIDE a transaction after the change was applied: if it left any
   * product with an invalid category/brand, throw so the whole change rolls back.
   */
  async assertNoViolations(
    db: Db,
    scope: { storeId?: string; categoryIds?: string[]; brandId?: string; check: 'category' | 'brand' },
    what: string,
  ) {
    const violations =
      scope.check === 'category'
        ? await this.categoryViolations(db, { storeId: scope.storeId, categoryIds: scope.categoryIds })
        : await this.brandViolations(db, { storeId: scope.storeId, brandId: scope.brandId });
    if (violations.length === 0) return;
    const products = new Set(violations.map((v) => v.productId)).size;
    throw new ConflictException({
      code: SHOP_RELATION_MISMATCH,
      message: `${what}: ${products}${violations.length >= 50 ? '+' : ''} product(s) in the affected shop(s) still use it. Remove those products from the shop or change their ${scope.check} first.`,
      details: violations,
    });
  }
}
