// PHASE 06B — safe campaign deletion. PURE (no Nest, no Prisma client): the deletion rules and the delete flow live here so
// they can be tested without a database. CampaignService / CampaignController are thin wiring around it.
//
// WHAT A DELETE TOUCHES (verified against prisma/schema.prisma + migrations):
//   * campaigns               — the row itself.
//   * campaign_products       — the join rows of THIS campaign only (FK campaignId ON DELETE CASCADE). They are pure
//                               configuration (campaign price / planning stock figure); the Product rows they point at are NOT
//                               deleted (the cascade runs from Product -> CampaignProduct, never the other way).
//   * order_items.campaignId  — FK ON DELETE SET NULL: the DB would silently erase which campaign priced a historical order
//                               line (and the per-campaign sold-units count that campaignStockLimit relies on). Order items
//                               themselves are never deleted. 06B therefore REFUSES to delete a campaign any order line
//                               still points at, instead of letting SET NULL rewrite history.
//   * campaigns.banner        — a plain URL string; the media file is NOT deleted (the media library owns its files and has
//                               its own "in use" check). Nothing to clean up here.
//   * reminder job            — the scheduled start-date reminder is cancelled AFTER the row is gone.
// Nothing else (products, orders, customers, inventory, newsletter, analytics) is read or written.
import { deriveCampaignStatus } from './campaign-export.core';

export type CampaignDeleteBlockCode = 'ACTIVE' | 'HAS_ORDERS';

export class CampaignDeleteError extends Error {
  readonly code: CampaignDeleteBlockCode | 'NOT_FOUND';
  // (no constructor parameter properties: this file is also loaded by plain Node type-stripping in the tests)
  constructor(code: CampaignDeleteBlockCode | 'NOT_FOUND', message: string) {
    super(message);
    this.name = 'CampaignDeleteError';
    this.code = code;
  }
}

export interface CampaignDeleteFacts {
  id: string;
  name: string;
  isActive: boolean;
  startsAt: Date;
  endsAt: Date;
  /** order lines whose campaignId is this campaign */
  orderItemCount: number;
}

export type CampaignDeleteDecision =
  | { allowed: true }
  | { allowed: false; code: CampaignDeleteBlockCode; message: string };

/** The deletion rules, in priority order. Pure: the same facts always give the same answer. */
export function evaluateCampaignDeletion(facts: CampaignDeleteFacts, now: Date = new Date()): CampaignDeleteDecision {
  const status = deriveCampaignStatus(facts, now);
  if (status === 'Active') {
    return {
      allowed: false,
      code: 'ACTIVE',
      message: `"${facts.name}" is live right now, so it cannot be deleted. Deactivate it first (or wait until it ends), then delete it.`,
    };
  }
  if (facts.orderItemCount > 0) {
    const n = facts.orderItemCount;
    return {
      allowed: false,
      code: 'HAS_ORDERS',
      message:
        `"${facts.name}" cannot be deleted because ${n} order line${n === 1 ? '' : 's'} ${n === 1 ? 'was' : 'were'} priced through it. ` +
        `Deleting it would erase that order history. Set it to inactive instead to take it off the storefront.`,
    };
  }
  return { allowed: true };
}

/** What the data layer must offer. Every method is scoped to ONE campaign id. */
export interface CampaignDeletePort {
  /** runs `fn` in a single transaction (facts are re-read and the delete happens inside it) */
  transaction<T>(fn: (tx: CampaignDeleteTx) => Promise<T>): Promise<T>;
}
export interface CampaignDeleteTx {
  findCampaign(id: string): Promise<{ id: string; name: string; isActive: boolean; startsAt: Date; endsAt: Date } | null>;
  countOrderItems(campaignId: string): Promise<number>;
  productIds(campaignId: string): Promise<string[]>;
  /** removes ONLY this campaign's campaign_products rows */
  deleteCampaignProducts(campaignId: string): Promise<void>;
  /** removes ONLY this campaign row */
  deleteCampaign(id: string): Promise<void>;
}

export interface CampaignDeleteResult {
  id: string;
  name: string;
  /** product ids that were attached (for cache invalidation / live notify) — the products themselves are untouched */
  productIds: string[];
  /** how many campaign↔product links were removed */
  unlinkedProducts: number;
}

/**
 * Checks and deletes in ONE transaction: the facts are re-read inside it, so a campaign that went live (or got an order)
 * between the admin opening the dialog and confirming is still refused.
 */
export async function runCampaignDelete(port: CampaignDeletePort, id: string, now: Date = new Date()): Promise<CampaignDeleteResult> {
  return port.transaction(async (tx) => {
    const c = await tx.findCampaign(id);
    if (!c) throw new CampaignDeleteError('NOT_FOUND', 'Campaign not found');
    const orderItemCount = await tx.countOrderItems(id);
    const decision = evaluateCampaignDeletion({ ...c, orderItemCount }, now);
    if (!decision.allowed) throw new CampaignDeleteError(decision.code, decision.message);
    const productIds = await tx.productIds(id);
    await tx.deleteCampaignProducts(id);
    await tx.deleteCampaign(id);
    return { id: c.id, name: c.name, productIds, unlinkedProducts: productIds.length };
  });
}
