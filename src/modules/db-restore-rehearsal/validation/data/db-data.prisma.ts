/**
 * PHASE 09DBC — Prisma migration history of the restored scratch database, read-only.
 *
 * Reads `_prisma_migrations` (no `logs` text: only whether logs exist) and reports what is there — including pre-existing inconsistencies,
 * which are listed and never normalised. Nothing is repaired, no Prisma command is run, the table is never written.
 * A migration record is NOT proof that its schema change is correct (schema fidelity is 09DBB; application behaviour is 09DBD).
 *
 * Comparison with the migration files of the same source baseline is by name and by SHA-256 of `migration.sql` (Prisma's checksum). A backup
 * made at another point in time legitimately differs from the baseline, so:
 *   - applied in the backup but absent from the source files  -> FAILED (the baseline cannot reproduce this history),
 *   - present in the source files but not in the backup        -> INCONCLUSIVE (the backup may simply predate it),
 *   - checksum differs for the same name                       -> FAILED (a migration file was edited after it was applied),
 *   - source files unreadable / unavailable                    -> INCONCLUSIVE with the reason.
 */
import { DataInspector, InspectionStopped, QueryFailed } from './db-data.inspector';
import { UnsafeIdentifier, isSafeIdent, migrationRowsSql } from './db-data.sql';
import { makeDataCheck, makeDataSection, notAvailableDataSection } from './db-data.types';
import type { DataCheck, DataSection, MigrationSummary, SkippedCheck } from './db-data.types';

export type SourceMigrations = { ok: true; items: Array<{ name: string; sha256: string; sha256Lf: string }> } | { ok: false; code: string };
export interface MigrationRow { id: string | null; checksum: string | null; name: string | null; started: number | null; finished: number | null; rolledBack: number | null; steps: number | null; hasLogs: boolean }
export interface PrismaResult { section: DataSection; summary: MigrationSummary | null; stopped: 'TIMEOUT' | 'ABORTED' | null; skipped: SkippedCheck[]; timedOut: SkippedCheck[] }

