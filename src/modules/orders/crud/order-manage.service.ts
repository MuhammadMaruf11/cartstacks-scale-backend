/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { assertNotHistoricalOrder } from '../order-historical.guard';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { OrdersService } from '../orders.service';
import { OrderCrudService } from './order-crud.service';
import { addressSnapshotProblems, buildAddressSnapshot, classifyOrderKind, customerProblems, sameJson } from './order-crud.util';
import {
  changedDetailFields,
  changedMoneyFields,
  forbiddenEditFields,
  itemsChanged,
  priceOverrideFor,
  summarizeEdit,
  type IncomingLine,
} from './order-manage.util';
import { decidePlatformChange, generatedPlatformOrderId, resolveCreatePlatform } from '../platform/order-platform-rules.util';
import { withOrderIdentity } from '../platform/order-platform.util';
import type { ManageCreateOrderDto, ManageLineDto, ManageUpdateOrderDto } from './dto/order-manage.dto';
import { EDITABLE_PAYMENT_METHODS } from '../cod-fee.util';

const WEBSITE_ONLY_CREATE_FIELDS = ['customerId', 'couponCode', 'storeId', 'orderNumberMode', 'manualOrderNumber', 'initialStatus', 'initialPaymentStatus', 'paymentAmount', 'deliveryZoneId'] as const;

/**
 * PHASE 11EK - ONE create and ONE edit for every order, Website or third-party.
 *
 * This service decides which existing, already-hardened workflow a request belongs to and delegates to it, so the integrity
 * rules are NOT re-implemented here:
 *   website create        OrdersService.createAsAdmin   (server-side pricing, stock deduction, coupon, numbering, payment row)
 *   third-party create    OrderCrudService.createThirdParty (stock-neutral, platform identity, duplicate check)
 *   website edit          OrdersService.update / updateItems (PENDING-only item edits, net stock deltas, payment/invoice guards)
 *   third-party edit      OrderCrudService.updateThirdParty (row lock, history, money rules) + platform move / conversion
 * What this layer adds: the platform rules (platform/order-platform-rules.util.ts), "only what really changed is acted on"
 * (order-manage.util.ts), and a single request shape. Order status and payment status are never accepted here.
 */
@Injectable()
export class OrderManageService {
  private readonly logger = new Logger(OrderManageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly orders: OrdersService,
    private readonly crud: OrderCrudService,
  ) {}

  private async has(actorId: string | undefined, key: string): Promise<boolean> {
    return !!actorId && (await this.permissions.userHasPermission(actorId, key));
  }

  private async need(actorId: string | undefined, key: string, message: string) {
    if (!(await this.has(actorId, key))) throw new ForbiddenException(message);
  }

  // ------------------------------------------------------------------------------------------------ line resolution
  /** Fills productId (and the variation) of lines the form identified by SKU or variation id only. Never guesses. */
  private async withProducts(lines: ManageLineDto[]): Promise<Array<ManageLineDto & { productId: string }>> {
    const needsLookup = lines.filter((l) => !l.productId);
    if (needsLookup.length === 0) return lines as any;
    const ids = [...new Set(needsLookup.map((l) => l.productVariationId).filter(Boolean) as string[])];
    const skus = [...new Set(needsLookup.filter((l) => !l.productVariationId).map((l) => (l.sku ?? '').trim()).filter(Boolean))];
    const select = { id: true, sku: true, productId: true };
    const byId: any[] = ids.length ? await this.prisma.productVariation.findMany({ where: { id: { in: ids } }, select }) : [];
    const bySku: any[] = skus.length
      ? await this.prisma.productVariation.findMany({ where: { OR: skus.map((s) => ({ sku: { equals: s, mode: 'insensitive' as const } })) }, select })
      : [];
    return lines.map((l) => {
      if (l.productId) return l as any;
      const v = l.productVariationId
        ? byId.find((x) => x.id === l.productVariationId)
        : (() => {
            const hits = bySku.filter((x) => String(x.sku ?? '').toLowerCase() === (l.sku ?? '').trim().toLowerCase());
            return hits.length === 1 ? hits[0] : undefined;
          })();
      if (!v) {
        throw new BadRequestException(l.productVariationId ? 'An item refers to a product variation that does not exist' : `SKU "${(l.sku ?? '').slice(0, 60)}" does not match exactly one product variation`);
      }
      return { ...l, productId: v.productId, productVariationId: v.id } as any;
    });
  }

