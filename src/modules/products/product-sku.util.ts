import { ConflictException } from '@nestjs/common';

/**
 * PARENT vs VARIATION SKU RULES (Phase 11A) — single source of truth.
 *
 *  1. Product.sku is the PARENT identifier (product identification/grouping and
 *     the same on every platform/shop the product is listed on). ProductVariation.sku
 *     is the identifier for stock and transaction-level accounting. They are two
 *     separate identifier namespaces that must never collide: a SKU string that
 *     identifies a parent product can never also identify a variation (and vice
 *     versa), and no two variations ever share a SKU.
 *  2. The database already guarantees per-table uniqueness (products.sku and
 *     product_variations.sku are each UNIQUE, case-sensitive). What a UNIQUE index
 *     cannot express is the cross-table rule and case-insensitive clashes
 *     ("abc" vs "ABC"), so those are enforced here, in the application, inside the
 *     write transaction, serialised per SKU with a Postgres advisory lock.
 *  3. Only SKUs that are NEW or CHANGED by a request are checked. Legacy rows that
 *     already violate the cross-table rule keep saving unrelated edits; they are
 *     reported by scripts/audit-sku-conflicts.sql for manual clean-up.
 *  4. A variation sent WITHOUT a `sku` key keeps its SKU (never silently cleared
 *     or reassigned). An explicit blank clears it (existing admin-form behavior).
 *  5. Swapping two variations' SKUs inside one request is rejected: the per-table
 *     UNIQUE index would fail on the first write. Save them in two steps.
 */
export const SKU_CONFLICT = 'SKU_CONFLICT';

/** trim; blank/undefined/null -> null. Non-strings are stringified. */
export function normalizeSku(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  return s === '' ? null : s;
}

const key = (s: string) => s.toLowerCase();

export interface VariationSkuInput {
  id?: string | null;
  /** undefined = key absent = keep the current SKU. */
  sku?: unknown;
}

function conflict(message: string, details?: unknown): never {
  throw new ConflictException({ code: SKU_CONFLICT, message, details });
}

/**
 * Pure, request-only validation (no database): duplicates among the submitted
 * variations, and a parent SKU equal to one of the submitted variation SKUs.
 */
export function assertRequestSkusConsistent(
  productSku: unknown,
  variations: VariationSkuInput[],
): void {
  const parent = normalizeSku(productSku);
  const seen = new Map<string, number>();
  variations.forEach((v, i) => {
    const sku = v.sku === undefined ? null : normalizeSku(v.sku);
    if (!sku) return;
    const prev = seen.get(key(sku));
    if (prev !== undefined) {
      conflict(
        `Variation SKU "${sku}" is used by more than one variation (#${prev + 1} and #${i + 1}). Every variation needs its own unique SKU.`,
      );
    }
    seen.set(key(sku), i);
    if (parent && key(parent) === key(sku)) {
      conflict(
        `Variation #${i + 1} uses the same SKU ("${sku}") as the parent product. Parent and variation SKUs must be different identifiers.`,
      );
    }
  });
}

/** Minimal structural client so a PrismaService or a transaction client both fit. */
export interface SkuDb {
  $executeRaw: (...args: any[]) => Promise<unknown>;
  product: {
    findUnique: (args: any) => Promise<any>;
    findMany: (args: any) => Promise<any[]>;
  };
  productVariation: { findMany: (args: any) => Promise<any[]> };
}

export interface SkuCheckInput {
  /** Existing product id on update; omit/null on create. */
  productId?: string | null;
  /** undefined = parent SKU not part of this request (unchanged). */
  productSku?: unknown;
  variations: VariationSkuInput[];
}

/**
 * Database-backed availability check. Call INSIDE the write transaction (pass
 * the transaction client) so the advisory locks are held until commit. For a
 * read-only preview (bulk-upload dry run) pass `{ lock: false }`.
 */
