import { DiscountType } from '@prisma/client';
import { applyPercentDiscount, flatDiscountAmount } from './price-calc.util';

/**
 * Centralized pricing calculation, shared by every place that needs to know
 * what a customer actually pays for a variation right now.
 *
 * ROOT CAUSE THIS FIXES (see audit report, section "Pricing"):
 * Before this util existed, FlashSaleService had its own local
 * `applySaleDiscount` used ONLY for the public flash-sale listing (display),
 * and OrdersService.create() computed price independently as
 * `variation.salePrice ?? variation.price` with NO knowledge of flash sales
 * or campaigns at all. That is why the storefront could show a flash-sale
 * price while checkout/the created order silently charged the regular
 * price — two unrelated pricing paths for the same product. Both paths now
 * call this same function, so there is exactly one place that defines
 * "what does this variation cost".
 */
export function applyFlashSaleDiscount(
  basePrice: number,
  discountType: DiscountType,
  discountValue: number,
): number {
  // MINI PHASE 00B: the percentage is used exactly as configured (2.88 stays 2.88); only the calculated discount AMOUNT is
  // rounded (Math.round, once), so the resulting unit price is always a whole number.
  if (discountType === DiscountType.PERCENTAGE) return applyPercentDiscount(basePrice, discountValue).finalAmount;
  return Math.max(0, Math.round(basePrice) - flatDiscountAmount(basePrice, discountValue));
}

/**
 * A flash-sale discount is only usable when it leaves a real, positive price:
 * a percentage must be in (0, 100) and a fixed amount must be below the price it is
 * taken from. Used at save time (FlashSaleService) AND at price-resolution time, so a
 * configuration that became invalid later (e.g. the product price was lowered) is
 * ignored instead of making the product free.
 */
export function isValidFlashDiscount(
  basePrice: number,
  discountType: DiscountType,
  discountValue: number,
): boolean {
  if (!Number.isFinite(basePrice) || basePrice <= 0) return false;
  if (!Number.isFinite(discountValue) || discountValue <= 0) return false;
  if (discountType === DiscountType.PERCENTAGE && discountValue >= 100) return false;
  if (discountType !== DiscountType.PERCENTAGE && discountValue >= basePrice) return false;
  return applyFlashSaleDiscount(basePrice, discountType, discountValue) > 0;
}

export type EffectivePriceSource = 'flash_sale' | 'campaign' | 'product_discount' | 'regular';

export interface EffectivePriceResult {
  unitPrice: number;
  source: EffectivePriceSource;
  /** id of the campaign or flash sale that produced this price, if any */
  contextId?: string;
  /** Name captured from the active offer row when it was resolved. */
  offerName?: string;
  /** Price immediately before the winning offer was applied. */
  offerBasePrice?: number;
  /**
   * The winning campaign link's configured unit cap for this product
   * (`CampaignProduct.campaignStockLimit`), if this was priced via a
   * campaign and one was set. Only meaningful when `source === 'campaign'`.
   */
  campaignStockLimit?: number | null;
}

/**
 * Resolves the single authoritative price for a variation at the current
 * moment, given whichever active campaign/flash-sale links were loaded for
 * its parent product.
 *
 * Every active, valid offer is evaluated against the same regular/sale price
 * and the lowest final price wins. Offers are alternatives, never stacked.
 * Equal prices use a stable source/id ordering so DB result order cannot
 * change which offer is recorded for an order.
 */
export function resolveEffectivePrice(
  // `price`/`salePrice`/`campaignPrice`/`discountValue` are Prisma Decimal
  // instances at runtime (Decimal(12,2) columns), not plain numbers/strings —
  // typed loosely here (as the rest of this codebase does with Decimal
  // fields) since Number(...) below handles Decimal, string, or number alike.
  variation: { price: any; salePrice: any },
  activeCampaignLinks: {
    campaignId: string;
    campaignPrice: any;
    campaignStockLimit?: number | null;
    campaign?: { name?: unknown };
  }[],
  activeFlashSales: { id: string; title?: unknown; discountType: DiscountType; discountValue: any }[],
): EffectivePriceResult {
  const regularPrice = Number(variation.price);
  if (!Number.isFinite(regularPrice) || regularPrice < 0) {
    throw new RangeError('Product variation has an invalid regular price');
  }
  const requestedSalePrice = Number(variation.salePrice ?? variation.price);
  // A corrupted/stale stored final price must never exceed regular price or become negative/non-finite.
  // In that case the known regular price is the only safe baseline.
  const baseSalePrice = Number.isFinite(requestedSalePrice) && requestedSalePrice >= 0 && requestedSalePrice <= regularPrice
    ? requestedSalePrice
    : regularPrice;

  type Candidate = EffectivePriceResult & { stableKey: string };
  const hasProductDiscount = Number.isFinite(regularPrice) && baseSalePrice < regularPrice;
  const candidates: Candidate[] = [{
    unitPrice: baseSalePrice,
    source: hasProductDiscount ? 'product_discount' : 'regular',
    ...(hasProductDiscount ? { offerName: 'Product discount' } : {}),
    offerBasePrice: hasProductDiscount ? regularPrice : baseSalePrice,
    stableKey: hasProductDiscount ? 'product_discount:' : 'regular:',
  }];

  for (const sale of activeFlashSales) {
    const discountValue = Number(sale.discountValue);
    if (!isValidFlashDiscount(baseSalePrice, sale.discountType, discountValue)) continue;
    candidates.push({
      unitPrice: applyFlashSaleDiscount(baseSalePrice, sale.discountType, discountValue),
      source: 'flash_sale',
      contextId: sale.id,
      offerName: typeof sale.title === 'string' ? sale.title : 'Flash Sale',
      offerBasePrice: baseSalePrice,
      stableKey: `flash_sale:${sale.id}`,
    });
  }

  for (const campaign of activeCampaignLinks) {
    const campaignPrice = Number(campaign.campaignPrice);
    if (
      campaign.campaignPrice === null ||
      campaign.campaignPrice === undefined ||
      !Number.isFinite(campaignPrice) ||
      campaignPrice < 0 ||
      campaignPrice > baseSalePrice
    ) continue;
    candidates.push({
      unitPrice: campaignPrice,
      source: 'campaign',
      contextId: campaign.campaignId,
      offerName: typeof campaign.campaign?.name === 'string' ? campaign.campaign.name : 'Campaign',
      offerBasePrice: baseSalePrice,
      campaignStockLimit: campaign.campaignStockLimit ?? null,
      stableKey: `campaign:${campaign.campaignId}`,
    });
  }

  const winner = candidates.reduce((best, candidate) =>
    candidate.unitPrice < best.unitPrice ||
    (candidate.unitPrice === best.unitPrice && candidate.stableKey < best.stableKey)
      ? candidate
      : best,
  );
  const { stableKey: _stableKey, ...result } = winner;
  return result;
}

/**
 * Shared Prisma `include` shape for "which campaigns/flash sales are active
 * for this product right now" — every caller that needs to resolve a
 * product's effective price (OrdersService, ProductsService, CartService,
 * CampaignService, FlashSaleService) queries this exact same shape, so
 * "active" can never mean something subtly different in one place vs
 * another (see the emergency audit's "Pricing Resolver Must Be Used
 * Everywhere" section).
 */
export function activePromotionsInclude(now: Date) {
  return {
    flashSales: {
      where: { isActive: true, startsAt: { lte: now }, endsAt: { gte: now } },
    },
    campaigns: {
      where: {
        campaign: { isActive: true, startsAt: { lte: now }, endsAt: { gte: now } },
      },
    },
  } as const;
}

export { roundMoney } from './money.util';
