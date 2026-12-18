import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, Prisma, ReviewImage, ReviewImageStatus } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { CloudinaryService } from '../../media-storage/cloudinary.service';
import { cloudinaryVariant, sniffImage } from '../../common/utils/image-sniff.util';
import { PrismaService } from '../../prisma/prisma.service';
import { cleanText } from '../../common/utils/slug.util';
import {
  AdminQueryReviewsDto,
  CreateReviewDto,
  QueryReviewsDto,
  UpdateReviewDto,
} from './dto/review.dto';

// A purchase is "verified" when the customer has an order of this product in
// COMPLETED status (shown to customers as "Delivered"). Cancelled / returned /
// refunded / failed-delivery orders do NOT qualify.
const VERIFIED_ORDER_STATUS: OrderStatus = OrderStatus.COMPLETED;

const NOT_ELIGIBLE =
  'You can only review products from a completed (delivered) order of your own.';
const ALREADY_REVIEWED = 'You have already reviewed this product.';

export type ReviewEligibilityReason = 'ELIGIBLE' | 'NO_COMPLETED_PURCHASE' | 'ALREADY_REVIEWED';

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  // ---------------------------------------------------------------- helpers

  /** "Rahim Khan" -> "Rahim K."; the full account name is never exposed. */
  private displayName(name?: string | null): string {
    const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'Customer';
    if (parts.length === 1) return parts[0];
    return `${parts[0]} ${parts[parts.length - 1].charAt(0).toUpperCase()}.`;
  }

  /** The completed order (most recent) that verifies this customer bought the product. */
  private async findVerifyingOrderId(customerId: string, productId: string) {
    const item = await this.prisma.orderItem.findFirst({
      where: {
        productId,
        order: { customerId, status: VERIFIED_ORDER_STATUS },
      },
      orderBy: { order: { createdAt: 'desc' } },
      select: { orderId: true },
    });
    return item?.orderId ?? null;
  }

  private async assertProductExists(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');
  }

  // ------------------------------------------------------------ eligibility

  async getEligibility(customerId: string, productId: string) {
    await this.assertProductExists(productId);
    const existing = await this.prisma.review.findUnique({
      where: { customerId_productId: { customerId, productId } },
      select: {
        id: true,
        rating: true,
        title: true,
        comment: true,
        createdAt: true,
        updatedAt: true,
        images: { orderBy: { createdAt: 'asc' }, select: { id: true, url: true, status: true } },
      },
    });
    if (existing) {
      return {
        eligible: false,
        reason: 'ALREADY_REVIEWED' as ReviewEligibilityReason,
        review: { ...existing, images: existing.images.map((i) => this.shapeImage(i)) },
      };
    }
    const orderId = await this.findVerifyingOrderId(customerId, productId);
    return orderId
      ? { eligible: true, reason: 'ELIGIBLE' as ReviewEligibilityReason, review: null }
      : { eligible: false, reason: 'NO_COMPLETED_PURCHASE' as ReviewEligibilityReason, review: null };
  }

  // ----------------------------------------------------------------- create

  async create(customerId: string, dto: CreateReviewDto) {
    await this.assertProductExists(dto.productId);

    // Server-side verification — never trusts anything the client says about
    // having bought the product.
    const orderId = await this.findVerifyingOrderId(customerId, dto.productId);
    if (!orderId) throw new ForbiddenException(NOT_ELIGIBLE);

    const dup = await this.prisma.review.findUnique({
      where: { customerId_productId: { customerId, productId: dto.productId } },
      select: { id: true },
    });
    if (dup) throw new ConflictException(ALREADY_REVIEWED);

    const user = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { name: true },
    });

    try {
      const review = await this.prisma.review.create({
        data: {
          productId: dto.productId,
          customerId,
          orderId,
          rating: dto.rating,
          title: cleanText(dto.title) ?? null,
          comment: cleanText(dto.comment) ?? null,
          reviewerName: this.displayName(user?.name),
        },
        select: this.ownReviewSelect,
      });
      return review;
    } catch (err) {
      // Two simultaneous submissions can both pass the check above; the
      // unique (customerId, productId) index is the final guard.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(ALREADY_REVIEWED);
      }
      throw err;
    }
  }

  // ----------------------------------------------------------- edit own one

  async updateOwn(customerId: string, id: string, dto: UpdateReviewDto) {
    const existing = await this.prisma.review.findFirst({
      where: { id, customerId },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('Review not found');

    return this.prisma.review.update({
      where: { id },
      data: {
        ...(dto.rating !== undefined && { rating: dto.rating }),
        ...(dto.title !== undefined && { title: cleanText(dto.title) }),
        ...(dto.comment !== undefined && { comment: cleanText(dto.comment) }),
      },
      select: this.ownReviewSelect,
    });
  }

  private readonly ownReviewSelect = {
    id: true,
    productId: true,
    rating: true,
    title: true,
    comment: true,
    reviewerName: true,
    isVisible: true,
    createdAt: true,
    updatedAt: true,
  } satisfies Prisma.ReviewSelect;

  // ------------------------------------------------------- public (product)

  async listForProduct(productId: string, q: QueryReviewsDto) {
    // Only PUBLIC (active + published) products expose reviews.
    const product = await this.prisma.product.findFirst({
      where: { id: productId, isActive: true, isPublished: true },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');

    const page = q.page ?? 1;
    const limit = q.limit ?? 10;
    const where: Prisma.ReviewWhereInput = { productId, isVisible: true };

    const [rows, total, agg, dist] = await Promise.all([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          rating: true,
          title: true,
          comment: true,
          reviewerName: true,
          createdAt: true,
          // ONLY approved photos are ever public (one batched query for the whole page)
          images: {
            where: { status: ReviewImageStatus.APPROVED },
            orderBy: { createdAt: 'asc' },
            take: 4,
            select: { id: true, url: true, width: true, height: true },
          },
        },
      }),
      this.prisma.review.count({ where }),
      this.prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
      this.prisma.review.groupBy({ by: ['rating'], where, _count: { _all: true } }),
    ]);

    const distribution: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    dist.forEach((d) => {
      if (d.rating >= 1 && d.rating <= 5) distribution[d.rating as 1 | 2 | 3 | 4 | 5] = d._count._all;
    });

    return {
      summary: {
        count: agg._count._all,
        // one decimal is plenty for display
        average: agg._avg.rating ? Math.round(agg._avg.rating * 10) / 10 : 0,
        distribution,
      },
      // every review is, by construction, from a verified completed purchase
      data: rows.map((r) => ({
        ...r,
        images: r.images.map((i) => this.shapeImage(i)),
        verifiedPurchase: true,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // ------------------------------------------------------- customer (mine)

  async listMine(customerId: string, q: QueryReviewsDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 10;
    const where: Prisma.ReviewWhereInput = { customerId };
    const [rows, total] = await Promise.all([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          ...this.ownReviewSelect,
          product: { select: { id: true, name: true, slug: true, thumbnail: true, isActive: true, isPublished: true } },
          // the owner sees all of their own photos with their moderation status
          images: { orderBy: { createdAt: 'asc' }, select: { id: true, url: true, status: true } },
        },
      }),
      this.prisma.review.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({ ...r, images: r.images.map((i) => this.shapeImage(i)) })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  /** Delivered products the customer has not reviewed yet (public products only, so links work). */
  async pendingForCustomer(customerId: string) {
    const rows = await this.prisma.orderItem.findMany({
      where: {
        order: { customerId, status: VERIFIED_ORDER_STATUS },
        product: { isActive: true, isPublished: true, reviews: { none: { customerId } } },
      },
      distinct: ['productId'],
      orderBy: { order: { createdAt: 'desc' } },
      take: 50,
      select: {
        product: { select: { id: true, name: true, slug: true, thumbnail: true } },
        order: { select: { id: true, orderNumber: true, createdAt: true } },
      },
    });
    return { data: rows.map((r) => ({ product: r.product, order: r.order })) };
  }

  // ----------------------------------------------------------- review images

  // Thumbnail for lists/galleries and a bounded "display" size for the viewer; the stored
  // original is never sent to browsers by default.
  private shapeImage<T extends { url: string }>(img: T) {
    return {
      ...img,
      thumbUrl: cloudinaryVariant(img.url, 'c_fill,w_160,h_160,q_auto,f_auto'),
      displayUrl: cloudinaryVariant(img.url, 'c_limit,w_1200,q_auto,f_auto'),
    };
  }

  private static readonly MAX_IMAGES_PER_REVIEW = 4;
  private static readonly MAX_IMAGE_BYTES = 3 * 1024 * 1024;

  /**
   * Customer attaches photos to THEIR OWN review (which itself required a verified completed
   * purchase). Validated by real file content, size and count; stored via the existing Cloudinary
   * pipeline (re-encoded and dimension-capped there). New images are PENDING until an admin
   * approves them, so nothing unreviewed is ever public.
   */
  async addImages(customerId: string, reviewId: string, files: Express.Multer.File[]) {
    if (!files?.length) throw new BadRequestException('No images uploaded');
    const review = await this.prisma.review.findFirst({
      where: { id: reviewId, customerId },
      select: { id: true },
    });
    if (!review) throw new NotFoundException('Review not found');

    const existing = await this.prisma.reviewImage.count({
      where: { reviewId, status: { not: ReviewImageStatus.REJECTED } },
    });
    if (existing + files.length > ReviewsService.MAX_IMAGES_PER_REVIEW) {
      throw new BadRequestException(`A review can have at most ${ReviewsService.MAX_IMAGES_PER_REVIEW} photos`);
    }
    for (const f of files) {
      if (f.size > ReviewsService.MAX_IMAGE_BYTES) throw new BadRequestException('Each photo must be 3 MB or smaller');
      if (!sniffImage(f.buffer)) throw new BadRequestException('Only JPEG, PNG or WebP photos are allowed');
    }

    const created: ReviewImage[] = [];
    try {
      for (const f of files) {
        const up = await this.cloudinary.uploadBuffer(f.buffer, 'reviews');
        try {
          created.push(
            await this.prisma.reviewImage.create({
              data: {
                reviewId,
                publicId: up.publicId,
                url: up.secureUrl,
                width: up.width ?? null,
                height: up.height ?? null,
                bytes: up.bytes ?? null,
              },
            }),
          );
        } catch (err) {
          await this.cloudinary.destroy(up.publicId).catch(() => undefined);
          throw err;
        }
      }
    } catch (err) {
      // all-or-nothing: do not leave a half-uploaded batch behind
      await Promise.all(
        created.map(async (c) => {
          await this.cloudinary.destroy(c.publicId).catch(() => undefined);
          await this.prisma.reviewImage.delete({ where: { id: c.id } }).catch(() => undefined);
        }),
      );
      throw err;
    }
    return { data: created.map((c) => this.shapeImage({ id: c.id, url: c.url, status: c.status })) };
  }

  async removeOwnImage(customerId: string, reviewId: string, imageId: string) {
    const img = await this.prisma.reviewImage.findFirst({
      where: { id: imageId, reviewId, review: { customerId } },
      select: { id: true, publicId: true },
    });
    if (!img) throw new NotFoundException('Photo not found');
    await this.prisma.reviewImage.delete({ where: { id: img.id } });
    await this.cloudinary.destroy(img.publicId).catch(() => undefined);
    return { id: img.id };
  }

  // Moderation of a single photo. Never touches the review itself or its verified status.
  async setImageStatus(imageId: string, status: ReviewImageStatus) {
    const img = await this.prisma.reviewImage.findUnique({ where: { id: imageId }, select: { id: true } });
    if (!img) throw new NotFoundException('Photo not found');
    return this.prisma.reviewImage.update({ where: { id: imageId }, data: { status } });
  }

  // ------------------------------------------------------------ moderation

  async listAdmin(q: AdminQueryReviewsDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const where: Prisma.ReviewWhereInput = {
      ...(q.productId ? { productId: q.productId } : {}),
      ...(q.rating ? { rating: q.rating } : {}),
      ...(q.isVisible !== undefined ? { isVisible: q.isVisible } : {}),
      ...(q.search
        ? {
            OR: [
              { comment: { contains: q.search, mode: 'insensitive' } },
              { title: { contains: q.search, mode: 'insensitive' } },
              { reviewerName: { contains: q.search, mode: 'insensitive' } },
              { product: { name: { contains: q.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          product: { select: { id: true, name: true, slug: true } },
          customer: { select: { id: true, name: true, email: true } },
          images: { orderBy: { createdAt: 'asc' } },
        },
      }),
      this.prisma.review.count({ where }),
    ]);
    return {
      data: data.map((r) => ({ ...r, images: r.images.map((i) => this.shapeImage(i)) })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async setVisibility(id: string, isVisible: boolean) {
    const existing = await this.prisma.review.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new NotFoundException('Review not found');
    return this.prisma.review.update({ where: { id }, data: { isVisible } });
  }

  async remove(id: string) {
    const existing = await this.prisma.review.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new NotFoundException('Review not found');
    // collect Cloudinary ids first: the rows cascade-delete with the review
    const images = await this.prisma.reviewImage.findMany({ where: { reviewId: id }, select: { publicId: true } });
    await this.prisma.review.delete({ where: { id } });
    await Promise.all(images.map((i) => this.cloudinary.destroy(i.publicId).catch(() => undefined)));
    return { id };
  }
}