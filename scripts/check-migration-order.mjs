#!/usr/bin/env node
// P6.1 — read-only sanity check of prisma/migrations (no database needed).
//   node scripts/check-migration-order.mjs
// Verifies: folder-name format, strict ascending (lexicographic = Prisma apply)
// order, duplicate descriptive names, the newest migration, timestamps that are
// in the future relative to this machine's clock, and flags potentially
// destructive SQL for HUMAN review. It cannot tell which migrations a given
// environment has already applied — compare with `_prisma_migrations`.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const dir = "prisma/migrations";
const names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
let problems = 0;
const warn = (m) => console.log(`WARN  ${m}`);
const fail = (m) => { problems++; console.log(`FAIL  ${m}`); };

const bad = names.filter((n) => !/^\d{14}_[a-z0-9_]+$/.test(n));
bad.forEach((n) => fail(`bad folder name: ${n}`));

const sorted = [...names].sort();
if (JSON.stringify(sorted) !== JSON.stringify(names.sort())) fail("directory order differs from sorted order");
for (let i = 1; i < sorted.length; i++) if (sorted[i].slice(0, 14) === sorted[i - 1].slice(0, 14)) fail(`duplicate timestamp: ${sorted[i]}`);

const byDesc = new Map();
for (const n of sorted) { const d = n.slice(15); byDesc.set(d, [...(byDesc.get(d) ?? []), n]); }
for (const [d, list] of byDesc) if (list.length > 1) warn(`descriptive name "${d}" is used ${list.length}x: ${list.join(", ")} (history is applied by full folder name, so this is cosmetic — do NOT rename applied migrations)`);

if (!existsSync(join(dir, "migration_lock.toml"))) fail("migration_lock.toml missing");

const stamp = (n) => `${n.slice(0, 4)}-${n.slice(4, 6)}-${n.slice(6, 8)}`;
const today = new Date().toISOString().slice(0, 10);
const future = sorted.filter((n) => stamp(n) > today);
console.log(`INFO  ${sorted.length} migrations; first ${sorted[0]}; last ${sorted.at(-1)}; machine date ${today}`);
if (future.length) warn(`${future.length} migration(s) are dated after this machine's clock (${future.slice(0, 3).join(", ")}${future.length > 3 ? ", …" : ""}). Harmless for ordering, but any NEW migration must sort AFTER ${sorted.at(-1)}: create it with a timestamp greater than that, or Prisma will see it as out of order.`);

