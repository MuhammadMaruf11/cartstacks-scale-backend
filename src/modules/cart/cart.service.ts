import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AddCartItemDto } from './dto/create-cart.dto';
import { UpdateCartItemDto } from './dto/update-cart.dto';

const CART_INCLUDE = {
  items: {
    include: {
      product: { select: { id: true, name: true, slug: true, thumbnail: true } },
      productVariation: {
        include: {
          attributeValues: {
            include: {
              option: { select: { id: true, label: true, colorHex: true } },
              attribute: { select: { id: true, name: true, sortOrder: true } },
            },
          },
        },
      },
    },
  },
};

@Injectable()
export class CartService {
  constructor(private readonly prisma: PrismaService) {}

  // P6: sessionId is the only credential for a cart. It is now constrained to
  // an unguessable-looking, bounded token so arbitrary strings (and giant
  // ones) cannot be used to read/create carts.
  private assertSessionId(sessionId: string) {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(sessionId ?? '')) {
      throw new BadRequestException('sessionId is invalid');
    }
  }

  private async getOrCreateCart(sessionId: string) {
    this.assertSessionId(sessionId);
    return this.prisma.cart.upsert({
      where: { sessionId },
      update: {},
      create: { sessionId },
      include: CART_INCLUDE,
    });
  }

  async findBySession(sessionId: string) {
    if (!sessionId) throw new BadRequestException('sessionId is required');
    return this.getOrCreateCart(sessionId);
  }

  async addItem(dto: AddCartItemDto) {
    const product = await this.prisma.product.findUnique({ where: { id: dto.productId } });
    if (!product) throw new BadRequestException('Product not found');
    // CART-BACKEND-VALIDATION FIX (see emergency audit, Part 12) — an
    // inactive/unpublished product was previously still addable. Checkout
    // doesn't re-check `isActive` (it only checks stock/price), so without
    // this an inactive product could still be ordered via a cart that was
    // built before it was deactivated.
    if (!product.isActive || !product.isPublished) {
      throw new BadRequestException('This product is not currently available');
    }

    let variation: Awaited<ReturnType<typeof this.prisma.productVariation.findUnique>> = null;
    if (dto.productVariationId) {
      variation = await this.prisma.productVariation.findUnique({
        where: { id: dto.productVariationId },
        include: { inventory: true },
      });
      if (!variation || variation.productId !== product.id) {
        throw new BadRequestException('Variation not found for this product');
      }
    }

    const cart = await this.getOrCreateCart(dto.sessionId);
    const quantity = dto.quantity ?? 1;

    const existing = await this.prisma.cartItem.findFirst({
      where: { cartId: cart.id, productVariationId: dto.productVariationId ?? null },
    });
    const requestedTotal = (existing?.quantity ?? 0) + quantity;

    // Doesn't trust frontend-known stock — re-checks Inventory.quantity
    // (the authoritative source) directly. Checkout/order creation remains
    // the final gate regardless (stock can still change between now and
    // then), so this is a helpful early rejection, not a reservation.
    const available = (variation as any)?.inventory?.quantity;
    if (typeof available === 'number' && requestedTotal > available) {
      throw new BadRequestException(
        `Only ${available} unit(s) of this item are currently available`,
      );
    }

    if (existing) {
      await this.prisma.cartItem.update({ where: { id: existing.id }, data: { quantity: requestedTotal } });
    } else {
      await this.prisma.cartItem.create({
        data: {
          cartId: cart.id,
          productId: dto.productId,
          productVariationId: dto.productVariationId,
          quantity,
        },
      });
    }

    return this.prisma.cart.findUnique({ where: { id: cart.id }, include: CART_INCLUDE });
  }

  async updateItem(dto: UpdateCartItemDto) {
    const cart = await this.prisma.cart.findUnique({ where: { sessionId: dto.sessionId } });
    if (!cart) throw new NotFoundException('Cart not found');

    const item = await this.prisma.cartItem.findFirst({ where: { id: dto.itemId, cartId: cart.id } });
    if (!item) throw new NotFoundException('Cart item not found');

    if (dto.quantity <= 0) {
      await this.prisma.cartItem.delete({ where: { id: item.id } });
    } else {
      // Same stock re-check as addItem — see the comment there.
      if (item.productVariationId) {
        const variation = await this.prisma.productVariation.findUnique({
          where: { id: item.productVariationId },
          include: { inventory: true },
        });
        if (variation?.inventory && dto.quantity > variation.inventory.quantity) {
          throw new BadRequestException(
            `Only ${variation.inventory.quantity} unit(s) of this item are currently available`,
          );
        }
      }
      await this.prisma.cartItem.update({ where: { id: item.id }, data: { quantity: dto.quantity } });
    }

    return this.prisma.cart.findUnique({ where: { id: cart.id }, include: CART_INCLUDE });
  }

  async removeItem(sessionId: string, itemId: string) {
    const cart = await this.prisma.cart.findUnique({ where: { sessionId } });
    if (!cart) throw new NotFoundException('Cart not found');

    const item = await this.prisma.cartItem.findFirst({ where: { id: itemId, cartId: cart.id } });
    if (!item) throw new NotFoundException('Cart item not found');

    await this.prisma.cartItem.delete({ where: { id: item.id } });
    return this.prisma.cart.findUnique({ where: { id: cart.id }, include: CART_INCLUDE });
  }

  async clear(sessionId: string) {
    const cart = await this.prisma.cart.findUnique({ where: { sessionId } });
    if (!cart) throw new NotFoundException('Cart not found');
    await this.prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    return this.prisma.cart.findUnique({ where: { id: cart.id }, include: CART_INCLUDE });
  }
}