const NAME_RE = /^\d{14}_[A-Za-z0-9_]{1,200}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const REQUIRED: Record<string, RegExp> = { id: /^(character varying|text)/, checksum: /^(character varying|text)/, finished_at: /^timestamp/, migration_name: /^(character varying|text)/, logs: /^text/, rolled_back_at: /^timestamp/, started_at: /^timestamp/, applied_steps_count: /^integer/ };
const num = (v: unknown): number | null => { if (v === null || v === undefined) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const sstr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const lst = (l: string[]) => l.slice(0, 20);

export const parseMigrationRows = (rows: Array<Record<string, unknown>>): MigrationRow[] => rows.map((r) => ({ id: sstr(r.id), checksum: sstr(r.checksum), name: sstr(r.name), started: num(r.started), finished: num(r.finished), rolledBack: num(r.rolledBack), steps: num(r.steps), hasLogs: r.hasLogs === true }));
export type MigrationState = 'APPLIED' | 'ROLLED_BACK' | 'UNFINISHED' | 'CONFLICTING';
export const stateOf = (m: MigrationRow): MigrationState => (m.finished !== null && m.rolledBack !== null ? 'CONFLICTING' : m.rolledBack !== null ? 'ROLLED_BACK' : m.finished !== null ? 'APPLIED' : 'UNFINISHED');

/** Pure analysis of already-read rows (also what the tests exercise directly). */
export function analyseMigrations(rows: MigrationRow[], source: SourceMigrations): { checks: DataCheck[]; summary: MigrationSummary } {
  const states = rows.map(stateOf);
  const byName = new Map<string, number[]>(); rows.forEach((r, i) => { const n = r.name ?? '<null>'; (byName.get(n) ?? byName.set(n, []).get(n)!).push(i); });
  const dupNames = [...byName.entries()].filter(([, ix]) => ix.length > 1);
  const dupApplied = dupNames.filter(([, ix]) => ix.filter((i) => states[i] === 'APPLIED').length > 1).map(([n]) => n);
  const dupResolved = dupNames.filter(([n]) => !dupApplied.includes(n)).map(([n]) => n); // an earlier rolled-back / failed record followed by a later attempt
  const ids = new Map<string, number>(); for (const r of rows) if (r.id !== null) ids.set(r.id, (ids.get(r.id) ?? 0) + 1);
  const dupIds = [...ids.entries()].filter(([, c]) => c > 1).map(([i]) => i);
  const applied = rows.filter((_, i) => states[i] === 'APPLIED'); const appliedNames = new Set(applied.map((r) => r.name ?? ''));
  const unfinished = rows.filter((_, i) => states[i] === 'UNFINISHED').map((r) => r.name ?? '<null>');
  const conflicting = rows.filter((_, i) => states[i] === 'CONFLICTING').map((r) => r.name ?? '<null>');
  const rolledBackOnly = [...new Set(rows.filter((_, i) => states[i] === 'ROLLED_BACK').map((r) => r.name ?? '<null>'))].filter((n) => !appliedNames.has(n));
  const malformedNames = rows.filter((r) => r.name === null || !NAME_RE.test(r.name)).map((r) => (r.name === null ? '<null>' : r.name.replace(/[^A-Za-z0-9_]/g, '?').slice(0, 80)));
  const badChecksum = rows.filter((r) => r.checksum === null || !SHA_RE.test(r.checksum)).map((r) => `${(r.name ?? '<null>').replace(/[^A-Za-z0-9_]/g, '?').slice(0, 80)} ${r.checksum === null ? 'NULL' : 'MALFORMED'}`);
  const timeIssues = rows.flatMap((r) => { const n = (r.name ?? '<null>').replace(/[^A-Za-z0-9_]/g, '?').slice(0, 80); const o: string[] = []; if (r.started === null) o.push(`${n} started_at NULL`); if (r.started !== null && r.finished !== null && r.finished < r.started) o.push(`${n} finished before started`); if (r.started !== null && r.rolledBack !== null && r.rolledBack < r.started) o.push(`${n} rolled back before started`); if (stateOf(r) === 'APPLIED' && (r.steps === null || r.steps < 1)) o.push(`${n} applied with no steps`); return o; });
  const sortedApplied = [...applied].filter((r) => r.name && r.started !== null).sort((a, b) => a.started! - b.started! || (a.name! < b.name! ? -1 : 1));
  const outOfOrder: string[] = []; for (let i = 1; i < sortedApplied.length; i++) if (sortedApplied[i].name! < sortedApplied[i - 1].name!) outOfOrder.push(sortedApplied[i].name!.replace(/[^A-Za-z0-9_]/g, '?').slice(0, 80));
  const lastApplied = [...appliedNames].filter((n) => NAME_RE.test(n)).sort().pop() ?? null;
  const summary: MigrationSummary = { total: rows.length, applied: applied.length, rolledBack: states.filter((s) => s === 'ROLLED_BACK').length, unfinished: unfinished.length, conflicting: conflicting.length, distinctNames: byName.size, duplicateNames: dupNames.length, duplicateIds: dupIds.length, lastApplied, sourceMigrations: source.ok ? source.items.length : null };
  const c: DataCheck[] = [];
  c.push(makeDataCheck({ code: 'MIGRATIONS_RECORDS', status: rows.length ? 'PASSED' : 'FAILED', message: rows.length ? 'The migration history table contains records.' : 'The migration history table is empty.', actual: rows.length, details: { applied: summary.applied, rolledBack: summary.rolledBack, unfinished: summary.unfinished, conflicting: summary.conflicting } }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_NAMES', status: malformedNames.length ? 'FAILED' : 'PASSED', message: malformedNames.length ? 'Some migration names do not follow the Prisma naming format.' : 'All migration names follow the Prisma naming format.', mismatched: lst(malformedNames) }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_DUPLICATE_NAMES', status: dupApplied.length ? 'FAILED' : 'PASSED', message: dupApplied.length ? 'A migration is recorded as applied more than once.' : dupResolved.length ? 'No migration is applied twice. Repeated names exist where an earlier attempt was rolled back or unfinished (kept visible, not normalised).' : 'No migration name is recorded twice.', duplicate: lst(dupApplied), unexpected: lst(dupResolved), details: { duplicateNames: dupNames.length, duplicateIds: dupIds.length } }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_DUPLICATE_IDS', status: dupIds.length ? 'FAILED' : 'PASSED', message: dupIds.length ? 'Migration record ids are not unique.' : 'Migration record ids are unique.', duplicate: lst(dupIds.map((i) => i.slice(0, 40))) }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_CHECKSUMS', status: badChecksum.length ? 'FAILED' : 'PASSED', message: badChecksum.length ? 'Some checksums are missing or are not a SHA-256 hex value.' : 'Every checksum is a well-formed SHA-256 value.', mismatched: lst(badChecksum) }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_UNFINISHED', status: unfinished.length ? 'FAILED' : 'PASSED', message: unfinished.length ? 'Unfinished (started, never finished nor rolled back) migrations exist; Prisma would refuse to continue from this history.' : 'No unfinished migration exists.', missing: lst(unfinished) }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_ROLLED_BACK', status: rolledBackOnly.length ? 'INCONCLUSIVE' : 'PASSED', message: rolledBackOnly.length ? 'Migrations are marked rolled back and were not applied afterwards; whether their schema change exists cannot be decided from the history.' : 'No migration is left in a rolled-back state.', missing: lst(rolledBackOnly) }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_STATE_CONSISTENCY', status: conflicting.length || timeIssues.length ? 'FAILED' : 'PASSED', message: conflicting.length || timeIssues.length ? 'Migration records carry conflicting or implausible state / timestamps.' : 'Applied, rolled-back and unfinished state agrees with started_at / finished_at / rolled_back_at.', mismatched: lst([...conflicting.map((n) => `${n} finished and rolled back`), ...timeIssues]) }));
  c.push(makeDataCheck({ code: 'MIGRATIONS_ORDER', status: outOfOrder.length ? 'INCONCLUSIVE' : 'PASSED', message: outOfOrder.length ? 'Some migrations were applied in an order different from their names (history was possibly resolved manually).' : 'Migrations were applied in the order of their names.', mismatched: lst(outOfOrder) }));
  if (!source.ok) c.push(makeDataCheck({ code: 'MIGRATIONS_SOURCE', status: 'INCONCLUSIVE', message: `The migration files of the source baseline could not be read (${source.code}); the history cannot be compared with them.` }));
  else {
    const src = new Map(source.items.map((i) => [i.name, i])); const names = new Set(rows.map((r) => r.name ?? ''));
    const notInSource = [...appliedNames].filter((n) => !src.has(n)).sort();
    const pending = [...src.keys()].filter((n) => !names.has(n)).sort();
    const changed = applied.filter((r) => r.name && src.has(r.name) && r.checksum && SHA_RE.test(r.checksum) && r.checksum !== src.get(r.name)!.sha256 && r.checksum !== src.get(r.name)!.sha256Lf).map((r) => r.name!);
    c.push(makeDataCheck({ code: 'MIGRATIONS_SOURCE_APPLIED_UNKNOWN', status: notInSource.length ? 'FAILED' : 'PASSED', message: notInSource.length ? 'Migrations recorded as applied do not exist in the source baseline.' : 'Every applied migration exists in the source baseline.', unexpected: lst(notInSource), expected: src.size, actual: appliedNames.size }));
    c.push(makeDataCheck({ code: 'MIGRATIONS_SOURCE_CHECKSUMS', status: changed.length ? 'FAILED' : 'PASSED', message: changed.length ? 'The checksum of an applied migration differs from its file in the source baseline.' : 'Checksums of applied migrations equal the source baseline files.', mismatched: lst(changed) }));
    c.push(makeDataCheck({ code: 'MIGRATIONS_SOURCE_PENDING', status: pending.length ? 'INCONCLUSIVE' : 'PASSED', message: pending.length ? 'The source baseline has migrations that this backup does not record; the backup may predate them.' : 'The backup records every migration of the source baseline.', missing: lst(pending) }));
  }
  c.push(makeDataCheck({ code: 'MIGRATIONS_SCHEMA_NOT_PROVEN', status: 'INFO', message: 'A migration record does not prove that its schema change exists or is correct; schema fidelity is the 09DBB result and application behaviour is 09DBD.' }));
  return { checks: c, summary };
}

