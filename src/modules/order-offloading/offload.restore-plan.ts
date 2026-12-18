// Pure restore planning (PHASE 11EH): decides, from the packaged record and what exists in the database right now,
// whether an order can be restored and exactly what the restore will do or why it cannot. No I/O.
import type { OrderBundle } from './offload.package';

export interface RestoreLock {
  id: string;
  offloadedAt: Date | string | null;
  offloadPackageId: string | null;
  deletedAt?: Date | string | null;
  itemCount: number;
}

/** What currently exists in the database (all computed by the store inside the restore transaction). */
export interface RestoreLookups {
  products: Set<string>;
  variations: Set<string>;
  campaigns: Set<string>;
  users: Set<string>;
  platforms: Set<string>;
  /** keys of OrderPlatform rows that exist (a recreated platform must not collide) */
  platformKeys: Set<string>;
  stores: Set<string>;
  coupons: Set<string>;
  zones: Set<string>;
  /** Other orders that already use one of this order's unique identifiers (only checked when the row has to be re-created). */
  conflicts: { code: string; message: string }[];
}

export interface RestorePlan {
  mode: 'FILL_STUB' | 'RECREATE';
  errors: { code: string; message: string }[];
  warnings: string[];
  /** item ids whose variation / campaign no longer exists and is restored as NULL (the snapshot columns keep the name) */
  nullVariationItems: string[];
  nullCampaignItems: string[];
  /** order columns to restore as NULL because the referenced row is gone (RECREATE only) */
  nullOrderRefs: string[];
  recreatePlatform: boolean;
  /** true when anything above changed the packaged data, so the byte-exact digest comparison does not apply */
  adjusted: boolean;
}

export function planRestore(bundle: OrderBundle, lock: RestoreLock | null, packageId: string, look: RestoreLookups): RestorePlan {
  const plan: RestorePlan = {
    mode: lock ? 'FILL_STUB' : 'RECREATE',
    errors: [],
    warnings: [],
    nullVariationItems: [],
    nullCampaignItems: [],
    nullOrderRefs: [],
    recreatePlatform: false,
    adjusted: false,
  };
  const err = (code: string, message: string) => plan.errors.push({ code, message });
  const o = bundle.order;

  if (lock) {
    if (!lock.offloadedAt) err('ORDER_ALREADY_LIVE', `Order ${o.orderNumber} is already in the database (not offloaded); nothing was changed.`);
    else if (lock.offloadPackageId !== packageId) err('OFFLOADED_IN_OTHER_PACKAGE', `Order ${o.orderNumber} is currently offloaded by a different package.`);
    if (lock.itemCount > 0) err('ITEMS_PRESENT', `Order ${o.orderNumber} already has item rows in the database; refusing to add duplicates.`);
    if (lock.deletedAt) err('ORDER_DELETED', `Order ${o.orderNumber} was deleted after it was offloaded; restore it from Deleted orders instead.`);
  } else {
    for (const c of look.conflicts) err(c.code, c.message);
  }

  // Products are required (items reference them with a restrictive foreign key). A missing one blocks the whole order:
  // restoring only part of an order would silently change its totals.
  const missingProducts = new Set<string>();
  for (const it of bundle.items) if (!look.products.has(it.productId)) missingProducts.add(String(it.productNameSnapshot ?? it.productId));
  if (missingProducts.size) err('PRODUCT_MISSING', `Product no longer exists: ${[...missingProducts].slice(0, 5).join(', ')}${missingProducts.size > 5 ? ', ...' : ''}. The order was not restored.`);

  for (const it of bundle.items) {
    if (it.productVariationId && !look.variations.has(it.productVariationId)) {
      plan.nullVariationItems.push(it.id);
    }
    if (it.campaignId && !look.campaigns.has(it.campaignId)) {
      plan.nullCampaignItems.push(it.id);
    }
  }
  if (plan.nullVariationItems.length) plan.warnings.push(`${plan.nullVariationItems.length} item(s) were restored without a variation link (the variation no longer exists; its label is kept in the item).`);
  if (plan.nullCampaignItems.length) plan.warnings.push(`${plan.nullCampaignItems.length} item(s) were restored without a campaign link (the campaign no longer exists; its name is kept in the item).`);

  if (plan.mode === 'RECREATE') {
    const nul = (col: string, ok: boolean, label: string) => {
      if (o[col] && !ok) {
        plan.nullOrderRefs.push(col);
        plan.warnings.push(`The ${label} no longer exists; the order was restored without that link.`);
      }
    };
    nul('customerId', look.users.has(o.customerId), 'customer account');
    nul('createdById', look.users.has(o.createdById), 'staff account that created the order');
    nul('storeId', look.stores.has(o.storeId), 'shop');
    nul('couponId', look.coupons.has(o.couponId), 'coupon');
    nul('deliveryZoneId', look.zones.has(o.deliveryZoneId), 'delivery zone');
    if (o.platformId && !look.platforms.has(o.platformId)) {
      if (bundle.platform && bundle.platform.id === o.platformId && !look.platformKeys.has(bundle.platform.key)) {
        plan.recreatePlatform = true;
        plan.warnings.push('The sales platform no longer existed and was re-created from the package.');
      } else {
        err('PLATFORM_MISSING', 'The order\'s sales platform no longer exists and could not be re-created; the platform identity would be lost.');
      }
    }
  }
  plan.adjusted = plan.nullVariationItems.length > 0 || plan.nullCampaignItems.length > 0 || plan.nullOrderRefs.length > 0 || plan.recreatePlatform;
  return plan;
}
