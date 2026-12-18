/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ORDER_EVENT_METADATA_MAX_BYTES,
  ORDER_EVENT_NOTE_MAX,
  buildOrderEventData,
  recordOrderEvent,
  resolveOrderCreationChannel,
} from './order-foundation.util';

const root = join(__dirname, '../../../prisma');
const schema = readFileSync(join(root, 'schema.prisma'), 'utf8');
const sql = readFileSync(join(root, 'migrations/20270105010000_order_data_foundation/migration.sql'), 'utf8');
const model = (name: string) => {
  const i = schema.indexOf(`model ${name} {`);
  return schema.slice(i, schema.indexOf('\n}', i));
};

describe('resolveOrderCreationChannel (Phase 11CA)', () => {
  it('a stored channel always wins', () => {
    expect(resolveOrderCreationChannel({ creationChannel: 'THIRD_PARTY', importSource: 'x', createdById: 'u' })).toBe('THIRD_PARTY');
  });
  it('derives the channel for pre-existing orders from the legacy columns', () => {
    expect(resolveOrderCreationChannel({ importSource: 'daraz', createdById: 'u' })).toBe('CSV_IMPORT');
    expect(resolveOrderCreationChannel({ createdById: 'u' })).toBe('ADMIN');
    expect(resolveOrderCreationChannel({})).toBe('WEBSITE');
    expect(resolveOrderCreationChannel({ creationChannel: null, importSource: null, createdById: null })).toBe('WEBSITE');
  });
});

describe('order events (Phase 11CA)', () => {
  const base = { orderId: 'o1', type: 'STATUS_CHANGED', actorType: 'ADMIN' } as const;

  it('shapes a row: trims/clips text, nulls missing optionals, keeps the order number snapshot', () => {
    const d = buildOrderEventData({ ...base, orderNumber: ' BK-1 ', note: '  ' + 'x'.repeat(900), fromStatus: 'PENDING', toStatus: 'CONFIRMED' });
    expect(d.orderNumberSnapshot).toBe('BK-1');
    expect(d.note).toHaveLength(ORDER_EVENT_NOTE_MAX);
    expect(d.fromStatus).toBe('PENDING');
    expect(d.actorId).toBeNull();
    expect(d.dedupeKey).toBeNull();
    expect(d.metadata).toBeUndefined();
  });

  it('drops oversize metadata instead of storing it, and rejects programming errors', () => {
    const big = buildOrderEventData({ ...base, metadata: { blob: 'x'.repeat(ORDER_EVENT_METADATA_MAX_BYTES + 1) } });
    expect(big.metadata).toEqual({ truncated: true });
    expect(() => buildOrderEventData({ ...base, orderId: '' })).toThrow();
    expect(() => buildOrderEventData({ ...base, type: 'NOPE' as any })).toThrow();
    expect(() => buildOrderEventData({ ...base, actorType: 'ROBOT' as any })).toThrow();
  });

  it('records with INSERT only and a duplicate dedupeKey is a harmless no-op', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'e1' });
    const db: any = { orderEvent: { create } };
    expect(await recordOrderEvent(db, { ...base, dedupeKey: 'import:r1:created' })).toEqual({ created: true, id: 'e1' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(Object.keys(db.orderEvent)).toEqual(['create']); // the structural client offers no update/delete

    create.mockRejectedValue({ code: 'P2002', meta: { target: ['dedupeKey'] } });
    expect(await recordOrderEvent(db, { ...base, dedupeKey: 'import:r1:created' })).toEqual({ created: false });
  });

  it('any other failure (including a unique violation without a dedupeKey) still propagates', async () => {
    const db: any = { orderEvent: { create: jest.fn().mockRejectedValue({ code: 'P2002', meta: { target: ['dedupeKey'] } }) } };
    await expect(recordOrderEvent(db, base)).rejects.toBeTruthy();
    const db2: any = { orderEvent: { create: jest.fn().mockRejectedValue(new Error('db down')) } };
    await expect(recordOrderEvent(db2, { ...base, dedupeKey: 'k' })).rejects.toBeTruthy();
  });
});

