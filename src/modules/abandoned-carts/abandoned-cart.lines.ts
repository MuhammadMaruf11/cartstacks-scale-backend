/* eslint-disable @typescript-eslint/no-explicit-any */
// Shared by detection, the send-time re-check and sync: ONE definition of "which cart lines can be recovered".
import { resolveVariation, type CartLineInput } from './abandoned-cart.policy';

/** Prisma select for a cart item plus everything needed to resolve and price its variation (siblings: 2 are enough). */
export const CART_ITEM_LINE_SELECT = {
  cartId: true,
  productId: true,
  productVariationId: true,
  quantity: true,
  product: {
    select: {
      name: true,
      isActive: true,
      isPublished: true,
      variations: { select: { id: true, productId: true, price: true, salePrice: true, inventory: { select: { quantity: true } } }, take: 2 },
    },
  },
  productVariation: { select: { id: true, productId: true, price: true, salePrice: true, inventory: { select: { quantity: true } } } },
} as const;

/** The variation a selected cart item resolves to (same rule as checkout), or null when it cannot be priced safely. */
export function resolvedVariationOf(it: any) {
  return resolveVariation({ productId: it.productId, productVariationId: it.productVariationId ?? null }, it.productVariation ?? null, it.product?.variations ?? []);
}

export function toLineInput(it: any): CartLineInput {
  return {
    productId: it.productId,
    productVariationId: it.productVariationId ?? null,
    quantity: it.quantity,
    product: it.product ? { name: it.product.name, isActive: it.product.isActive, isPublished: it.product.isPublished } : null,
    variation: resolvedVariationOf(it),
  };
}

/** Current unit price of a resolved variation (sale price when set, otherwise list price); null when unpriceable. */
export function unitPriceOf(v: { price: unknown; salePrice?: unknown } | null | undefined): number | null {
  if (!v) return null;
  const n = Number(v.salePrice ?? v.price);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
