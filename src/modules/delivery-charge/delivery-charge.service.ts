import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateDeliveryChargeDto } from './dto/create-delivery-charge.dto';
import { UpdateDeliveryChargeDto } from './dto/update-delivery-charge.dto';
import { CreateDeliveryChargeRuleDto } from './dto/create-delivery-charge-rule.dto';
import { UpdateDeliveryChargeRuleDto } from './dto/update-delivery-charge-rule.dto';
import { quoteDeliveryCharge } from './delivery-charge.util';

// Validates the weight-band tariff on write and keeps `charge` in sync with the
// first band. `existing` supplies the stored values for a partial PATCH, so a
// request that only flips useWeightBands (or edits one rate) is checked against
// the zone's COMPLETE resulting state. Nothing is ever defaulted or invented:
// enabling bands without all three rates is rejected.
export function normalizeZoneData<T extends Record<string, any>>(
  dto: T,
  existing?: Record<string, any>,
): T {
  const merged = { ...(existing ?? {}), ...dto };
  // Delivery estimate: both set (max >= min) or both empty. Checked against the COMPLETE
  // resulting state so a partial PATCH cannot leave an inverted or half-filled range.
  const hasMin = merged.minDeliveryDays !== null && merged.minDeliveryDays !== undefined;
  const hasMax = merged.maxDeliveryDays !== null && merged.maxDeliveryDays !== undefined;
  if (hasMin !== hasMax) {
    throw new BadRequestException('Set both the minimum and maximum delivery days, or leave both empty');
  }
  if (hasMin && Number(merged.maxDeliveryDays) < Number(merged.minDeliveryDays)) {
    throw new BadRequestException('Maximum delivery days cannot be lower than the minimum');
  }
  if (!merged.useWeightBands) {
    if (merged.charge === undefined || merged.charge === null) {
      throw new BadRequestException('A base charge is required');
    }
    return dto;
  }
  const rates = ['bandFirstCharge', 'bandSecondCharge', 'bandExtraCharge'] as const;
  for (const key of rates) {
    const n = merged[key] === null || merged[key] === undefined ? NaN : Number(merged[key]);
    if (!Number.isFinite(n) || n < 0) {
      throw new BadRequestException(
        'The weight-band tariff needs all three rates (first 500 g, next 500 g, each additional 1,000 g), each 0 or more',
      );
    }
  }
  return { ...dto, charge: Number(merged.bandFirstCharge) };
}

@Injectable()
export class DeliveryChargeService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateDeliveryChargeDto) {
    const existing = await this.prisma.deliveryCharge.findUnique({ where: { zoneName: dto.zoneName } });
    if (existing) throw new ConflictException('A delivery zone with this name already exists');
    const isActive = dto.isActive ?? true;
    const isDhaka = dto.isDhaka ?? false;
    if (isActive) await this.assertNoOtherActiveArea(isDhaka);
    return this.prisma.deliveryCharge.create({ data: normalizeZoneData(dto) as any });
  }

  /** Checkout maps every valid address to exactly one dynamic Inside/Outside area charge. */
  private async assertNoOtherActiveArea(isDhaka: boolean, exceptId?: string) {
    const duplicate = await this.prisma.deliveryCharge.findFirst({
      where: {
        isActive: true,
        isDhaka,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictException(
        `Only one active ${isDhaka ? 'Inside Dhaka' : 'Outside Dhaka'} delivery area is allowed. Deactivate the other zone before enabling this one.`,
      );
    }
  }

  // ---- Delivery charge rules (see delivery-charge.util.ts for how these
  // are actually evaluated at order time) ----

  createRule(dto: CreateDeliveryChargeRuleDto) {
    return this.prisma.deliveryChargeRule.create({ data: dto });
  }

  findAllRules() {
    return this.prisma.deliveryChargeRule.findMany({ orderBy: { priority: 'asc' } });
  }

  async updateRule(id: string, dto: UpdateDeliveryChargeRuleDto) {
    const existing = await this.prisma.deliveryChargeRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Delivery charge rule not found');
    return this.prisma.deliveryChargeRule.update({ where: { id }, data: dto });
  }

  async removeRule(id: string) {
    const existing = await this.prisma.deliveryChargeRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Delivery charge rule not found');
    return this.prisma.deliveryChargeRule.delete({ where: { id } });
  }

  async findAll(params?: { page?: number; limit?: number; isActive?: boolean }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 50;
    const skip = (page - 1) * limit;
    const where = params?.isActive !== undefined ? { isActive: params.isActive } : {};

    const [data, total] = await Promise.all([
      this.prisma.deliveryCharge.findMany({ where, skip, take: limit, orderBy: { zoneName: 'asc' } }),
      this.prisma.deliveryCharge.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const record = await this.prisma.deliveryCharge.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('Delivery charge zone not found');
    return record;
  }

  async update(id: string, dto: UpdateDeliveryChargeDto) {
    const existing = await this.findOne(id);
    const nextIsActive = dto.isActive ?? existing.isActive;
    const nextIsDhaka = dto.isDhaka ?? existing.isDhaka;
    const activatingOrChangingArea = nextIsActive && (
      (!existing.isActive && dto.isActive === true) ||
      (dto.isDhaka !== undefined && dto.isDhaka !== existing.isDhaka)
    );
    if (activatingOrChangingArea) await this.assertNoOtherActiveArea(nextIsDhaka, id);
    return this.prisma.deliveryCharge.update({
      where: { id },
      data: normalizeZoneData(dto, existing) as any,
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.deliveryCharge.delete({ where: { id } });
  }

  // Zone-only calculator (weight + optional amount/quantity supplied by the
  // CALLER). It uses the same quoteDeliveryCharge() as order creation, but its
  // inputs are caller-supplied, so it is advisory only and kept for backward
  // compatibility. The storefront checkout no longer uses it: it calls
  // POST /orders/quote, which derives weight, subtotal and quantity from the
  // real cart lines on the server and also includes the platform fee and
  // coupon, so preview and final order cannot drift.
  async calculateForZone(
    zoneId: string,
    weightKg: number,
    context?: { orderAmount?: number; totalQuantity?: number },
  ) {
    const zone = await this.findOne(zoneId);
    const rules = await this.prisma.deliveryChargeRule.findMany({
      where: { isActive: true },
      orderBy: { priority: 'asc' },
    });
    const charge = quoteDeliveryCharge({
      zone,
      weightKg,
      orderAmount: context?.orderAmount ?? 0,
      totalQuantity: context?.totalQuantity ?? 0,
      rules,
    });

    return {
      zoneId: zone.id,
      zoneName: zone.zoneName,
      weightKg,
      baseCharge: Number(zone.charge),
      charge,
    };
  }
}
