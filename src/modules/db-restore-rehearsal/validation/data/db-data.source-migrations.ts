/**
 * PHASE 09DBC — the migration files of the SAME source baseline (prisma/migrations next to the running application), read-only.
 * Names and SHA-256 of `migration.sql` only (Prisma's checksum is the SHA-256 of the file; a CRLF checkout is also compared LF-normalised).
 * Nothing is executed, written or repaired. A missing / unreadable folder is reported as a fixed code, never as an empty baseline.
 */
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { SourceMigrations } from './db-data.prisma';

const NAME_RE = /^\d{14}_[A-Za-z0-9_]{1,200}$/;
const MAX_MIGRATIONS = 5000; const MAX_FILE = 8 * 1024 * 1024;
export const defaultMigrationsDir = (): string => join(process.cwd(), 'prisma', 'migrations');

export async function readSourceMigrations(dir: string = defaultMigrationsDir()): Promise<SourceMigrations> {
  let names: string[];
  try { names = await fs.readdir(dir); } catch { return { ok: false, code: 'SOURCE_MIGRATIONS_DIR_UNAVAILABLE' }; }
  const dirs = names.filter((n) => NAME_RE.test(n)).sort();
  if (dirs.length === 0) return { ok: false, code: 'SOURCE_MIGRATIONS_NONE_FOUND' };
  if (dirs.length > MAX_MIGRATIONS) return { ok: false, code: 'SOURCE_MIGRATIONS_TOO_MANY' };
  const items: Array<{ name: string; sha256: string; sha256Lf: string }> = [];
  for (const name of dirs) {
    try {
      const p = join(dir, name, 'migration.sql'); const st = await fs.lstat(p);
      if (!st.isFile() || st.size > MAX_FILE) return { ok: false, code: 'SOURCE_MIGRATION_FILE_UNREADABLE' };
      const buf = await fs.readFile(p);
      items.push({ name, sha256: createHash('sha256').update(buf).digest('hex'), sha256Lf: createHash('sha256').update(Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')).digest('hex') });
    } catch { return { ok: false, code: 'SOURCE_MIGRATION_FILE_UNREADABLE' }; }
  }
  return { ok: true, items };
}
