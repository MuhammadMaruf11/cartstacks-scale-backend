// Shared, read-only helpers for the migration tooling (checker, checksum manifest, diagnostics generator).
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * Prisma stores the SHA-256 of migration.sql in _prisma_migrations.checksum. If a file travels through Windows /
 * git autocrlf its line endings (and therefore its hash) can change, so we compute BOTH the raw hash and the hash of the
 * LF-normalised text; a database row matching either is considered a match by the diagnostics.
 */
export function listMigrations(dir = "prisma/migrations") {
  const names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  return names.map((name) => {
    const file = join(dir, name, "migration.sql");
    if (!existsSync(file)) return { name, file, missing: true };
    const raw = readFileSync(file);
    const text = raw.toString("utf8");
    return { name, file, raw, sha256: sha256(raw), sha256Lf: sha256(Buffer.from(text.replace(/\r\n/g, "\n"))), hasCRLF: text.includes("\r") , bytes: raw.length };
  });
}
