import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ProductLiveService } from './product-live.service';
import { ProductsService } from './products.service';
import { InlinePriceDto, InlineStockDto } from './dto/inline-edit.dto';
import { checkWholePrice } from '../../common/utils/integer-price.util';
import { checkExpectedNumber, checkWholeQuantity } from './product-inline-edit.util';
import {
  applyInlinePrice,
  applyInlineStock,
  InlineRequestIdConflictError,
  InlineRuleError,
  InlineStaleError,
  InlineVariationNotFoundError,
} from './product-inline-edit.tx';

// MINI PHASE 10 - Product List inline Price & Stock. Authorization is enforced by the controller
// (@RequireAllPermissions); validation, stale detection, idempotency and the stock ledger are enforced HERE and in the .tx helper.
@Injectable()
export class ProductInlineEditService {
  private readonly logger = new Logger(ProductInlineEditService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly productLive: ProductLiveService,
    private readonly products: ProductsService,
  ) {}

  async updatePrice(productId: string, variationId: string, dto: InlinePriceDto, actorId: string | null) {
    const price = checkWholePrice(dto.price);
    if (!price.ok) throw new BadRequestException({ message: [`price ${price.reason}`], error: 'Bad Request', statusCode: 400 });
    const expected = checkExpectedNumber(dto.expectedPrice);
    if (!expected.ok) throw new BadRequestException('expectedPrice must be the current price shown in the list');
    const finalPrice = dto.finalPrice === undefined ? undefined : checkWholePrice(dto.finalPrice);
    if (finalPrice && !finalPrice.ok) throw new BadRequestException({ message: [`finalPrice ${finalPrice.reason}`], error: 'Bad Request', statusCode: 400 });
    const expectedFinal = dto.expectedFinalPrice === undefined ? undefined : checkExpectedNumber(dto.expectedFinalPrice);
    if (expectedFinal && !expectedFinal.ok) throw new BadRequestException('expectedFinalPrice must be the current final price shown in the list');
    if (finalPrice?.ok && finalPrice.value > price.value) throw new BadRequestException('finalPrice cannot exceed price');
    if ((dto.finalPrice === undefined) !== (dto.expectedFinalPrice === undefined)) throw new BadRequestException('finalPrice and expectedFinalPrice must be provided together');

    let result: Awaited<ReturnType<typeof applyInlinePrice>>;
    try {
      result = await this.prisma.$transaction((tx) =>
        applyInlinePrice(tx as any, { productId, variationId, price: price.value, expectedPrice: expected.value, finalPrice: finalPrice?.ok ? finalPrice.value : undefined, expectedFinalPrice: expectedFinal?.ok ? expectedFinal.value : undefined, actorId }),
      );
    } catch (err) {
      throw await this.mapError(err, productId);
    }
    if (result.changed) await this.afterCommit(productId);
    return { changed: result.changed, replayed: false, variationId, product: await this.products.getAdminListRow(productId) };
  }

  async updateStock(productId: string, variationId: string, dto: InlineStockDto, actorId: string | null) {
    const qty = checkWholeQuantity(dto.quantity);
    if (!qty.ok) throw new BadRequestException({ message: [`quantity ${qty.reason}`], error: 'Bad Request', statusCode: 400 });
    const expected = checkExpectedNumber(dto.expectedQuantity);
    if (!expected.ok) throw new BadRequestException('expectedQuantity must be the current stock shown in the list');

    let result: Awaited<ReturnType<typeof applyInlineStock>>;
    try {
      result = await this.prisma.$transaction((tx) =>
        applyInlineStock(tx as any, {
          productId,
          variationId,
          quantity: qty.value,
          expectedQuantity: expected.value,
          requestId: dto.requestId,
          note: dto.note,
          actorId,
        }),
      );
    } catch (err) {
      throw await this.mapError(err, productId);
    }
    if (result.changed) await this.afterCommit(productId);
    return { changed: result.changed, replayed: result.replayed, variationId, product: await this.products.getAdminListRow(productId) };
  }

  /** Same invalidation the flags / product edit paths use; a cache failure after COMMIT must not turn a saved change into an error. */
  private async afterCommit(productId: string) {
    try {
      await this.redis.delByPattern('product:*');
      this.productLive.publish(productId);
    } catch (err) {
      this.logger.error(`cache invalidation after inline edit failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async mapError(err: unknown, productId: string): Promise<Error> {
    if (err instanceof InlineVariationNotFoundError) return new NotFoundException(err.message);
    if (err instanceof InlineRuleError) return new BadRequestException(err.message);
    if (err instanceof InlineRequestIdConflictError) return new ConflictException({ message: err.message, code: 'REQUEST_ID_REUSED' });
    if (err instanceof InlineStaleError) {
      // Hand back the authoritative row so the list can show the latest value right away.
      let product: unknown = null;
      try {
        product = await this.products.getAdminListRow(productId);
      } catch {
        product = null;
      }
      return new ConflictException({
        message: err.message,
        code: err.field === 'price' ? 'STALE_PRICE' : 'STALE_STOCK',
        current: err.current,
        product,
      });
    }
    if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
      return new ConflictException({ message: 'This request was already processed', code: 'REQUEST_ID_REUSED' });
    }
    return err instanceof Error ? err : new Error(String(err));
  }
}