describe('Phase 11CA schema + migration are additive and backward compatible', () => {
  const orderCols = ['creationChannel', 'paymentMethodSnapshot', 'shippingAddressSnapshot', 'deliveryEstimateSnapshot', 'deliveryWeightKgSnapshot', 'couponCodeSnapshot', 'couponDiscountType', 'couponDiscountValue'];
  const itemCols = ['listPriceSnapshot', 'discountAmountSnapshot', 'purchasePriceSnapshot', 'variationLabelSnapshot', 'imageSnapshot', 'weightSnapshot', 'campaignNameSnapshot'];

  it('every new Order / OrderItem column is OPTIONAL in the schema and nullable in SQL', () => {
    for (const c of orderCols) {
      expect(model('Order')).toMatch(new RegExp(`\\n\\s+${c}\\s+[A-Za-z]+\\?`));
      expect(sql).toMatch(new RegExp(`ADD COLUMN "${c}" [A-Z0-9()," a-zA-Z]+(,|;)`));
    }
    for (const c of itemCols) {
      expect(model('OrderItem')).toMatch(new RegExp(`\\n\\s+${c}\\s+[A-Za-z]+\\?`));
    }
    expect(sql).not.toMatch(/NOT NULL[^\n]*\n[^\n]*ADD COLUMN|ADD COLUMN[^\n]*NOT NULL/);
  });

  it('the migration never drops, deletes, rewrites or alters existing data or constraints', () => {
    // statements only: comments and the referential actions of the new foreign key ("ON DELETE SET NULL ON UPDATE CASCADE") excluded
    const stmts = sql.replace(/--[^\n]*/g, '').replace(/ON (DELETE|UPDATE) (SET NULL|CASCADE)/g, '');
    expect(stmts).not.toMatch(/\bDROP\b|\bDELETE\b|\bTRUNCATE\b|\bUPDATE\b|\bRENAME\b|ALTER COLUMN|ALTER TYPE/i);
    // only the two known tables are altered, and only with ADD COLUMN
    const alters = sql.match(/ALTER TABLE "[a-z_]+"\s+ADD COLUMN/g) ?? [];
    expect(alters).toHaveLength(2);
    expect(sql.match(/ALTER TABLE "[a-z_]+"/g)).toEqual(['ALTER TABLE "orders"', 'ALTER TABLE "order_items"', 'ALTER TABLE "order_events"']);
  });

  it('existing order columns that checkout / stock / payment rely on are untouched', () => {
    const o = model('Order');
    for (const c of ['orderNumber   String        @unique', 'idempotencyKey      String?       @unique', 'externalOrderNumber String?', 'sourcePlatform OrderSource?', 'deliveryZoneNameSnapshot String?']) {
      expect(o).toContain(c);
    }
    expect(model('OrderItem')).toContain('unitPrice Decimal @db.Decimal(12, 2)');
    expect(schema).toContain('@@unique([importSource, externalOrderId])');
  });

  it('order_events is append-only by design: orderId is not a foreign key, the actor is SetNull', () => {
    const m = model('OrderEvent');
    expect(m).not.toMatch(/order\s+Order\s+@relation/);
    expect(m).toContain('onDelete: SetNull');
    expect(sql.match(/ADD CONSTRAINT/g)).toHaveLength(1);
    expect(sql).toContain('REFERENCES "users"("id") ON DELETE SET NULL');
    expect(schema).toContain('@relation("OrderEventActor")');
  });
});

describe('order offer snapshots (historical pricing)', () => {
  const offerMigration = readFileSync(join(root, 'migrations/20270127010000_order_offer_snapshots/migration.sql'), 'utf8');

  it('adds nullable winning-offer fields without changing existing order history', () => {
    const item = model('OrderItem');
    expect(item).toMatch(/promotionTypeSnapshot\s+String\?\s+@db\.VarChar\(20\)/);
    expect(item).toMatch(/promotionNameSnapshot\s+String\?\s+@db\.VarChar\(255\)/);
    expect(offerMigration).toContain('ADD COLUMN "promotionTypeSnapshot" VARCHAR(20)');
    expect(offerMigration).toContain('ADD COLUMN "promotionNameSnapshot" VARCHAR(255)');
    expect(offerMigration).not.toMatch(/\bDROP\b|\bDELETE\b|\bUPDATE\b|NOT NULL/i);
  });
});
