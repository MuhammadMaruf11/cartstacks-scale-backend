import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { UpdateOrderNumberingDto } from './dto/update-order-numbering.dto';
import {
  defaultPrefixFromSlug,
  formatOrderNumber,
  validateManualOrderNumber,
  validateSequenceConfig,
} from './order-number.util';
import {
  ensureShopSequence,
  globalPrefix,
  orderNumberTaken,
} from './order-number.db';

const SUGGEST_NOTE =
  'Preview only - this number is NOT reserved. Another order may take it first; automatic numbering assigns the real number atomically when the order is saved.';

/** Admin side of order numbering: per-shop configuration and "suggest next number". */
@Injectable()
export class OrderNumberingService {
  private readonly logger = new Logger(OrderNumberingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** Global (shop-less) sequence + every shop with its sequence. Two queries + one for the global row. */
  async overview() {
    const [stores, sequences, counter, prefix] = await Promise.all([
      this.prisma.store.findMany({
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        take: 500,
        select: { id: true, name: true, slug: true, isActive: true },
      }),
      this.prisma.$queryRaw<
        Array<{
          storeId: string;
          prefix: string;
          separator: string;
          padding: number;
          nextValue: bigint;
        }>
      >`SELECT "storeId", prefix, separator, padding, "nextValue" FROM order_number_sequences WHERE "storeId" IS NOT NULL`,
      this.prisma.$queryRaw<
        Array<{ nextValue: bigint }>
      >`SELECT "nextValue" FROM order_number_counters WHERE id = 1`,
      this.prisma.$transaction((tx) => globalPrefix(tx)),
    ]);
    const seqByStore = new Map(sequences.map((s) => [s.storeId, s]));
    const globalNext = counter[0]?.nextValue ?? 1n;
    return {
      global: {
        prefix,
        padding: 6,
        nextValue: Number(globalNext),
        nextNumber: `${prefix}${String(globalNext).padStart(6, '0')}`,
        note: 'Used for orders that do not belong to a single shop. Existing orders keep their numbers.',
      },
      shops: stores.map((s) => {
        const q = seqByStore.get(s.id);
        const fmt = q
          ? { prefix: q.prefix, separator: q.separator, padding: q.padding }
          : {
              prefix: defaultPrefixFromSlug(s.slug),
              separator: '-',
              padding: 6,
            };
        const next = q ? q.nextValue : 1n;
        return {
          storeId: s.id,
          name: s.name,
          isActive: s.isActive,
          configured: !!q,
          ...fmt,
          nextValue: Number(next),
          nextNumber: formatOrderNumber(fmt, next),
        };
      }),
    };
  }

  /**
   * SUGGEST = a read-only preview of the next free number (it is never reserved, nothing is consumed, so an
   * abandoned form leaves the sequence untouched). GENERATE = automatic numbering: the number is allocated
   * atomically inside the order's own transaction when the order is saved.
   * First use of a shop creates its default sequence row (idempotent).
   */
  async suggest(storeId?: string | null) {
    if (!storeId) {
      const [counter, prefix] = await Promise.all([
        this.prisma.$queryRaw<
          Array<{ nextValue: bigint }>
        >`SELECT "nextValue" FROM order_number_counters WHERE id = 1`,
        this.prisma.$transaction((tx) => globalPrefix(tx)),
      ]);
      let n = counter[0]?.nextValue ?? 1n;
      for (let i = 0; i < 50; i++, n++) {
        const candidate = `${prefix}${String(n).padStart(6, '0')}`;
        if (!(await orderNumberTaken(this.prisma, candidate)))
          return {
            scope: 'GLOBAL',
            suggestion: candidate,
            reserved: false,
            note: SUGGEST_NOTE,
          };
      }
      throw new ConflictException('Could not find a free number');
    }
    await this.prisma.$transaction((tx) => ensureShopSequence(tx, storeId));
    const rows = await this.prisma.$queryRaw<
      Array<{
        prefix: string;
        separator: string;
        padding: number;
        nextValue: bigint;
      }>
    >`SELECT prefix, separator, padding, "nextValue" FROM order_number_sequences WHERE "scopeKey" = ${storeId}`;
    if (!rows[0]) throw new NotFoundException('Shop not found');
    let n = rows[0].nextValue;
    for (let i = 0; i < 50; i++, n++) {
      const candidate = formatOrderNumber(rows[0], n);
      if (!(await orderNumberTaken(this.prisma, candidate)))
        return {
          scope: 'SHOP',
          storeId,
          suggestion: candidate,
          reserved: false,
          note: SUGGEST_NOTE,
        };
    }
    throw new ConflictException('Could not find a free number');
  }

  /** Live duplicate check for the manual-entry field (format + uniqueness). */
  async checkManual(value: string) {
    const v = validateManualOrderNumber(value);
    if (!v.ok) return { valid: false, available: false, message: v.message };
    const taken = await orderNumberTaken(this.prisma, v.value);
    return {
      valid: true,
      available: !taken,
      message: taken ? 'This order number is already used' : 'Available',
    };
  }

  /** Update a shop's prefix / separator / digits / next number. Never touches existing orders. */
  async updateShop(
    storeId: string,
    dto: UpdateOrderNumberingDto,
    actorId: string | null,
  ) {
    const parsed = validateSequenceConfig(dto);
    if (!parsed.ok) throw new BadRequestException(parsed.message);
    const patch = parsed.value;
    if (!Object.keys(patch).length)
      throw new BadRequestException('Nothing to update');

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await ensureShopSequence(tx, storeId);
        // Row lock: serialises with concurrent order creation of this shop.
        const cur = (
          await tx.$queryRaw<
            Array<{
              prefix: string;
              separator: string;
              padding: number;
              nextValue: bigint;
            }>
          >`
            SELECT prefix, separator, padding, "nextValue" FROM order_number_sequences WHERE "scopeKey" = ${storeId} FOR UPDATE`
        )[0];
        if (!cur) throw new NotFoundException('Shop not found');

        const next = {
          prefix: patch.prefix ?? cur.prefix,
          separator: patch.separator ?? cur.separator,
          padding: patch.padding ?? cur.padding,
        };
        let nextValue = patch.nextValue ?? cur.nextValue;
        if (patch.nextValue !== undefined && patch.nextValue < cur.nextValue) {
          throw new BadRequestException(
            'The next number cannot be lower than the current one (numbers are never reused)',
          );
        }
        // Whatever the new shape, never start at or below a number that already exists in that shape.
        const used = await tx.$queryRaw<Array<{ m: bigint | null }>>`
          SELECT MAX(substr("orderNumber", length(${next.prefix + next.separator}) + 1)::bigint) AS m
            FROM orders
           WHERE "orderNumber" ~ ('^' || ${next.prefix} || ${next.separator === '' ? '' : '\\' + next.separator} || '[0-9]{1,15}$')`;
        const maxUsed = used[0]?.m ?? 0n;
        if (nextValue <= maxUsed) nextValue = maxUsed + 1n;

        await tx.$executeRaw`
          UPDATE order_number_sequences
             SET prefix = ${next.prefix}, separator = ${next.separator}, padding = ${next.padding},
                 "nextValue" = ${nextValue}, "updatedAt" = now()
           WHERE "scopeKey" = ${storeId}`;
        return { before: cur, after: { ...next, nextValue } };
      });

      await this.auditLog
        .record({
          actorId,
          action: 'order_numbering.update',
          module: 'orders',
          entityId: storeId,
          before: {
            ...result.before,
            nextValue: Number(result.before.nextValue),
          },
          after: { ...result.after, nextValue: Number(result.after.nextValue) },
        })
        .catch((e) =>
          this.logger.warn(
            `Audit log failed: ${e instanceof Error ? e.message : e}`,
          ),
        );

      return {
        storeId,
        ...result.after,
        nextValue: Number(result.after.nextValue),
        nextNumber: formatOrderNumber(result.after, result.after.nextValue),
      };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2010'
      ) {
        // raw-query unique violation (prefix already used by another shop)
        throw new ConflictException(
          'This prefix is already used by another shop',
        );
      }
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'This prefix is already used by another shop',
        );
      }
      throw err;
    }
  }
}
