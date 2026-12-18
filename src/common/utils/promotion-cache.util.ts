import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

// Targeted invalidation after a Campaign / Flash Sale change: only the cached detail
// payloads (`product:<id|slug>` and `product:public:<id|slug>`, the only product
// responses cached in Redis) of the products whose price can have changed are dropped,
// instead of flushing every `product:*` key. One query resolves the slugs. Very large
// selections fall back to the broad flush, which is cheaper than thousands of keys.
const TARGETED_LIMIT = 500;

export async function invalidateProductDetailCache(
  prisma: PrismaService,
  redis: RedisService,
  productIds: Iterable<string>,
): Promise<void> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return;
  if (ids.length > TARGETED_LIMIT) {
    await redis.delByPattern('product:*');
    return;
  }
  const rows = await prisma.product.findMany({
    where: { id: { in: ids } },
    select: { id: true, slug: true },
  });
  const keys = rows.flatMap((p) => [
    `product:${p.id}`,
    `product:${p.slug}`,
    `product:public:${p.id}`,
    `product:public:${p.slug}`,
  ]);
  await redis.delMany(keys);
}
