#!/usr/bin/env node
// STATIC replay-order analysis of prisma/migrations (read-only, no database needed).
//   node scripts/migration-replay-hazards.mjs
// Walks the migrations in the order Prisma replays them (folder name order) and tracks which tables, indexes, types,
// constraints and columns exist at each step. It reports every DROP / DROP COLUMN / DROP CONSTRAINT / RENAME whose
// target does NOT exist yet and has no IF EXISTS, i.e. a statement that would fail when the whole history is replayed
// on an EMPTY database (a fresh install, a CI database, or Prisma's shadow database used by `migrate dev`).
// It is a HEURISTIC over generated SQL (regex, not a SQL parser): treat each finding as a lead and confirm with a
// real replay on a disposable database. It never edits anything and never touches a database.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIR = 'prisma/migrations';
const names = readdirSync(DIR).filter((d) => statSync(join(DIR, d)).isDirectory()).sort();
const S = { table: new Set(), index: new Set(), type: new Set(), constraint: new Set(), column: new Set() };
const findings = [];
const strip = (sql) => sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const id = '"([^"]+)"';
const idList = (s) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

for (const m of names) {
  let sql;
  try { sql = strip(readFileSync(join(DIR, m, 'migration.sql'), 'utf8')); } catch { continue; }
  const opaque = /\$\$/.test(sql); // DO $$ ... $$ blocks: statements inside are not analysed
  for (const raw of sql.split(/;\s*(?:\r?\n|$)/)) {
    const st = raw.trim();
    if (!st || st.includes('$$')) continue;
    const bad = (kind, what, why) => findings.push({ migration: m, kind, what, why, stmt: st.replace(/\s+/g, ' ').slice(0, 110) });

    let x;
    if ((x = st.match(new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?${id}\\s*\\(([\\s\\S]*)\\)$`, 'i')))) {
      S.table.add(x[1]);
      for (const line of x[2].split(/,\s*\n/)) {
        const c = line.trim().match(/^"([^"]+)"\s+\S/);
        if (c && !/^CONSTRAINT/i.test(line.trim())) S.column.add(`${x[1]}.${c[1]}`);
        const k = line.match(/CONSTRAINT "([^"]+)"/i);
        if (k) { S.constraint.add(k[1]); if (/PRIMARY KEY|UNIQUE/i.test(line)) S.index.add(k[1]); }
      }
      continue;
    }
    if ((x = st.match(new RegExp(`^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?${id}`, 'i')))) { S.index.add(x[1]); continue; }
    if ((x = st.match(new RegExp(`^CREATE TYPE ${id}`, 'i')))) { S.type.add(x[1]); continue; }
    if ((x = st.match(new RegExp(`^ALTER TABLE (?:ONLY )?${id}([\\s\\S]*)$`, 'i')))) {
      const t = x[1]; const rest = x[2];
      for (const a of rest.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?"([^"]+)"/gi)) S.column.add(`${t}.${a[1]}`);
      for (const a of rest.matchAll(/ADD CONSTRAINT "([^"]+)"([^,]*)/gi)) { S.constraint.add(a[1]); if (/PRIMARY KEY|UNIQUE/i.test(a[2])) S.index.add(a[1]); }
      for (const a of rest.matchAll(/RENAME COLUMN "([^"]+)" TO "([^"]+)"/gi)) { S.column.delete(`${t}.${a[1]}`); S.column.add(`${t}.${a[2]}`); }
      const rt = rest.match(/^\s*RENAME TO "([^"]+)"/i);
      if (rt) { S.table.delete(t); S.table.add(rt[1]); for (const c of [...S.column]) if (c.startsWith(`${t}.`)) { S.column.delete(c); S.column.add(`${rt[1]}.${c.slice(t.length + 1)}`); } continue; }
      for (const a of rest.matchAll(/DROP COLUMN (IF EXISTS )?"([^"]+)"/gi)) {
        if (!a[1] && !S.column.has(`${t}.${a[2]}`)) bad('DROP COLUMN', `${t}.${a[2]}`, 'column does not exist at this point of the replay');
        S.column.delete(`${t}.${a[2]}`);
      }
      for (const a of rest.matchAll(/DROP CONSTRAINT (IF EXISTS )?"([^"]+)"/gi)) {
        if (!a[1] && !S.constraint.has(a[2])) bad('DROP CONSTRAINT', a[2], 'constraint does not exist at this point of the replay');
        S.constraint.delete(a[2]); S.index.delete(a[2]);
      }
      continue;
    }
    if ((x = st.match(/^DROP INDEX (IF EXISTS )?([\s\S]+)$/i))) {
      for (const n of idList(x[2])) { if (!x[1] && !S.index.has(n)) bad('DROP INDEX', n, 'index does not exist at this point of the replay'); S.index.delete(n); }
      continue;
    }
    if ((x = st.match(/^DROP TABLE (IF EXISTS )?([\s\S]+)$/i))) {
      for (const n of idList(x[2])) { if (!x[1] && !S.table.has(n)) bad('DROP TABLE', n, 'table does not exist at this point of the replay'); S.table.delete(n); }
      continue;
    }
    if ((x = st.match(/^DROP TYPE (IF EXISTS )?([\s\S]+)$/i))) {
      for (const n of idList(x[2])) { if (!x[1] && !S.type.has(n)) bad('DROP TYPE', n, 'type does not exist at this point of the replay'); S.type.delete(n); }
      continue;
    }
    if ((x = st.match(new RegExp(`^ALTER INDEX (?:IF EXISTS )?${id} RENAME TO ${id}`, 'i')))) {
      if (!S.index.has(x[1])) bad('RENAME INDEX', x[1], 'index does not exist at this point of the replay');
      S.index.delete(x[1]); S.index.add(x[2]); continue;
    }
    if ((x = st.match(new RegExp(`^ALTER TYPE ${id} RENAME TO ${id}`, 'i')))) { S.type.delete(x[1]); S.type.add(x[2]); continue; }
  }
  void opaque;
}
console.log(`Analysed ${names.length} migrations in replay order.`);
if (!findings.length) console.log('No replay-order hazards found by this heuristic.');
for (const f of findings) console.log(`HAZARD  ${f.migration}\n        ${f.kind} ${f.what}: ${f.why}\n        ${f.stmt}`);
console.log(`\n${findings.length} finding(s). Heuristic only: confirm each with a real replay on a disposable database.`);
process.exit(findings.length ? 1 : 0);