  private thirdPartyLines(lines: ManageLineDto[]) {
    const problems: string[] = [];
    const out = lines.map((l) => {
      if (l.unitPrice === undefined || l.unitPrice === null) problems.push('Every item of a third-party order needs the unit price the platform charged');
      if (!l.productVariationId && !(l.sku ?? '').trim()) problems.push('Every item needs a product variation or a SKU');
      return { productVariationId: l.productVariationId || undefined, sku: l.productVariationId ? undefined : (l.sku ?? '').trim() || undefined, quantity: l.quantity, unitPrice: l.unitPrice as number };
    });
    return { problems: [...new Set(problems)], lines: out };
  }

  // ------------------------------------------------------------------------------------------------ create
  async create(dto: ManageCreateOrderDto, actorId: string) {
    const platform = resolveCreatePlatform(dto);
    if (platform.problems.length) throw new BadRequestException({ code: 'INVALID_PLATFORM', message: platform.problems[0], problems: platform.problems });
    const kind = (platform as any).kind as 'WEBSITE' | 'THIRD_PARTY';

    if (kind === 'THIRD_PARTY') {
      const websiteOnly = WEBSITE_ONLY_CREATE_FIELDS.filter((k) => (dto as any)[k] !== undefined);
      if (websiteOnly.length) {
        throw new BadRequestException(`These options only apply to website orders: ${websiteOnly.join(', ')}. A third-party order starts Pending and Unpaid; use the order actions afterwards.`);
      }
      const { problems, lines } = this.thirdPartyLines(dto.items);
      if (problems.length) throw new BadRequestException(problems);
      const generated = !(dto.externalOrderId ?? '').trim();
      const externalOrderId = generated ? generatedPlatformOrderId(new Date()) : dto.externalOrderId!.trim();
      const created = await this.crud.createThirdParty(
        {
          sourcePlatform: (platform as any).sourcePlatform,
          sourceName: (platform as any).sourceName,
          sourceUrl: dto.sourceUrl,
          externalOrderId,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          customerEmail: dto.customerEmail,
          shippingAddress: dto.shippingAddress,
          shippingAddressSnapshot: dto.shippingAddressSnapshot,
          items: lines,
          discountAmount: dto.discountAmount,
          deliveryCharge: dto.deliveryCharge,
          platformFee: dto.platformFee,
          total: dto.total,
          paymentMethod: dto.paymentMethod,
          externalStatus: dto.externalStatus,
          externalPaymentStatus: dto.externalPaymentStatus,
        } as any,
        actorId,
      );
      return { ...withOrderIdentity(created as any), manage: { kind, generatedPlatformOrderId: generated ? externalOrderId : null } };
    }

    // ---- website order
    if (dto.externalStatus || dto.externalPaymentStatus) throw new BadRequestException('External status fields only apply to third-party orders');
    const adjusts = dto.items.some((l) => l.unitPrice !== undefined) || dto.discountAmount !== undefined || dto.deliveryCharge !== undefined || dto.platformFee !== undefined;
    // a pricing adjustment is refused UP FRONT, before any order exists
    if (adjusts) await this.need(actorId, 'orders.edit_pricing', 'Changing prices, discount, delivery charge or platform fee requires the "orders.edit_pricing" permission.');
    const lines = await this.withProducts(dto.items);
    const created: any = await this.crud.createWebsite(
      {
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
        customerEmail: dto.customerEmail,
        shippingAddress: dto.shippingAddress,
        items: lines.map((l) => ({ productId: l.productId, productVariationId: l.productVariationId, quantity: l.quantity })),
        couponCode: dto.couponCode,
        deliveryZoneId: dto.deliveryZoneId,
        storeId: dto.storeId,
        customerId: dto.customerId,
        sourcePlatform: 'BIKUBUY',
        orderNumberMode: dto.orderNumberMode,
        manualOrderNumber: dto.manualOrderNumber,
        initialStatus: dto.initialStatus,
        paymentStatus: dto.initialPaymentStatus,
        paymentAmount: dto.paymentAmount,
      } as any,
      actorId,
    );
    const warnings: string[] = [];
    let result: any = created;
    if (dto.shippingAddressSnapshot) {
      try {
        if (buildAddressSnapshot(dto.shippingAddressSnapshot)) {
          result = await this.crud.updateWebsite(created.id, { shippingAddressSnapshot: dto.shippingAddressSnapshot } as any, actorId);
        }
      } catch (err) {
        warnings.push('The order was created, but the structured address details could not be saved. Open Edit to add them.');
        this.logger.warn(`address snapshot after create failed: ${err instanceof Error ? err.name : 'error'}`);
      }
    }
    if (adjusts) {
      try {
        result = await this.orders.updateItems(
          created.id,
          {
            items: lines.map((l) => ({ productId: l.productId, productVariationId: l.productVariationId, quantity: l.quantity, ...(l.unitPrice !== undefined ? { unitPrice: l.unitPrice } : {}) })),
            ...(dto.discountAmount !== undefined ? { discountAmount: dto.discountAmount } : {}),
            ...(dto.deliveryCharge !== undefined ? { deliveryCharge: dto.deliveryCharge } : {}),
            ...(dto.platformFee !== undefined ? { platformFee: dto.platformFee } : {}),
          } as any,
          actorId,
        );
      } catch (err) {
        const msg = err instanceof BadRequestException || err instanceof ConflictException ? err.message : 'an unexpected error';
        warnings.push(`The order ${created.orderNumber} was created, but the price adjustments were NOT applied (${msg}). Open Edit to adjust them.`);
      }
    }
    return { ...withOrderIdentity(result), manage: { kind, warnings } };
  }