export async function assertSkusAvailable(
  db: SkuDb,
  input: SkuCheckInput,
  opts: { lock?: boolean } = {},
): Promise<void> {
  const { productId } = input;

  const current = productId
    ? await db.product.findUnique({
        where: { id: productId },
        select: { sku: true, variations: { select: { id: true, sku: true } } },
      })
    : null;
  const currentVarSku = new Map<string, string | null>(
    (current?.variations ?? []).map((v: any) => [v.id, v.sku ?? null]),
  );

  // --- which SKUs are new/changed in this request -------------------------
  const parentRequested =
    input.productSku === undefined ? undefined : normalizeSku(input.productSku);
  const parentToCheck =
    parentRequested &&
    !(current?.sku && key(current.sku) === key(parentRequested))
      ? parentRequested
      : null;

  const varsToCheck: { id: string | null; sku: string; index: number }[] = [];
  input.variations.forEach((v, index) => {
    if (v.sku === undefined) return;
    const sku = normalizeSku(v.sku);
    if (!sku) return;
    const id = v.id ?? null;
    if (id) {
      const cur = currentVarSku.get(id);
      if (cur && key(cur) === key(sku)) return; // unchanged
    }
    varsToCheck.push({ id, sku, index });
  });

  const toCheck = [
    ...(parentToCheck ? [parentToCheck] : []),
    ...varsToCheck.map((v) => v.sku),
  ];
  if (toCheck.length === 0) return;

  if (opts.lock !== false) {
    // Serialise concurrent writers of the same SKU (sorted => no deadlocks).
    const lockKeys = Array.from(new Set(toCheck.map(key))).sort();
    for (const k of lockKeys) {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'sku:' + k}))`;
    }
  }

  const insensitive = (skus: string[]) => ({
    OR: skus.map((s) => ({ sku: { equals: s, mode: 'insensitive' as const } })),
  });
  const skus = Array.from(new Set(toCheck));
  const [products, variations] = await Promise.all([
    db.product.findMany({
      where: insensitive(skus),
      select: { id: true, sku: true, name: true },
    }),
    db.productVariation.findMany({
      where: insensitive(skus),
      select: { id: true, sku: true, productId: true },
    }),
  ]);

  // Own variations whose requested SKU differs from the one they hold are
  // moving away from it, so they do not block a parent SKU taking the value.
  const requestedById = new Map<string, string | null>();
  input.variations.forEach((v) => {
    if (v.id && v.sku !== undefined) requestedById.set(v.id, normalizeSku(v.sku));
  });
  const ownParentMovingAway =
    productId !== undefined &&
    productId !== null &&
    parentRequested !== undefined &&
    current?.sku &&
    (!parentRequested || key(parentRequested) !== key(current.sku));

  if (parentToCheck) {
    const p = products.find(
      (r) => r.id !== productId && r.sku && key(r.sku) === key(parentToCheck),
    );
    if (p) {
      conflict(
        `Parent SKU "${parentToCheck}" is already used by product "${p.name}". Each product needs its own unique SKU.`,
      );
    }
    const v = variations.find((r) => {
      if (!r.sku || key(r.sku) !== key(parentToCheck)) return false;
      if (r.productId === productId) {
        const req = requestedById.get(r.id);
        if (req !== undefined && (!req || key(req) !== key(parentToCheck))) return false;
      }
      return true;
    });
    if (v) {
      conflict(
        `"${parentToCheck}" is already used as a variation SKU. Parent and variation SKUs must be different identifiers.`,
      );
    }
  }

  for (const { id, sku, index } of varsToCheck) {
    const holder = variations.find(
      (r) => r.sku && key(r.sku) === key(sku) && r.id !== id,
    );
    if (holder) {
      conflict(
        holder.productId === productId
          ? `Variation #${index + 1}: SKU "${sku}" already belongs to another variation of this product. Every variation needs its own unique SKU (to swap two SKUs, save them in two steps).`
          : `Variation #${index + 1}: SKU "${sku}" is already used by a variation of another product.`,
      );
    }
    const parent = products.find((r) => r.sku && key(r.sku) === key(sku));
    if (parent && !(parent.id === productId && ownParentMovingAway)) {
      conflict(
        `Variation #${index + 1}: SKU "${sku}" is already used as a parent product SKU. Parent and variation SKUs must be different identifiers.`,
      );
    }
  }
}

/** Race fallback: map a raw unique-constraint failure on a SKU column to a clear 409. */
export function mapSkuUniqueViolation(err: unknown): unknown {
  const e = err as { code?: string; meta?: { target?: unknown } };
  if (e?.code === 'P2002') {
    const target = Array.isArray(e.meta?.target)
      ? (e.meta!.target as string[]).join(',')
      : String(e.meta?.target ?? '');
    if (/sku/i.test(target)) {
      return new ConflictException({
        code: SKU_CONFLICT,
        message:
          'That SKU was just taken by another product or variation. Please choose a different SKU.',
      });
    }
  }
  return err;
}
