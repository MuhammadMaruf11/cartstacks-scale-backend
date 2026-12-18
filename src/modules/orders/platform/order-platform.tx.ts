import { cleanPlatformName, normalizePlatformKey } from './order-platform.util';

// PHASE 11EE — database helpers shared by EVERY third-party order creator (manual / API create, bulk create and the CSV
// importer), so all of them resolve a platform and detect duplicates the same way. They take a transaction client.

export interface PlatformRow {
  id: string;
  key: string;
  name: string;
  type?: string;
}

/**
 * Finds or creates the platform row for a name. A single atomic upsert: two concurrent requests for a new platform both
 * succeed and get the same row (a create + catch would poison a PostgreSQL transaction). Returns null for an unusable
 * name, and for a structural client that has no orderPlatform model (older test doubles) - callers then simply keep the
 * legacy (importSource, externalOrderId) behaviour.
 */
export async function ensureOrderPlatform(tx: any, rawName: unknown, type = 'MARKETPLACE'): Promise<PlatformRow | null> {
  const model = tx?.orderPlatform;
  if (!model) return null;
  const key = normalizePlatformKey(rawName);
  const name = cleanPlatformName(rawName);
  if (!key || !name) return null;
  return model.upsert({ where: { key }, update: {}, create: { key, name, type } });
}

/**
 * An existing order for the same platform + platform order id. Matches the stored identity AND legacy rows (written
 * before 11EE, platformId NULL) whose importSource differs only in letter case.
 */
export function findPlatformDuplicate(tx: any, platform: PlatformRow, platformOrderId: string) {
  return tx.order.findFirst({
    where: {
      OR: [
        { platformId: platform.id, platformOrderId },
        { importSource: { equals: platform.name, mode: 'insensitive' }, externalOrderId: platformOrderId },
      ],
    },
    select: { orderNumber: true },
  });
}

/** True when a Prisma P2002 meta says a platform/external-order-id unique index was hit (vs. the order number). */
export function isPlatformIdentityConflict(err: any): boolean {
  const t = JSON.stringify(err?.meta ?? {});
  return t.includes('externalOrderId') || t.includes('platformOrderId');
}
