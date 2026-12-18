import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CouponDiscountScope, DiscountType, Order } from '@prisma/client';
import { orderPhoneKey } from '../orders/customer-history/customer-phone-key';

// "Dhaka gets 100% off delivery, outside Dhaka gets 50% off" is the
// client's explicit, given rule for this feature (not something invented
// here) — see the coupon-scope note in schema.prisma for how it's stored
// (discountValue = Dhaka case, outsideZoneDiscountValue = outside case).
const DHAKA_DISCOUNT_PERCENT = 100;
const OUTSIDE_DHAKA_DISCOUNT_PERCENT = 50;

// No expiry rule was given by the client either — 30 days is a reasonable
// default so the coupon doesn't linger forever, but this is a placeholder,
// not a confirmed business rule (see the report on this point).
const DEFAULT_EXPIRY_DAYS = 30;

function generateCouponCode(): string {
  return `THANKYOU-${randomUUID().slice(0, 8).toUpperCase()}`;
}

@Injectable()
export class CustomerCouponService {
  private readonly logger = new Logger(CustomerCouponService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Called once per order, right after it's successfully placed (see OrdersService.create()).
  //
  // MP15A uniqueness rule: ONE generated coupon per customer PHONE NUMBER, ever. The phone is reduced to the canonical
  // key shared with Order History (orderPhoneKey: "01712-345678", "+8801712345678", "880 1712345678" -> "8801712345678")
  // and stored in coupons.generatedPhoneKey, which has a UNIQUE index. The check-then-create below is only an
  // optimisation: the unique index is the real guard, so two concurrent orders from the same phone can never both
  // insert (the loser gets P2002 and is handed the winner's coupon). Orders with no usable phone (missing or < 8 digits)
  // generate nothing. Manually created coupons are never touched (their generatedPhoneKey is NULL).
  async generateForOrder(order: Order) {
    const phoneKey = orderPhoneKey(order.customerPhone);
    if (!phoneKey) return null;

    // Already issued to this order, or to this phone via an earlier order -> reuse, never duplicate.
    const existing = await this.findExisting(order.id, phoneKey);
    if (existing) return existing;

    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateCouponCode();
      try {
        return await this.prisma.coupon.create({
          data: {
            code,
            discountType: DiscountType.PERCENTAGE,
            discountValue: DHAKA_DISCOUNT_PERCENT,
            outsideZoneDiscountValue: OUTSIDE_DHAKA_DISCOUNT_PERCENT,
            discountScope: CouponDiscountScope.DELIVERY,
            phoneNumber: order.customerPhone,
            generatedPhoneKey: phoneKey,
            sourceOrderId: order.id,
            maxUses: 1,
            expiresAt: new Date(Date.now() + DEFAULT_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
            isActive: true,
          },
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
        // Unique violation: either a concurrent request just issued this phone's (or this order's) coupon -> return it,
        // or the random `code` collided (vanishingly unlikely) -> retry with a new code.
        const winner = await this.findExisting(order.id, phoneKey);
        if (winner) return winner;
        if (attempt < 4) continue;
        throw err;
      }
    }
    return null;
  }

  private findExisting(orderId: string, phoneKey: string) {
    return this.prisma.coupon.findFirst({
      where: { OR: [{ generatedPhoneKey: phoneKey }, { sourceOrderId: orderId }] },
    });
  }

  // Customer-facing "My Coupons": the post-order coupons generated from the
  // logged-in customer's OWN orders. Ownership is derived from the order link
  // (sourceOrder.customerId), never from a phone number the customer typed,
  // so one account cannot list another person's coupon codes. Status is
  // computed here from the same fields (isActive / startsAt / expiresAt /
  // maxUses / usedCount) the validate + order-create paths enforce.
  async findMine(customerId: string) {
    const rows = await this.prisma.coupon.findMany({
      where: { sourceOrder: { customerId } },
      orderBy: { id: 'desc' },
      take: 100,
      select: {
        id: true,
        code: true,
        discountType: true,
        discountValue: true,
        outsideZoneDiscountValue: true,
        discountScope: true,
        minOrderValue: true,
        maxUses: true,
        usedCount: true,
        startsAt: true,
        expiresAt: true,
        isActive: true,
        sourceOrder: { select: { orderNumber: true } },
      },
    });
    const now = new Date();
    return rows.map(({ sourceOrder, ...c }) => {
      let status: 'ACTIVE' | 'USED' | 'EXPIRED' | 'UPCOMING' | 'INACTIVE' = 'ACTIVE';
      if (c.maxUses !== null && c.usedCount >= c.maxUses) status = 'USED';
      else if (c.expiresAt && now > c.expiresAt) status = 'EXPIRED';
      else if (!c.isActive) status = 'INACTIVE';
      else if (c.startsAt && now < c.startsAt) status = 'UPCOMING';
      return { ...c, status, sourceOrderNumber: sourceOrder?.orderNumber ?? null };
    });
  }
}
