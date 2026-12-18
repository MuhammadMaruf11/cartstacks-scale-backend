// P6 (production readiness): many list endpoints (several of them public:
// categories, brands, stores, reviews, banners, campaigns, flash sales …)
// accept a caller-supplied `limit` and pass it straight to Prisma `take`. A
// request like `GET /v1/categories?limit=100000000` therefore returned the
// whole table (unbounded payload / memory / DB time), and a negative value
// surfaced as a 500 from Prisma.
//
// Rather than editing ~25 services, this bounds the query string once, before
// routing. The ceiling is deliberately generous (1000): the admin UI
// legitimately asks for up to 1000 rows in a few "load everything for a
// dropdown" screens (e.g. inventory picker), so nothing that works today is
// narrowed, while an unbounded read is no longer possible. Endpoints with a
// stricter own clamp (orders: 100) keep it — this only ever lowers a value.
export const MAX_QUERY_LIMIT = 1000;

const INTEGER = /^-?\d+$/;

/**
 * Returns the url with `limit` / `page` normalised, or the SAME string when
 * nothing needed changing (so the common case allocates nothing).
 *  - limit: integer > MAX_QUERY_LIMIT  -> MAX_QUERY_LIMIT
 *           integer < 1                -> 1
 *  - page : integer < 1                -> 1
 * Non-integer values are left alone so the existing ParseIntPipe still
 * produces its normal 400 for them.
 */
export function clampPaginationInUrl(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return url;

  const path = url.slice(0, q);
  const hashIdx = url.indexOf('#', q);
  const queryEnd = hashIdx === -1 ? url.length : hashIdx;
  const params = new URLSearchParams(url.slice(q + 1, queryEnd));
  let changed = false;

  const limit = params.get('limit');
  if (limit !== null && INTEGER.test(limit)) {
    const n = Number(limit);
    const clamped = Math.min(MAX_QUERY_LIMIT, Math.max(1, n));
    if (clamped !== n) {
      params.set('limit', String(clamped));
      changed = true;
    }
  }

  const page = params.get('page');
  if (page !== null && INTEGER.test(page)) {
    const n = Number(page);
    if (n < 1) {
      params.set('page', '1');
      changed = true;
    }
  }

  if (!changed) return url;
  return `${path}?${params.toString()}${hashIdx === -1 ? '' : url.slice(hashIdx)}`;
}
