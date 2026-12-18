import { changedDetailFields, diffOrderLines, staffActor } from './order-history.util';
import { buildOrderEventData, recordOrderEvent } from './order-foundation.util';

describe('diffOrderLines — what changed in an item edit', () => {
  const L = (v: string, quantity: number, name?: string) => ({ productVariationId: v, productId: `p-${v}`, quantity, name });

  it('reports added, removed and quantity-changed lines and omits unchanged ones', () => {
    const out = diffOrderLines([L('v1', 2, 'Helmet'), L('v2', 1, 'Gloves'), L('v3', 4, 'Lock')], [L('v1', 5, 'Helmet'), L('v3', 4, 'Lock'), L('v4', 1, 'Bell')]);
    expect(out).toEqual([
      { variationId: 'v1', from: 2, to: 5, kind: 'QUANTITY_CHANGED', name: 'Helmet' },
      { variationId: 'v2', from: 1, to: 0, kind: 'REMOVED', name: 'Gloves' },
      { variationId: 'v4', from: 0, to: 1, kind: 'ADDED', name: 'Bell' },
    ]);
  });

  it('returns nothing when the lists are equal, regardless of order', () => {
    expect(diffOrderLines([L('v1', 2), L('v2', 3)], [L('v2', 3), L('v1', 2)])).toEqual([]);
  });
});

describe('changedDetailFields — field names only', () => {
  it('lists only the fields whose value really changed, never the values', () => {
    const current = { customerName: 'A', customerPhone: '017', shippingAddress: 'X' };
    const out = changedDetailFields(current, { customerName: 'A', customerPhone: '018', shippingAddress: undefined });
    expect(out).toEqual(['customerPhone']);
    expect(JSON.stringify(out)).not.toContain('018');
  });
});

describe('staffActor', () => {
  it('is ADMIN with the id, or SYSTEM without one', () => {
    expect(staffActor('u1')).toEqual({ actorType: 'ADMIN', actorId: 'u1' });
    expect(staffActor(undefined)).toEqual({ actorType: 'SYSTEM', actorId: null });
  });
});

describe('order events carry who / what and replay keys', () => {
  it('buildOrderEventData keeps actor, status movement and metadata', () => {
    const d = buildOrderEventData({
      orderId: 'o1', orderNumber: 'BK-1', type: 'ITEMS_EDITED', actorType: 'ADMIN', actorId: 'u1',
      metadata: { changes: [{ variationId: 'v1', from: 1, to: 2 }] }, dedupeKey: 'items:abc',
    });
    expect(d).toMatchObject({ orderId: 'o1', orderNumberSnapshot: 'BK-1', type: 'ITEMS_EDITED', actorType: 'ADMIN', actorId: 'u1', dedupeKey: 'items:abc' });
    expect(d.metadata).toEqual({ changes: [{ variationId: 'v1', from: 1, to: 2 }] });
  });

  it('recording the same dedupeKey twice stores one row', async () => {
    const rows: any[] = [];
    const db: any = {
      orderEvent: {
        create: async ({ data }: any) => {
          if (rows.some((r) => r.dedupeKey === data.dedupeKey)) throw Object.assign(new Error('dup'), { code: 'P2002', meta: { target: ['dedupeKey'] } });
          rows.push(data);
          return { id: `e${rows.length}` };
        },
      },
    };
    const input = { orderId: 'o1', type: 'ITEMS_EDITED' as const, actorType: 'ADMIN' as const, actorId: 'u1', dedupeKey: 'items:abc' };
    expect((await recordOrderEvent(db, input)).created).toBe(true);
    expect((await recordOrderEvent(db, input)).created).toBe(false);
    expect(rows).toHaveLength(1);
  });
});