  // ------------------------------------------------------------------------------------------------ edit
  async edit(id: string, dto: ManageUpdateOrderDto, actorId: string) {
    await this.need(actorId, 'orders.update', 'Editing an order requires the "orders.update" permission.');
    if (dto.paymentMethod !== undefined && !(await this.orders.isSuperAdminActor(actorId))) {
      throw new ForbiddenException('Only a Super Admin can change the payment method.');
    }
    const bad = forbiddenEditFields(dto as any);
    if (bad.length) throw new BadRequestException(`These fields cannot be changed here: ${bad.join(', ')}. Order status and payment status have their own actions.`);

    const order: any = await this.orders.findOne(id);
    await assertNotHistoricalOrder(order, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    if (order.offloadedAt) throw new ConflictException(`Order ${order.orderNumber} is offloaded; restore it before editing.`);
    const kind = classifyOrderKind(order);
    if (dto.expectedUpdatedAt && new Date(dto.expectedUpdatedAt).getTime() !== new Date(order.updatedAt).getTime()) {
      throw new ConflictException({ code: 'STALE_ORDER', message: `Order ${order.orderNumber} was changed by someone else - reload it and apply your changes again.` });
    }

    const problems = [...customerProblems(dto as any, false), ...addressSnapshotProblems(dto.shippingAddressSnapshot)];
    if (problems.length) throw new BadRequestException(problems);

    // ---- platform rules (server authority; the third-party path judges them again under the row lock)
    const subject = {
      kind, status: order.status, paymentStatus: order.paymentStatus, hasInvoice: !!order.invoice, paymentCount: (order.payments ?? []).length,
      deleted: !!order.deletedAt, offloaded: !!order.offloadedAt, sourcePlatform: order.sourcePlatform ?? null, sourceName: order.sourceName ?? null,
      externalOrderId: order.externalOrderId ?? null,
    };
    const platformReq = { sourcePlatform: dto.sourcePlatform, sourceName: dto.sourceName, confirmConvertToWebsite: dto.confirmConvertToWebsite };
    const verdict = decidePlatformChange(subject, platformReq);
    if (verdict.problems.length) throw new BadRequestException({ code: verdict.code, message: verdict.problems[0], problems: verdict.problems });
    if (verdict.decision.action === 'CONVERT_TO_WEBSITE') {
      await this.need(actorId, 'orders.create', 'Converting an order to a website order requires the "orders.create" permission.');
    }

    return kind === 'THIRD_PARTY' ? this.editThirdParty(order, dto, actorId, verdict.decision.action !== 'NONE') : this.editWebsite(order, dto, actorId);
  }

  private async editThirdParty(order: any, dto: ManageUpdateOrderDto, actorId: string, platformAsked: boolean) {
    const patch: Record<string, unknown> = {};
    const detailKeys = ['customerName', 'customerPhone', 'customerEmail', 'shippingAddress', 'sourceUrl', 'externalStatus', 'externalPaymentStatus'] as const;
    Object.assign(patch, changedDetailFields(order, dto as any, detailKeys));
    // the form shows customerEmail as an empty box when there is none: "" must not become an invalid-email write
    if (patch.customerEmail === null) delete patch.customerEmail;
    const pm = changedDetailFields({ paymentMethod: order.paymentMethodSnapshot }, dto as any, ['paymentMethod']);
    if (pm.paymentMethod !== undefined) patch.paymentMethod = pm.paymentMethod ?? '';
    if (dto.shippingAddressSnapshot !== undefined && !sameJson(buildAddressSnapshot(dto.shippingAddressSnapshot), order.shippingAddressSnapshot)) {
      patch.shippingAddressSnapshot = dto.shippingAddressSnapshot;
    }

    let linesTouched = false;
    if (dto.items) {
      const { problems, lines } = this.thirdPartyLines(dto.items);
      if (problems.length) throw new BadRequestException(problems);
      if (itemsChanged(order.items ?? [], lines as IncomingLine[])) {
        linesTouched = true;
        patch.items = lines;
      }
    }
    const money = changedMoneyFields(order, dto);
    if (money.discountAmount !== undefined) patch.discountAmount = money.discountAmount;
    if (money.deliveryCharge !== undefined) patch.deliveryCharge = money.deliveryCharge;
    if ((linesTouched || Object.keys(money).length) && dto.total !== undefined) patch.total = dto.total;
    if (dto.expectedUpdatedAt) patch.expectedUpdatedAt = dto.expectedUpdatedAt;
    if (dto.deliveryZoneId !== undefined && dto.deliveryZoneId !== (order.deliveryZoneId ?? '') && dto.deliveryZoneId !== '') {
      throw new BadRequestException('A third-party order keeps the delivery charge the platform recorded; there is no delivery zone to set.');
    }

    const nothingElse = Object.keys(patch).filter((k) => k !== 'expectedUpdatedAt').length === 0 && money.platformFee === undefined;
    if (nothingElse && !platformAsked) throw new BadRequestException('Nothing to update');
    const updated = await this.crud.updateThirdParty(order.id, patch as any, actorId, {
      ...(platformAsked ? { platformRequest: { sourcePlatform: dto.sourcePlatform, sourceName: dto.sourceName, confirmConvertToWebsite: dto.confirmConvertToWebsite } } : {}),
      ...(money.platformFee !== undefined ? { platformFee: money.platformFee } : {}),
    });
    return {
      ...withOrderIdentity(updated as any),
      manage: {
        kind: classifyOrderKind(updated as any),
        changed: summarizeEdit({
          details: Object.keys(patch).filter((k) => !['items', 'expectedUpdatedAt', 'total', 'discountAmount', 'deliveryCharge'].includes(k)),
          items: linesTouched,
          money: Object.keys(money),
          platform: platformAsked ? (classifyOrderKind(updated as any) === 'WEBSITE' ? 'CONVERT_TO_WEBSITE' : 'RETARGET') : 'NONE',
        }),
      },
    };
  }

  private async editWebsite(order: any, dto: ManageUpdateOrderDto, actorId: string) {
    if (dto.paymentMethod !== undefined && !(EDITABLE_PAYMENT_METHODS as readonly string[]).includes(dto.paymentMethod.trim().toLowerCase())) {
      throw new BadRequestException('Choose COD, bKash, Nagad or Bank as the payment method.');
    }
    // fields that only exist on third-party orders / are locked on a website order
    if (dto.sourceUrl !== undefined && (dto.sourceUrl ?? '') !== (order.sourceUrl ?? '')) {
      throw new BadRequestException({ code: 'WEBSITE_PLATFORM_LOCKED', message: 'A website order always stays on the Website platform. It cannot be moved to another platform.' });
    }
    if ((dto.externalStatus ?? '') !== '' || (dto.externalPaymentStatus ?? '') !== '') {
      throw new BadRequestException('External status fields only apply to third-party orders');
    }

    const details = changedDetailFields(order, dto as any, ['customerName', 'customerPhone', 'customerEmail', 'shippingAddress']);
    if (details.customerEmail === null) delete details.customerEmail;
    const detailPatch: Record<string, unknown> = { ...details };
    if (dto.shippingAddressSnapshot !== undefined) {
      if (!sameJson(buildAddressSnapshot(dto.shippingAddressSnapshot), order.shippingAddressSnapshot)) detailPatch.shippingAddressSnapshot = dto.shippingAddressSnapshot;
    }

    const current = (order.items ?? []) as any[];
    const incoming = dto.items ? await this.withProducts(dto.items) : null;
    const itemsTouched = !!incoming && itemsChanged(current, incoming as IncomingLine[]);
    const money = changedMoneyFields(order, dto);
    const zoneChanged = !!dto.deliveryZoneId && dto.deliveryZoneId !== (order.deliveryZoneId ?? '');

    const methodChanged = dto.paymentMethod !== undefined && dto.paymentMethod.trim().toLowerCase() !== String(order.paymentMethodSnapshot ?? 'cod').toLowerCase();
    const moneyOrItems = itemsTouched || Object.keys(money).length > 0 || zoneChanged || (!!incoming && incoming.some((l) => priceOverrideFor(current, l as any) !== undefined));
    const detailChanged = Object.keys(detailPatch).length > 0;
    if (!moneyOrItems && !detailChanged && !methodChanged) throw new BadRequestException('Nothing to update');

    if (moneyOrItems) {
      // items / prices / discount / delivery / platform fee of a website order: the existing safe-edit path (PENDING only, net stock
      // deltas, payment + invoice guards, coupon minimum). It is validated with a dry run first so that a refusal happens BEFORE
      // the detail edit below writes anything.
      const lines = (incoming ?? current.map((i) => ({ productId: i.productId, productVariationId: i.productVariationId, quantity: i.quantity }))) as any[];
      const itemsDto: any = {
        items: lines.map((l) => {
          const price = incoming ? priceOverrideFor(current, l) : undefined;
          return { productId: l.productId, productVariationId: l.productVariationId, quantity: l.quantity, ...(price !== undefined ? { unitPrice: price } : {}) };
        }),
        ...money,
        ...(zoneChanged ? { deliveryZoneId: dto.deliveryZoneId } : {}),
      };
      if (dto.total !== undefined) {
        const preview: any = await this.orders.updateItems(order.id, { ...itemsDto, dryRun: true }, actorId);
        if (Math.round(Number(preview.total) * 100) !== Math.round(dto.total * 100)) {
          throw new BadRequestException(`The total would be ${Number(preview.total).toFixed(2)}, not ${dto.total.toFixed(2)}. Reload the totals and try again.`);
        }
      } else {
        await this.orders.updateItems(order.id, { ...itemsDto, dryRun: true }, actorId);
      }
      await this.orders.updateItems(order.id, itemsDto, actorId);
    }
    if (detailChanged) await this.crud.updateWebsite(order.id, detailPatch as any, actorId);

    if (methodChanged) await this.orders.updatePaymentMethod(order.id, dto.paymentMethod!, actorId);
    const updated: any = await this.orders.findOne(order.id);
    return {
      ...withOrderIdentity(updated),
      manage: {
        kind: 'WEBSITE' as const,
        changed: summarizeEdit({ details: [...Object.keys(detailPatch), ...(methodChanged ? ['paymentMethod'] : [])], items: itemsTouched, money: [...Object.keys(money), ...(zoneChanged ? ['deliveryZone'] : [])], platform: 'NONE' }),
      },
    };
  }
}
