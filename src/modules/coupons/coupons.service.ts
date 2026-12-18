import { checkPercent, discountOnSubtotal } from '../../common/utils/price-calc.util';
import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { DiscountType, CouponDiscountScope } from '@prisma/client';
import { CreateCouponDto } from './dto/create-coupons.dto';
import { UpdateCouponDto } from './dto/update-coupons.dto';
import { ValidateCouponDto } from './dto/validate-coupon.dto';
import {
  GENERATED_CODE_PREFIX, COUPON_SOURCES, COUPON_STATUSES, CouponSource, CouponStatus,
  isGeneratedCoupon, toAdminCouponView,
} from './coupon-admin.util';
import { orderPhoneKey } from '../orders/customer-history/customer-phone-key';
import { couponPhoneMatches } from './coupon-phone.util';

export const COUPON_DEFAULT_PAGE_SIZE = 20;
export const COUPON_MAX_PAGE_SIZE = 100;

/** Admin list paging is clamped server-side: page >= 1 (integer), 1 <= limit <= 100, default 20; junk -> defaults. */
export function clampCouponPaging(page?: unknown, limit?: unknown) {
  const p = Math.floor(Number(page));
  const l = Math.floor(Number(limit));
  return {
    page: Number.isFinite(p) && p >= 1 ? Math.min(p, 1_000_000) : 1,
    limit: Number.isFinite(l) && l >= 1 ? Math.min(l, COUPON_MAX_PAGE_SIZE) : COUPON_DEFAULT_PAGE_SIZE,
  };
}

const ADMIN_INCLUDE = { sourceOrder: { select: { orderNumber: true, customerName: true } } } as const;

// Where-clause equivalent of isGeneratedCoupon() (coupon-admin.util.ts).
const GENERATED_WHERE = {
  OR: [
    { generatedPhoneKey: { not: null } },
    { sourceOrderId: { not: null } },
    { AND: [{ phoneNumber: { not: null } }, { code: { startsWith: GENERATED_CODE_PREFIX } }] },
  ],
};

@Injectable()
export class CouponsService {
  constructor(private readonly prisma: PrismaService) {}

  /** MINI PHASE 00B: a PERCENTAGE keeps its decimals (max 2, the column's scale) and is rejected - never rounded - beyond that. */
  private assertPercentPrecision(type: unknown, value: unknown) {
    if (type !== DiscountType.PERCENTAGE) return;
    const r = checkPercent(value);
    if (!r.ok) throw new BadRequestException(`Discount percentage ${r.reason}`);
  }

  async create(dto: CreateCouponDto) {
    // Codes are stored upper-case, so the duplicate check must use the SAME normalised form
    // — otherwise a lowercase duplicate misses the check and hits the unique constraint (P2002).
    const code = dto.code.trim().toUpperCase();
    // MP15B: the THANKYOU- prefix belongs to system-generated coupons; a manual one must not impersonate them.
    this.assertNotReservedCode(code);
    this.assertPercentPrecision(dto.discountType, dto.discountValue);
    const existing = await this.prisma.coupon.findUnique({ where: { code } });
    if (existing) throw new ConflictException('A coupon with this code already exists');
    // Only the DTO fields are written: phoneNumber / sourceOrderId / generatedPhoneKey can never be set from here.
    return toAdminCouponView(await this.prisma.coupon.create({ data: { ...dto, code }, include: ADMIN_INCLUDE }));
  }

