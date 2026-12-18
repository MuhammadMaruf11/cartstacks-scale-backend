/**
 * PHASE 09DBC — exact row counts: expected (from the backup's own COPY data) versus actual (SELECT count(*) on the restored scratch DB).
 *
 *   - tables only: regular (r) and partitioned (p). Views / materialized views / foreign tables are excluded and reported as such.
 *   - every leaf table is counted with `FROM ONLY`, partitioned parents are NEVER counted and never added to totals (no double counting);
 *     a parent's row shows the derived sum of its leaves (or, for a via-root dump, is compared with that sum).
 *   - exact counts only (never pg_class.reltuples). A table whose expected size exceeds `largeTableRows`, whose count times out, is not
 *     readable, or has an unsafe name is INCONCLUSIVE with its own code — never PASSED, never silently dropped.
 *   - a table without expected data in the backup has `expected = null` (EXPECTED_UNAVAILABLE): no expected value is invented.
 */
import { DataInspector, InspectionStopped, QueryFailed } from './db-data.inspector';
import { UnsafeIdentifier, batchCountSql, countSql } from './db-data.sql';
import { MAX_TABLE_ROWS, makeDataCheck, makeDataSection, safeName } from './db-data.types';
import type { DataCheck, DataSection, RelationKind, RowCountDetails, SkippedCheck, TableCountRow, TableCountStatus } from './db-data.types';
import type { CopyCounts } from './db-data.stream';

export interface RelationRow { schema: string; name: string; kind: string; isPartition: boolean; readable: boolean; parentSchema: string | null; parentName: string | null }
export const relKey = (schema: string, name: string): string => `${schema}.${name}`;
export const parseRelations = (rows: Array<Record<string, unknown>>): RelationRow[] => rows.flatMap((r) => (typeof r.schema === 'string' && typeof r.name === 'string' && typeof r.kind === 'string')
  ? [{ schema: r.schema, name: r.name, kind: r.kind, isPartition: r.isPartition === true, readable: r.readable !== false, parentSchema: typeof r.parentSchema === 'string' ? r.parentSchema : null, parentName: typeof r.parentName === 'string' ? r.parentName : null }] : []);

export interface Expectation { copy: CopyCounts; tocTables: Array<{ schema: string; name: string; desc: string }> | null }
export interface RowCountOptions { largeTableRows: number; batchTables: number; smallTableRows: number; statementTimeoutMs: number }
export const DEFAULT_ROWCOUNT_OPTIONS: RowCountOptions = { largeTableRows: 20_000_000, batchTables: 8, smallTableRows: 10_000, statementTimeoutMs: 60_000 };

export interface RowCountResult {
  section: DataSection; details: RowCountDetails | null;
  /** exact actual counts of leaf tables that were counted (used to size the integrity checks) */
  actual: Map<string, number>; stopped: 'TIMEOUT' | 'ABORTED' | null; skipped: SkippedCheck[]; timedOut: SkippedCheck[];
}

const CRITICAL: Array<[string, RegExp]> = [['orders', /^orders?$/], ['order_items', /^orderitems?$/], ['payments', /payment/], ['invoices', /^invoices?$/], ['order_events', /orderevent/], ['stock_ledger', /stockledger/], ['invoice_deliveries', /invoicedeliver/], ['print_logs', /printlog/], ['products', /^products?$/], ['customers', /^customers?$/], ['users', /^users?$/]];
const SEVERITY: Record<TableCountStatus, number> = { MISMATCH: 0, MISSING: 1, UNEXPECTED: 2, COUNT_FAILED: 3, COUNT_TIMEOUT: 4, COUNT_INACCESSIBLE: 5, LARGE_TABLE_NOT_COUNTED: 6, UNSAFE_IDENTIFIER: 7, NOT_ATTEMPTED: 8, EXPECTED_UNAVAILABLE: 9, MATCH: 10 };

