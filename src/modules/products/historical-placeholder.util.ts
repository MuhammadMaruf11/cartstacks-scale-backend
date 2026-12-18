/**
 * PHASE 08A — the hidden system product that holds historical order items whose product no longer exists.
 *
 * `order_items.product_id` is required, and no soft-delete / snapshot-only product structure exists, so such lines point at
 * ONE system product. It must never behave like a catalogue product: it is inactive and unpublished, has no store, no
 * SKU, no price and no variations, and every listing / search / export / picker / bulk / edit path below excludes or refuses it.
 * Pure: no framework imports (usable from node --test).
 */
export const HISTORICAL_PLACEHOLDER_SLUG = '__legacy-import-unmatched-product__';
export const HISTORICAL_PLACEHOLDER_NAME = '[Legacy import] Unmatched product';

/** Prisma `ProductWhereInput` fragment: `AND` it into any listing / search / picker / export filter. */
export const EXCLUDE_HISTORICAL_PLACEHOLDER = { slug: { not: HISTORICAL_PLACEHOLDER_SLUG } } as const;

export const isHistoricalPlaceholderSlug = (slug: unknown): boolean => slug === HISTORICAL_PLACEHOLDER_SLUG;
