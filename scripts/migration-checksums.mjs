#!/usr/bin/env node
// Checksum LOCK for prisma/migrations (read-only except --add-new, and --add-new can only APPEND).
//   node scripts/migration-checksums.mjs            verify every migration against prisma/migration-checksums.json
//   node scripts/migration-checksums.mjs --add-new  append entries for migrations that are not in the lock yet
// Existing entries are NEVER rewritten: a migration that was edited after it was locked is reported, not "fixed".
// (An already-applied migration must not change; Prisma stores its SHA-256 in _prisma_migrations.)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { listMigrations } from "./lib/migration-files.mjs";

export const LOCK_FILE = "prisma/migration-checksums.json";

export function loadLock(path = LOCK_FILE) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

export function runChecksumCli(args = process.argv.slice(2)) {
  if (args.includes("--help") || args.includes("-h")) {
    if (args.some((arg) => arg !== "--help" && arg !== "-h")) {
      console.error("Usage: node scripts/migration-checksums.mjs [--add-new]");
      return 2;
    }
    console.log("Usage: node scripts/migration-checksums.mjs [--add-new]");
    return 0;
  }
  const unknown = args.filter((arg) => arg !== "--add-new");
  if (unknown.length || args.filter((arg) => arg === "--add-new").length > 1) {
    console.error(`Unknown or repeated argument${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ") || "--add-new"}`);
    console.error("Usage: node scripts/migration-checksums.mjs [--add-new]");
    return 2;
  }
  const lock = loadLock();
  if (!lock) { console.error(`${LOCK_FILE} not found`); return 2; }
  if (!lock.migrations || typeof lock.migrations !== "object" || Array.isArray(lock.migrations)) {
    console.error(`${LOCK_FILE} must contain a migrations object`);
    return 2;
  }
  const migs = listMigrations();
  if (args.includes("--add-new")) {
    let added = 0;
    for (const m of migs) {
      if (m.missing || lock.migrations[m.name]) continue;
      lock.migrations[m.name] = { sha256: m.sha256, sha256Lf: m.sha256Lf };
      added++;
      console.log(`ADDED ${m.name} ${m.sha256}`);
    }
    if (added) writeFileSync(LOCK_FILE, JSON.stringify(lock, null, 2) + "\n");
    console.log(added ? `${added} entr${added === 1 ? "y" : "ies"} appended; existing entries untouched.` : "Nothing to add.");
    const edited = migs.filter((m) => !m.missing && lock.migrations[m.name] && m.sha256 !== lock.migrations[m.name].sha256);
    for (const m of edited) console.error(`EDITED ${m.name}\n         locked ${lock.migrations[m.name].sha256}\n         file   ${m.sha256}`);
    return edited.length ? 1 : 0;
  }
  let bad = 0;
  for (const m of migs) {
    const e = lock.migrations[m.name];
    if (!e) { console.log(`NEW    ${m.name} (not locked yet; review, then run with --add-new)`); continue; }
    if (m.sha256 !== e.sha256) { bad++; console.log(`EDITED ${m.name}\n         locked ${e.sha256}\n         file   ${m.sha256}`); }
  }
  console.log(bad ? `${bad} locked migration(s) changed.` : "All locked migrations match.");
  return bad ? 1 : 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  try { process.exitCode = runChecksumCli(); }
  catch (error) {
    console.error(`Migration checksum check failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 2;
  }
}