export async function validateRowCounts(ins: DataInspector, relations: RelationRow[], exp: Expectation, o: RowCountOptions = DEFAULT_ROWCOUNT_OPTIONS): Promise<RowCountResult> {
  const skipped: SkippedCheck[] = []; const timedOut: SkippedCheck[] = [];
  const tables = relations.filter((r) => r.kind === 'r' || r.kind === 'p');
  const byKey = new Map(tables.map((t) => [relKey(t.schema, t.name), t]));
  const excluded = { views: relations.filter((r) => r.kind === 'v').length, materializedViews: relations.filter((r) => r.kind === 'm').length, foreignTables: relations.filter((r) => r.kind === 'f').length };
  const copy = exp.copy;

  // ---- expected table identity
  const tocNames = exp.tocTables ? new Set(exp.tocTables.filter((t) => t.desc === 'TABLE').map((t) => relKey(t.schema, t.name))) : null;
  const expectedSet = new Set<string>([...(tocNames ?? []), ...copy.rows.keys()]);
  const missing = [...expectedSet].filter((k) => !byKey.has(k)).sort();
  const unexpected = tocNames ? [...byKey.keys()].filter((k) => !expectedSet.has(k)).sort() : [];

  // ---- partition tree
  const children = new Map<string, string[]>();
  for (const t of tables) if (t.isPartition && t.parentSchema && t.parentName) { const pk = relKey(t.parentSchema, t.parentName); (children.get(pk) ?? children.set(pk, []).get(pk)!).push(relKey(t.schema, t.name)); }
  const leavesOf = (k: string): string[] => { const t = byKey.get(k); if (!t) return []; if (t.kind !== 'p') return [k]; return (children.get(k) ?? []).flatMap(leavesOf); };
  const viaRoot = new Set([...byKey.values()].filter((t) => t.kind === 'p' && copy.rows.has(relKey(t.schema, t.name))).map((t) => relKey(t.schema, t.name)));
  const coveredByRoot = new Set([...viaRoot].flatMap(leavesOf));

  const rows = new Map<string, TableCountRow>(); const actual = new Map<string, number>();
  const kindOf = (t: RelationRow): RelationKind => (t.kind === 'p' ? 'PARTITIONED_TABLE' : t.isPartition ? 'PARTITION' : 'TABLE');
  const set = (t: RelationRow, expected: number | null, act: number | null, status: TableCountStatus) => rows.set(relKey(t.schema, t.name), { table: safeName(relKey(t.schema, t.name)), kind: kindOf(t), expected, actual: act, difference: expected !== null && act !== null ? act - expected : null, status });
  for (const k of missing) rows.set(k, { table: safeName(k), kind: 'TABLE', expected: copy.rows.get(k)?.rows ?? null, actual: null, difference: null, status: 'MISSING' });
  for (const k of unexpected) { const t = byKey.get(k)!; set(t, null, null, 'UNEXPECTED'); }

  // ---- candidates: leaf tables that exist and are expected
  type Cand = { t: RelationRow; k: string; expected: number | null };
  const queue: Cand[] = []; let stopped: 'TIMEOUT' | 'ABORTED' | null = null;
  for (const t of tables) {
    const k = relKey(t.schema, t.name); if (t.kind !== 'r' || !expectedSet.has(k) || rows.has(k)) continue;
    const e = copy.rows.get(k); const inserted = copy.insertTables.has(k);
    const expected = e && !inserted ? e.rows : null;
    if (coveredByRoot.has(k) && expected === null) { queue.push({ t, k, expected: null }); continue; }
    queue.push({ t, k, expected });
  }
  const finalize = (c: Cand, n: number | null, status: TableCountStatus) => { set(c.t, c.expected, n, status); };
  const ready: Cand[] = [];
  for (const c of queue.sort((a, b) => a.k.localeCompare(b.k))) {
    if (!c.t.readable) { finalize(c, null, 'COUNT_INACCESSIBLE'); skipped.push({ code: 'ROWCOUNT_TABLE_INACCESSIBLE', target: c.k, reason: 'NO_SELECT_PRIVILEGE' }); continue; }
    if (c.expected !== null && c.expected > o.largeTableRows) { finalize(c, null, 'LARGE_TABLE_NOT_COUNTED'); skipped.push({ code: 'ROWCOUNT_LARGE_TABLE', target: c.k, reason: 'EXPECTED_ROWS_ABOVE_LIMIT' }); continue; }
    try { countSql(c.t.schema, c.t.name); } catch (e) { if (e instanceof UnsafeIdentifier) { finalize(c, null, 'UNSAFE_IDENTIFIER'); skipped.push({ code: 'ROWCOUNT_UNSAFE_IDENTIFIER', target: c.k, reason: 'NAME_OUTSIDE_ALLOWED_CHARSET' }); continue; } throw e; }
    ready.push(c);
  }
  const apply = (c: Cand, n: number) => { actual.set(c.k, n); finalize(c, n, c.expected === null ? 'EXPECTED_UNAVAILABLE' : n === c.expected ? 'MATCH' : 'MISMATCH'); };
  const single = async (c: Cand) => {
    try { apply(c, await ins.count(countSql(c.t.schema, c.t.name))); } catch (e) {
      if (!(e instanceof QueryFailed)) throw e;
      if (e.code === 'TIMEOUT') { finalize(c, null, 'COUNT_TIMEOUT'); timedOut.push({ code: 'ROWCOUNT_COUNT_TIMEOUT', target: c.k, reason: 'STATEMENT_TIMEOUT' }); }
      else if (e.code === 'PERMISSION') { finalize(c, null, 'COUNT_INACCESSIBLE'); skipped.push({ code: 'ROWCOUNT_TABLE_INACCESSIBLE', target: c.k, reason: 'PERMISSION_DENIED' }); }
      else { finalize(c, null, 'COUNT_FAILED'); skipped.push({ code: 'ROWCOUNT_COUNT_FAILED', target: c.k, reason: `QUERY_${e.code}` }); }
    }
  };
  // safe batching: only tables whose expected size is small, one statement per batch, falling back to single statements on any failure
  const small = ready.filter((c) => c.expected !== null && c.expected <= o.smallTableRows); const rest = ready.filter((c) => !small.includes(c));
  try {
    for (let i = 0; i < small.length;) {
      const group: Cand[] = [];
      while (i < small.length && group.length < Math.max(1, o.batchTables)) { try { batchCountSql([...group, small[i]].map((x) => ({ schema: x.t.schema, table: x.t.name }))); group.push(small[i++]); } catch { break; } }
      if (!group.length) { await single(small[i++]); continue; }
      if (group.length === 1) { await single(group[0]); continue; }
      try {
        const res = await ins.query(batchCountSql(group.map((x) => ({ schema: x.t.schema, table: x.t.name })))); const seen = new Set<number>();
        for (const r of res) { const v = JSON.parse(r[0] ?? '{}') as { i?: number; n?: number }; if (Number.isInteger(v.i) && Number.isSafeInteger(v.n) && v.i! >= 0 && v.i! < group.length && !seen.has(v.i!)) { seen.add(v.i!); apply(group[v.i!], v.n!); } }
        for (let j = 0; j < group.length; j++) if (!seen.has(j)) await single(group[j]);
      } catch (e) { if (!(e instanceof QueryFailed || e instanceof SyntaxError)) throw e; for (const c of group) if (!rows.has(c.k)) await single(c); }
    }
    for (const c of rest) await single(c);
  } catch (e) {
    if (!(e instanceof InspectionStopped)) throw e;
    stopped = e.code;
  }
  for (const c of ready) if (!rows.has(c.k)) { finalize(c, null, 'NOT_ATTEMPTED'); skipped.push({ code: 'ROWCOUNT_NOT_ATTEMPTED', target: c.k, reason: stopped === 'ABORTED' ? 'ABORTED' : 'DEADLINE' }); }
  if (stopped === 'TIMEOUT') timedOut.push({ code: 'ROWCOUNT_DEADLINE', target: null, reason: 'INSPECTION_DEADLINE' });

  // ---- partitioned parents: derived (not counted, not in totals) — compared only for a via-root dump
  for (const t of tables.filter((x) => x.kind === 'p')) {
    const k = relKey(t.schema, t.name); const leaves = leavesOf(k);
    const acts = leaves.map((l) => actual.get(l)); const allActual = leaves.length > 0 && acts.every((v) => v !== undefined);
    const sumActual = allActual ? acts.reduce((a, b) => a + (b ?? 0), 0) : null;
    if (viaRoot.has(k)) { const e = copy.rows.get(k)!.rows; set(t, e, sumActual, sumActual === null ? 'NOT_ATTEMPTED' : sumActual === e ? 'MATCH' : 'MISMATCH'); continue; }
    const exps = leaves.map((l) => copy.rows.get(l)?.rows); const allExp = leaves.length > 0 && exps.every((v) => v !== undefined);
    const sumExp = allExp ? exps.reduce((a, b) => a + (b ?? 0), 0) : null;
    set(t, sumExp, sumActual, sumExp === null || sumActual === null ? 'EXPECTED_UNAVAILABLE' : sumExp === sumActual ? 'MATCH' : 'MISMATCH');
  }
  // a partition covered by a via-root parent has no expected value of its own: that is not an "unavailable" table
  for (const k of coveredByRoot) { const r = rows.get(k); if (r && r.status === 'EXPECTED_UNAVAILABLE') r.status = 'MATCH'; }

  // ---- tallies (leaf tables and via-root parents only: no double counting)
  const counted = [...rows.entries()].filter(([k, r]) => r.kind !== 'PARTITIONED_TABLE' || viaRoot.has(k)).map(([, r]) => r);
  const by = (s: TableCountStatus) => counted.filter((r) => r.status === s);
  const matched = by('MATCH'); const mism = by('MISMATCH');
  const leafRows = [...rows.entries()].filter(([k, r]) => r.kind !== 'PARTITIONED_TABLE' && !coveredByRoot.has(k)).map(([, r]) => r);
  const bothKnown = leafRows.filter((r) => r.expected !== null && r.actual !== null);
  const totals = { expectedRows: leafRows.length && leafRows.every((r) => r.expected !== null) ? leafRows.reduce((a, r) => a + (r.expected ?? 0), 0) : null, actualRows: leafRows.length && leafRows.every((r) => r.actual !== null) ? leafRows.reduce((a, r) => a + (r.actual ?? 0), 0) : null, comparedTables: bothKnown.length };
  const inconclusiveStatuses: TableCountStatus[] = ['EXPECTED_UNAVAILABLE', 'COUNT_TIMEOUT', 'COUNT_INACCESSIBLE', 'COUNT_FAILED', 'LARGE_TABLE_NOT_COUNTED', 'UNSAFE_IDENTIFIER', 'NOT_ATTEMPTED'];
  const inconclusive = counted.filter((r) => inconclusiveStatuses.includes(r.status));
  const reasonCounts = Object.fromEntries(inconclusiveStatuses.map((s) => [s, inconclusive.filter((r) => r.status === s).length]));
  const lst = (l: string[]) => l.slice(0, 20);

  const checks: DataCheck[] = [];
  const sourceProblems = copy.unrecognizedLines + copy.insertStatements + copy.overlongLines;
  checks.push(makeDataCheck({ code: 'ROWCOUNT_SOURCE', status: sourceProblems === 0 ? 'INFO' : 'INCONCLUSIVE', message: sourceProblems === 0 ? 'Expected row counts were derived from the COPY data inside the backup archive.' : 'The backup data stream contained statements that cannot be turned into exact row counts; the derived expectations may be incomplete.', details: { copyBlocks: copy.copyBlocks, rowsCounted: copy.rowsCounted, tablesWithData: copy.rows.size, unrecognizedLines: copy.unrecognizedLines, insertStatements: copy.insertStatements } }));
  if (!tocNames) checks.push(makeDataCheck({ code: 'ROWCOUNT_TOC_UNAVAILABLE', status: 'INCONCLUSIVE', message: 'The backup table of contents could not be read, so missing and unexpected tables cannot be established.' }));
  checks.push(makeDataCheck({ code: 'ROWCOUNT_TABLES_MISSING', status: missing.length ? 'FAILED' : expectedSet.size ? 'PASSED' : 'INCONCLUSIVE', message: missing.length ? 'Tables present in the backup are missing from the restored database.' : expectedSet.size ? 'Every table of the backup exists in the restored database.' : 'The backup lists no user tables.', expected: expectedSet.size, actual: expectedSet.size - missing.length, missing: lst(missing) }));
  checks.push(makeDataCheck({ code: 'ROWCOUNT_TABLES_UNEXPECTED', status: !tocNames ? 'INCONCLUSIVE' : unexpected.length ? 'FAILED' : 'PASSED', message: !tocNames ? 'Unexpected tables cannot be established without the backup table of contents.' : unexpected.length ? 'The restored database contains tables that are not in the backup.' : 'The restored database contains no table that is not in the backup.', unexpected: lst(unexpected) }));
  checks.push(makeDataCheck({ code: 'ROWCOUNT_MISMATCH', status: mism.length ? 'FAILED' : matched.length ? 'PASSED' : 'INCONCLUSIVE', message: mism.length ? 'Row counts differ between the backup and the restored database.' : matched.length ? 'Every compared table has exactly the row count of the backup.' : 'No table could be compared.', expected: totals.expectedRows ?? undefined, actual: totals.actualRows ?? undefined, mismatched: lst(mism.map((r) => `${r.table} expected ${r.expected} actual ${r.actual}`)), details: { comparedTables: counted.length - inconclusive.length, matchedTables: matched.length, mismatchedTables: mism.length } }));
  checks.push(makeDataCheck({ code: 'ROWCOUNT_INCONCLUSIVE', status: inconclusive.length ? 'INCONCLUSIVE' : 'PASSED', message: inconclusive.length ? 'Some tables could not be compared exactly (see the reason counts and the table list).' : 'Every table was counted exactly and had an expected value.', mismatched: lst(inconclusive.map((r) => `${r.table} ${r.status}`)), details: { tables: inconclusive.length, ...reasonCounts } }));
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cov = CRITICAL.map(([name, re]) => { const m = [...byKey.keys()].filter((k) => re.test(norm(k.split('.').slice(1).join('.')))); return `${name}:${m.length ? m.length : 'absent'}`; });
  checks.push(makeDataCheck({ code: 'ROWCOUNT_CRITICAL_COVERAGE', status: 'INFO', message: 'Tables matching the application entities that matter most for recovery (name-based; "absent" = no such table exists in this backup).', notes: cov }));
  checks.push(makeDataCheck({ code: 'ROWCOUNT_EXCLUDED_RELATIONS', status: 'INFO', message: 'Views, materialized views and foreign tables hold no counted data and are excluded.', details: { views: excluded.views, materializedViews: excluded.materializedViews, foreignTables: excluded.foreignTables, partitionedParents: tables.filter((t) => t.kind === 'p').length } }));

  const all = [...rows.values()].sort((a, b) => SEVERITY[a.status] - SEVERITY[b.status] || a.table.localeCompare(b.table));
  const details: RowCountDetails = { tables: all.slice(0, MAX_TABLE_ROWS), totalTables: all.length, truncated: all.length > MAX_TABLE_ROWS, totals, excluded };
  const section = makeDataSection(checks, { PASSED: 'Every table has exactly the row count of the backup.', FAILED: 'The restored row counts differ from the backup (missing, unexpected or mismatched tables).', INCONCLUSIVE: 'Row counts match where they could be compared, but some tables could not be compared exactly.', NOT_AVAILABLE: 'Row counts could not be validated.' });
  return { section, details, actual, stopped, skipped, timedOut };
}
