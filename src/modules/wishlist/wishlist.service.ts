/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import { QueryProductsDto } from '../products/dto/query-products.dto';
import { QueryWishlistDto } from './dto/wishlist.dto';

// Hard ceiling per customer so the table can't grow unbounded.
export const WISHLIST_MAX_ITEMS = 200;

// WISHLIST (Prompt 5–6) — one row per (customer, product), keyed by the
// authenticated customer's id from the JWT (never from the request body).
@Injectable()
export class WishlistService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
  ) {}

  /** Just the product ids (newest first) — drives the heart state on cards/PDP. */
  async ids(customerId: string) {
    const rows = await this.prisma.wishlistItem.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: WISHLIST_MAX_ITEMS,
      select: { productId: true },
    });
    return { data: rows.map((r) => r.productId) };
  }

  /**
   * The wishlist page. Available products come back in the EXACT shape of the
   * public product list (so the existing ProductCard/mapper render them); a
   * saved product that is no longer public (deactivated / unpublished /
   * deleted from the storefront) is returned with `available: false` so the
   * customer can see and remove it instead of it silently vanishing.
   */
  async list(customerId: string, q: QueryWishlistDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 12;
    const where: Prisma.WishlistItemWhereInput = { customerId };

    const [rows, total] = await Promise.all([
      this.prisma.wishlistItem.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: { id: true, productId: true, createdAt: true },
      }),
      this.prisma.wishlistItem.count({ where }),
    ]);

    let byId = new Map<string, any>();
    if (rows.length > 0) {
      const res = await this.products.findAll(
        {
          ids: rows.map((r) => r.productId).join(','),
          limit: String(rows.length),
        } as unknown as QueryProductsDto,
        { publicOnly: true },
      );
      byId = new Map((res.data as any[]).map((p) => [p.id, p]));
    }

    const missingIds = rows
      .filter((r) => !byId.has(r.productId))
      .map((r) => r.productId);
    const names = missingIds.length
      ? await this.prisma.product.findMany({
          where: { id: { in: missingIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(names.map((n) => [n.id, n.name]));

    const data = rows.map((r) => {
      const product = byId.get(r.productId) ?? null;
      const inStock = product
        ? (product.variations ?? []).some(
            (v: any) => Number(v.stock ?? v.inventory?.quantity ?? 0) > 0,
          )
        : false;
      return {
        id: r.id,
        productId: r.productId,
        addedAt: r.createdAt,
        available: !!product,
        inStock,
        productName: product?.name ?? nameById.get(r.productId) ?? null,
        product,
      };
    });

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Idempotent: adding a product that is already saved succeeds without a duplicate. */
  async add(customerId: string, productId: string) {
    // Only products a visitor can actually see may be saved.
    const product = await this.prisma.product.findFirst({
      where: { id: productId, isActive: true, isPublished: true },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('This product is not available.');

    // CAPACITY RACE (Pre-V1 stabilization): "count, then create" lets N
    // simultaneous adds for the same customer all see count < max and all
    // insert. A transaction-scoped Postgres advisory lock keyed on the customer
    // serialises concurrent adds FOR THAT CUSTOMER ONLY (other customers are not
    // blocked) and is released automatically at commit/rollback — no schema
    // change. The unique (customerId, productId) index still guards duplicates.
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wishlist:' + customerId}))`;

        const existing = await tx.wishlistItem.findUnique({
          where: { customerId_productId: { customerId, productId } },
          select: { id: true },
        });
        if (existing) return { productId, added: false };

        const count = await tx.wishlistItem.count({ where: { customerId } });
        if (count >= WISHLIST_MAX_ITEMS) {
          throw new BadRequestException(
            `Your wishlist is full (${WISHLIST_MAX_ITEMS} items). Remove something to add more.`,
          );
        }

        await tx.wishlistItem.create({ data: { customerId, productId } });
        return { productId, added: true };
      });
    } catch (err) {
      // A concurrent identical request created it first — still a success.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        return { productId, added: false };
      }
      throw err;
    }
  }

  /** Idempotent: removing something that isn't saved is not an error. */
  async remove(customerId: string, productId: string) {
    await this.prisma.wishlistItem.deleteMany({
      where: { customerId, productId },
    });
    return { productId, removed: true };
  }
}