export async function validateMigrations(ins: DataInspector, source: SourceMigrations, opts: { maxRows?: number } = {}): Promise<PrismaResult> {
  const skipped: SkippedCheck[] = []; const timedOut: SkippedCheck[] = []; const maxRows = opts.maxRows ?? 20000;
  const na = (code: string, msg: string, stopped: 'TIMEOUT' | 'ABORTED' | null = null): PrismaResult => ({ section: notAvailableDataSection(code, msg, 'Migration history could not be validated.'), summary: null, stopped, skipped, timedOut });
  try {
    const tbl = await ins.part('migrationTable'); if (!tbl.ok) return na('MIGRATIONS_TABLE_UNREADABLE', 'The catalog could not be read to locate the migration history table.');
    const found = tbl.rows.filter((r) => typeof r.schema === 'string' && typeof r.kind === 'string');
    if (found.length === 0) { return { section: makeDataSection([makeDataCheck({ code: 'MIGRATIONS_TABLE_MISSING', status: 'FAILED', message: 'The restored database has no _prisma_migrations table.' })], { PASSED: '', FAILED: 'The Prisma migration history table is missing.', INCONCLUSIVE: '', NOT_AVAILABLE: '' }), summary: null, stopped: null, skipped, timedOut }; }
    if (found.length > 1) return { section: makeDataSection([makeDataCheck({ code: 'MIGRATIONS_TABLE_AMBIGUOUS', status: 'INCONCLUSIVE', message: 'More than one _prisma_migrations relation exists in different schemas; the history is ambiguous.' })], { PASSED: '', FAILED: '', INCONCLUSIVE: 'The migration history table is ambiguous.', NOT_AVAILABLE: '' }), summary: null, stopped: null, skipped, timedOut };
    const schema = found[0].schema as string; const kind = found[0].kind as string;
    if (kind !== 'r' && kind !== 'p') return { section: makeDataSection([makeDataCheck({ code: 'MIGRATIONS_TABLE_KIND', status: 'FAILED', message: 'The _prisma_migrations relation is not a table.' })], { PASSED: '', FAILED: 'The migration history relation is not a table.', INCONCLUSIVE: '', NOT_AVAILABLE: '' }), summary: null, stopped: null, skipped, timedOut };
    if (!isSafeIdent(schema)) { skipped.push({ code: 'MIGRATIONS_TABLE', target: null, reason: 'UNSAFE_IDENTIFIER' }); return { section: makeDataSection([makeDataCheck({ code: 'MIGRATIONS_TABLE_SCHEMA_NAME', status: 'INCONCLUSIVE', message: 'The schema name of the migration table is outside the allowed character set; it was not queried.' })], { PASSED: '', FAILED: '', INCONCLUSIVE: 'The migration history was not read.', NOT_AVAILABLE: '' }), summary: null, stopped: null, skipped, timedOut }; }
    const cols = await ins.part('migrationColumns'); if (!cols.ok) return na('MIGRATIONS_COLUMNS_UNREADABLE', 'The columns of the migration history table could not be read.');
    const have = new Map(cols.rows.filter((r) => r.schema === schema && typeof r.name === 'string').map((r) => [r.name as string, String(r.type ?? '')]));
    const missingCols = Object.keys(REQUIRED).filter((k) => !have.has(k)); const wrongType = Object.entries(REQUIRED).filter(([k, re]) => have.has(k) && !re.test(have.get(k)!)).map(([k]) => k);
    const structure = makeDataCheck({ code: 'MIGRATIONS_STRUCTURE', status: missingCols.length || wrongType.length ? 'FAILED' : 'PASSED', message: missingCols.length || wrongType.length ? 'The migration history table does not have the structure Prisma writes.' : 'The migration history table has the Prisma structure.', missing: missingCols, mismatched: wrongType });
    if (structure.status === 'FAILED') return { section: makeDataSection([structure], { PASSED: '', FAILED: 'The migration history table structure is not Prisma\'s; its rows were not interpreted.', INCONCLUSIVE: '', NOT_AVAILABLE: '' }), summary: null, stopped: null, skipped, timedOut };
    const data = await ins.part('migrationRows', migrationRowsSql(schema)); if (!data.ok) return na('MIGRATIONS_ROWS_UNREADABLE', 'The migration history rows could not be read.');
    if (data.rows.length > maxRows) return na('MIGRATIONS_ROWS_TOO_MANY', 'The migration history is unexpectedly large and was not interpreted.');
    const { checks, summary } = analyseMigrations(parseMigrationRows(data.rows), source);
    return { section: makeDataSection([structure, ...checks], { PASSED: 'The Prisma migration history is consistent and matches the source baseline.', FAILED: 'The Prisma migration history has inconsistencies (reported, not repaired).', INCONCLUSIVE: 'No inconsistency was proven, but part of the history could not be compared or needs a human decision.', NOT_AVAILABLE: 'Migration history could not be validated.' }), summary, stopped: null, skipped, timedOut };
  } catch (e) {
    if (e instanceof InspectionStopped) { timedOut.push({ code: 'MIGRATIONS_DEADLINE', target: null, reason: e.code === 'ABORTED' ? 'ABORTED' : 'INSPECTION_DEADLINE' }); return na('MIGRATIONS_STOPPED', 'The inspection stopped before the migration history was read.', e.code); }
    if (e instanceof QueryFailed || e instanceof UnsafeIdentifier) return na('MIGRATIONS_QUERY_FAILED', 'The migration history could not be read.');
    throw e;
  }
}