  async findAll(params?: {
    page?: number | string; limit?: number | string; isActive?: boolean;
    source?: string; status?: string; search?: string;
  }) {
    const { page, limit } = clampCouponPaging(params?.page, params?.limit);
    const skip = (page - 1) * limit;
    const and: any[] = [];
    if (params?.isActive !== undefined) and.push({ isActive: params.isActive });

    if (params?.source) {
      const src = params.source.toLowerCase() as CouponSource;
      if (!COUPON_SOURCES.includes(src)) throw new BadRequestException('source must be "generated" or "manual"');
      and.push(src === 'generated' ? GENERATED_WHERE : { NOT: GENERATED_WHERE });
    }
    if (params?.status) {
      const st = params.status.toUpperCase() as CouponStatus;
      if (!COUPON_STATUSES.includes(st)) throw new BadRequestException(`status must be one of ${COUPON_STATUSES.join(', ')}`);
      and.push(this.statusWhere(st, new Date()));
    }
    const term = (params?.search ?? '').trim().slice(0, 64);
    if (term) and.push(this.searchWhere(term));

    const where = and.length ? { AND: and } : {};
    const [data, total] = await Promise.all([
      this.prisma.coupon.findMany({ where, skip, take: limit, orderBy: { id: 'desc' }, include: ADMIN_INCLUDE }),
      this.prisma.coupon.count({ where }),
    ]);
    const now = new Date();
    return { data: data.map((r: any) => toAdminCouponView(r, now)), meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  // Mutually exclusive, same precedence as couponStatus(): USED > EXPIRED > INACTIVE > UPCOMING > ACTIVE.
  private statusWhere(st: CouponStatus, now: Date) {
    const used = { maxUses: { not: null }, usedCount: { gte: (this.prisma.coupon as any).fields.maxUses } };
    const notUsed = { NOT: used };
    const notExpired = { OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] };
    switch (st) {
      case 'USED': return used;
      case 'EXPIRED': return { AND: [notUsed, { expiresAt: { lt: now } }] };
      case 'INACTIVE': return { AND: [notUsed, notExpired, { isActive: false }] };
      case 'UPCOMING': return { AND: [notUsed, notExpired, { isActive: true }, { startsAt: { gt: now } }] };
      default: return { AND: [notUsed, notExpired, { isActive: true }, { OR: [{ startsAt: null }, { startsAt: { lte: now } }] }] };
    }
  }

  // Admin search: coupon code, source order number, customer name, or a phone number (any Bangladesh format matches a
  // generated coupon through its canonical key; digits also match the stored number). Nothing about the phone is returned.
  private searchWhere(term: string) {
    const or: any[] = [
      { code: { contains: term, mode: 'insensitive' } },
      { sourceOrder: { orderNumber: { contains: term, mode: 'insensitive' } } },
      { sourceOrder: { customerName: { contains: term, mode: 'insensitive' } } },
    ];
    const digits = term.replace(/[^0-9]/g, '');
    if (digits.length >= 4) or.push({ phoneNumber: { contains: digits } });
    const key = orderPhoneKey(term);
    if (key) or.push({ generatedPhoneKey: key });
    return { OR: or };
  }

  private assertNotReservedCode(code: string) {
    if (code.startsWith(GENERATED_CODE_PREFIX)) {
      throw new BadRequestException(`Codes starting with "${GENERATED_CODE_PREFIX}" are reserved for system-generated customer coupons`);
    }
  }

  /**
   * Storefront showcase: only the coupons an admin picked on the Homepage, and only while they are
   * genuinely redeemable (active, inside their dates, uses left). Customer-specific and
   * order-generated coupons are never returned. Picked order is preserved; unknown ids drop out.
   */
  async findPublicByIds(ids: string[]) {
    const unique = [...new Set(ids.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 64))].slice(0, 30);
    if (unique.length === 0) return [];
    const now = new Date();
    const rows = await this.prisma.coupon.findMany({
      where: {
        id: { in: unique },
        isActive: true,
        phoneNumber: null,
        sourceOrderId: null,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
      select: {
        id: true, code: true, discountType: true, discountValue: true, minOrderValue: true,
        expiresAt: true, discountScope: true, maxUses: true, usedCount: true,
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return unique
      .map((id) => byId.get(id))
      .filter((r): r is NonNullable<typeof r> => !!r && (r.maxUses == null || r.usedCount < r.maxUses))
      .map(({ maxUses, usedCount, ...pub }) => { void maxUses; void usedCount; return pub; });
  }

  private async getRaw(id: string) {
    const record = await this.prisma.coupon.findUnique({ where: { id }, include: ADMIN_INCLUDE });
    if (!record) throw new NotFoundException('Coupon not found');
    return record;
  }

  async findOne(id: string) {
    return toAdminCouponView(await this.getRaw(id));
  }

  // Used by checkout to preview a discount before the order is actually placed
  // (order creation re-validates and applies it for real — this never mutates usedCount).
  async validate(dto: ValidateCouponDto) {
    const coupon = await this.prisma.coupon.findUnique({ where: { code: dto.code.toUpperCase() } });
    if (!coupon || !coupon.isActive) throw new BadRequestException('Invalid or inactive coupon code');

    const now = new Date();
    if (coupon.startsAt && now < coupon.startsAt) throw new BadRequestException('This coupon is not active yet');
    if (coupon.expiresAt && now > coupon.expiresAt) throw new BadRequestException('This coupon has expired');
    if (coupon.maxUses !== null && coupon.usedCount >= coupon.maxUses) {
      throw new BadRequestException('This coupon has reached its usage limit');
    }
    if (coupon.minOrderValue && dto.subtotal < Number(coupon.minOrderValue)) {
      throw new BadRequestException(`This coupon requires a minimum order of ${coupon.minOrderValue}`);
    }

    // Phone-bound (customer-specific) coupon: when the phone is known it must
    // match, same as order creation. Unknown phone = preview only.
    // Compared by canonical phone key, so every equivalent Bangladesh format is the same phone (couponPhoneMatches).
    if (coupon.phoneNumber && dto.phone && !couponPhoneMatches(coupon.phoneNumber, dto.phone)) {
      throw new BadRequestException('This coupon is not valid for this phone number');
    }

    // A DELIVERY-scope coupon (see CustomerCouponService) never discounts
    // the subtotal — its actual amount also depends on which delivery zone
    // ends up selected, which isn't necessarily known yet at this preview
    // step, so this deliberately doesn't guess a number here. The real
    // discount is still correctly computed and applied at order creation
    // (see OrdersService.create()); this just avoids showing a wrong
    // product-discount figure in the meantime.
    if (coupon.discountScope === CouponDiscountScope.DELIVERY) {
      return {
        code: coupon.code,
        discountScope: coupon.discountScope,
        discountAmount: 0,
        note: 'This coupon discounts your delivery charge (not the product price) — the exact amount is applied when your order is placed, based on your delivery zone.',
      };
    }

    // MINI PHASE 00B: same rule as checkout (OrdersService) - the percentage is used as stored, the amount is a whole number.
    const discountAmount = discountOnSubtotal(dto.subtotal, coupon.discountType, Number(coupon.discountValue));

    return {
      code: coupon.code,
      discountScope: coupon.discountScope,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      discountAmount,
    };
  }

  async update(id: string, dto: UpdateCouponDto) {
    const current: any = await this.getRaw(id);
    const generated = isGeneratedCoupon(current);
    const newCode = dto.code ? dto.code.trim().toUpperCase() : undefined;
    if (dto.discountValue !== undefined || dto.discountType !== undefined) {
      this.assertPercentPrecision(dto.discountType ?? current.discountType, dto.discountValue ?? Number(current.discountValue));
    }

    if (generated) {
      // A generated coupon is identified by its code and its DELIVERY discount shape; both stay as issued. Validity, usage
      // limit, minimum order and active flag can be managed. (The phone key / owner / source order are not in the DTO.)
      if (newCode !== undefined && newCode !== current.code) {
        throw new BadRequestException('The code of a system-generated coupon cannot be changed');
      }
      if (
        (dto.discountType !== undefined && dto.discountType !== current.discountType) ||
        (dto.discountValue !== undefined && Number(dto.discountValue) !== Number(current.discountValue))
      ) {
        throw new BadRequestException('The discount of a system-generated coupon cannot be changed; disable it instead');
      }
    } else if (newCode !== undefined && newCode !== current.code) {
      this.assertNotReservedCode(newCode);
    }

    if (newCode !== undefined && newCode !== current.code) {
      const conflict = await this.prisma.coupon.findFirst({ where: { code: newCode, NOT: { id } } });
      if (conflict) throw new ConflictException('A coupon with this code already exists');
    }
    const updated = await this.prisma.coupon.update({
      where: { id },
      data: { ...dto, ...(newCode !== undefined && { code: newCode }) },
      include: ADMIN_INCLUDE,
    });
    return toAdminCouponView(updated);
  }

  // A generated coupon can NEVER be hard-deleted. Its row carries the 15A unique `generatedPhoneKey`, so deleting it would
  // release that phone's reservation and let the next order mint a second coupon for the same customer ("one generated
  // coupon EVER per phone"). Admins use Disable (isActive=false) instead, which keeps the reservation. Manual coupons
  // delete exactly as before. Enforced here (not only in the UI) so a direct API call cannot bypass it.
  async remove(id: string) {
    const current: any = await this.getRaw(id);
    if (isGeneratedCoupon(current)) {
      throw new BadRequestException(
        'A system-generated coupon cannot be deleted because that would release its customer\'s one-coupon-per-phone reservation. Disable it instead.',
      );
    }
    return toAdminCouponView(await this.prisma.coupon.delete({ where: { id }, include: ADMIN_INCLUDE }));
  }
}
