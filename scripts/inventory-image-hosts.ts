/**
 * P6.1 — READ-ONLY inventory of the hostnames of every image/media URL stored
 * in the database, so IMAGE_REMOTE_HOSTS (frontend) can be built from facts.
 *
 *   npx ts-node scripts/inventory-image-hosts.ts
 *
 * - Uses DATABASE_URL from the environment. Run it against a replica/backup or
 *   production with a read-only role; it issues SELECT statements only.
 * - Scans every text/varchar/json(b) column whose NAME suggests a URL
 *   (image, img, url, thumbnail, logo, avatar, banner, icon, photo, poster,
 *   video, media, cover, link, src) and extracts the host of each http(s) URL.
 * - Prints hostnames and counts only — never full URLs, row ids or content.
 * - Identifiers come from information_schema and are validated against a strict
 *   pattern before being quoted; values never reach the SQL text.
 * NOT executed in the P6.1 sandbox (no database available).
 */
import { PrismaClient } from '@prisma/client';

const NAME_HINT = /(image|img|url|thumbnail|logo|avatar|banner|icon|photo|poster|video|media|cover|link|src)/i;
const IDENT = /^[A-Za-z0-9_]+$/;
const HOST_RE = /https?:\/\/([A-Za-z0-9.-]+)/g;

async function main() {
  const prisma = new PrismaClient();
  try {
    const cols = await prisma.$queryRaw<
      { table_name: string; column_name: string; data_type: string }[]
    >`SELECT table_name, column_name, data_type
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')
         AND table_name NOT LIKE '\\_prisma%'`;

    const counts = new Map<string, number>();
    for (const c of cols) {
      if (!NAME_HINT.test(c.column_name)) continue;
      if (!IDENT.test(c.table_name) || !IDENT.test(c.column_name)) continue;

      // Cast to text so one code path handles text/json/jsonb/arrays. Only the
      // column is selected (no ids); DISTINCT keeps the transfer small.
      const rows = await prisma.$queryRawUnsafe<{ v: string | null }[]>(
        `SELECT DISTINCT "${c.column_name}"::text AS v FROM "${c.table_name}" WHERE "${c.column_name}"::text ~* 'https?://'`,
      );
      for (const r of rows) {
        for (const m of (r.v ?? '').matchAll(HOST_RE)) {
          const key = `${m[1].toLowerCase()}\t${c.table_name}.${c.column_name}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }

    if (!counts.size) {
      console.log('No http(s) URLs found in URL-like columns.');
      return;
    }
    console.log('host\tcolumn\tdistinct values');
    [...counts.entries()].sort().forEach(([k, n]) => console.log(`${k}\t${n}`));

    const hosts = [...new Set([...counts.keys()].map((k) => k.split('\t')[0]))].sort();
    console.log('\nCandidate IMAGE_REMOTE_HOSTS (review: remove non-image hosts such as wa.me, youtube.com page links):');
    console.log(hosts.join(','));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('Inventory failed:', e instanceof Error ? e.message : e);
  process.exit(1);
});