// Serial 01 closure: touching Prisma's history table is a RELEASE-CHECK FAILURE, with no built-in exception.
// The only way to pass while such a migration is still in the chain is an explicit, hash-bound owner exception
// in prisma/migrations/.history-exception.json:
//   [{ "migration": "<folder>", "sha256": "<sha256 of that migration.sql>", "acceptedBy": "...", "acceptedOn": "YYYY-MM-DD", "reason": "..." }]
// Editing the file invalidates the hash and the exception, so it can never silently cover changed SQL.
// No exception file is shipped. See BIKUBUY_MIGRATION_RECOVERY.md and SERIAL_01_MIGRATION_CLOSURE.md.
let exceptions = [];
const exFile = join(dir, ".history-exception.json");
if (existsSync(exFile)) {
  try { exceptions = JSON.parse(readFileSync(exFile, "utf8")); } catch { fail(".history-exception.json is not valid JSON"); }
  if (!Array.isArray(exceptions)) { fail(".history-exception.json must be an array"); exceptions = []; }
}
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const DANGER = [
  [/\bDROP\s+TABLE\b/i, "DROP TABLE"], [/\bDROP\s+COLUMN\b/i, "DROP COLUMN"], [/\bTRUNCATE\b/i, "TRUNCATE"],
  [/\bDELETE\s+FROM\b(?![^;]*\bWHERE\b)/i, "DELETE without WHERE"], [/\bALTER\s+COLUMN\b[^;]*\bTYPE\b/i, "ALTER COLUMN TYPE"],
  [/\bDROP\s+TYPE\b/i, "DROP TYPE"], [/\bDROP\s+INDEX\b/i, "DROP INDEX"],
];
for (const n of sorted) {
  const f = join(dir, n, "migration.sql");
  if (!existsSync(f)) { fail(`${n}: migration.sql missing`); continue; }
  // Ignore SQL comments (rollback notes are often written as comments).
  const sql = readFileSync(f, "utf8").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  // Strip -- line comments and /* block */ comments, then look for the history table. A mention in a comment is fine.
  const sqlNoBlock = sql.replace(/\/\*[\s\S]*?\*\//g, "");
  if (/_prisma_migrations/i.test(sqlNoBlock)) {
    const ex = exceptions.find((e) => e && e.migration === n);
    const exOk = ex && ex.acceptedBy && ex.acceptedOn && ex.reason && ex.sha256 === sha256(readFileSync(f));
    if (exOk) warn(`${n}: touches "_prisma_migrations" but has an OWNER EXCEPTION (by ${ex.acceptedBy} on ${ex.acceptedOn}: ${ex.reason}). Still unsafe in principle; see SERIAL_01_MIGRATION_CLOSURE.md`);
    else if (ex) fail(`${n}: touches "_prisma_migrations"; an exception exists but is incomplete or its sha256 no longer matches the file`);
    else fail(`${n}: touches "_prisma_migrations". Migrations must never read or write Prisma's history table. Fix per SERIAL_01_MIGRATION_CLOSURE.md (Path R: remove, only if never applied anywhere) or record a hash-bound owner exception (Path K)`);
  }
  const hits = DANGER.filter(([re]) => re.test(sql)).map(([, l]) => l);
  if (hits.length) warn(`${n}: contains ${hits.join(", ")} — review (pre-existing unless it is the P6 migration)`);
}
// ---- Finalization Serial 01: checksum lock ----------------------------------------------------------------------
// prisma/migration-checksums.json pins the SHA-256 of every migration. An already-applied migration must never change
// (Prisma stores that hash). This block cannot be satisfied by editing the lock: only APPEND (--add-new) is supported.
//   node scripts/check-migration-order.mjs            warns about unresolved reconciliations
//   node scripts/check-migration-order.mjs --release  ALSO fails while a known edit is unresolved (use before a production deploy)
const release = process.argv.includes("--release");
const freshDatabaseOnlyApprovals = new Set([
  "20261103095556_sync_database",
  "20261027180000_add_delivery_weight_bands",
]);
const lockPath = "prisma/migration-checksums.json";
if (!existsSync(lockPath)) {
  fail(`${lockPath} is missing: migration checksums are not locked`);
} else {
  let lock = null;
  try { lock = JSON.parse(readFileSync(lockPath, "utf8")); } catch { fail(`${lockPath} is not valid JSON`); }
  if (lock) {
    const files = new Map(names.map((n) => { const f = join(dir, n, "migration.sql"); return [n, existsSync(f) ? readFileSync(f) : null]; }));
    const retired = new Set((lock.retired ?? []).filter((r) => r && r.migration && r.reason && r.retiredBy && r.retiredOn).map((r) => r.migration));
    for (const [n, e] of Object.entries(lock.migrations ?? {})) {
      if (!files.has(n)) { if (!retired.has(n)) fail(`${n}: is locked in ${lockPath} but its folder is missing. Never delete a migration that may be applied somewhere; if the evidence proves it was never applied/failed anywhere, record it in "retired" (migration, reason, retiredBy, retiredOn)`); continue; }
      const buf = files.get(n);
      if (!buf) { fail(`${n}: migration.sql is missing`); continue; }
      const h = sha256(buf);
      if (h !== e.sha256) {
        const k = (lock.knownEdits ?? []).find((x) => x && x.migration === n && x.currentSha256 === h);
        if (k) warn(`${n}: differs from the lock but is covered by a hash-bound knownEdit (${k.status})`);
        else fail(`${n}: file changed since it was locked (locked ${e.sha256.slice(0, 12)}…, file ${h.slice(0, 12)}…). An applied migration must not be edited; restore the locked content or add a hash-bound knownEdit with owner evidence`);
      }
    }
    for (const n of names) if (!lock.migrations?.[n]) { const m = `${n}: not in ${lockPath} yet; after review run: node scripts/migration-checksums.mjs --add-new`; release ? fail(m) : warn(m); }
    for (const k of lock.knownEdits ?? []) {
      if (k.status === "RESOLVED") continue;
      if (k.status === "APPROVED_FRESH_DATABASE_ONLY") {
        const file = files.get(k.migration);
        const currentHash = file ? sha256(file) : null;
        const owner = k.ownerDisposition;
        const approvalValid = freshDatabaseOnlyApprovals.has(k.migration)
          && owner && typeof owner.approvedBy === "string" && owner.approvedBy.trim()
          && /^\d{4}-\d{2}-\d{2}$/.test(owner.approvedOn ?? "")
          && typeof owner.scope === "string" && owner.scope.toLowerCase().includes("empty")
          && typeof owner.ownerStatement === "string" && owner.ownerStatement.toLowerCase().includes("no production database")
          && typeof owner.existingDatabasePolicy === "string" && owner.existingDatabasePolicy.trim()
          && currentHash && k.currentSha256 === currentHash;
        if (approvalValid) {
          console.log(`INFO  ${k.migration}: owner-approved fresh-database-only disposition (${owner.approvedBy}, ${owner.approvedOn}); existing database history still requires diagnostics`);
          continue;
        }
        fail(`${k.migration}: fresh-database disposition is incomplete or not bound to the current migration checksum`);
        continue;
      }
      const m = `${k.migration}: RECONCILIATION PENDING (${k.status}). The file differs from the version reported as shipped; run scripts/sql/migration-history-diagnostic.sql on every deployed database and follow BIKUBUY_MIGRATION_RECOVERY.md`;
      release ? fail(m) : warn(m);
    }
    for (const n of names) {
      const buf = files.get(n);
      if (buf && buf.includes(0x0d)) warn(`${n}: contains CRLF line endings; its checksum depends on line endings (git autocrlf / Windows). Diagnostics accept the LF-normalised hash too, but keep migrations LF`);
    }
  }
}

console.log(problems ? `\n${problems} problem(s).` : "\nNo structural problems found.");
process.exit(problems ? 1 : 0);
