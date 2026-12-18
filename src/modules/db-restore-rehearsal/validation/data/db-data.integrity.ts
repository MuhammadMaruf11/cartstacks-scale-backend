/**
 * PHASE 09DBC — read-only data-integrity checks, generated from the restored database's own catalog metadata.
 *
 * Families (each one check with its own status): primary-key nullability, primary-key uniqueness, unique constraints, foreign-key orphans,
 * CHECK constraints, sequence state. Every statement returns a COUNT (never a row value) and is bounded: LIMIT on the violating groups, a
 * statement timeout, a global statement budget, and a table-size guard taken from the EXACT counts of the row-count stage (an unknown size is
 * simply run under the timeout). Anything skipped / timed out / unsupported is listed and keeps the family INCONCLUSIVE.
 *
 * What these checks are NOT: proof of application-level business rules. No reliable machine-readable source of such rules exists in the
 * backup, so none is invented (`INTEGRITY_APP_RULES`, INFO). A constraint's presence is never counted as proof — its data is checked.
 */
import { DataInspector, InspectionStopped, QueryFailed } from './db-data.inspector';
import { UnsafeIdentifier, checkViolationSql, duplicateKeySql, isSafeIdent, maxColumnSql, nullKeySql, orphanSql, safeCheckExpression } from './db-data.sql';
import { makeDataCheck, makeDataSection } from './db-data.types';
import type { DataCheck, DataSection, SkippedCheck } from './db-data.types';
import { relKey } from './db-data.rowcounts';
import type { SequenceValue } from './db-data.stream';

export interface IntegrityOptions { statementTimeoutMs: number; maxStatements: number; maxRowsPerCheck: number; violationLimit: number }
export const DEFAULT_INTEGRITY_OPTIONS: IntegrityOptions = { statementTimeoutMs: 60_000, maxStatements: 2000, maxRowsPerCheck: 50_000_000, violationLimit: 1000 };

export interface IntegrityResult { section: DataSection; stopped: 'TIMEOUT' | 'ABORTED' | null; skipped: SkippedCheck[]; timedOut: SkippedCheck[]; statements: number }

const strArr = (v: unknown): string[] | null => (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') ? (v as string[]) : null);
interface KeyCon { schema: string; table: string; tkind: string; name: string; type: string; validated: boolean; match: string; cols: string[] | null; refSchema: string | null; refTable: string | null; refKind: string | null; refCols: string[] | null }
interface CheckCon { schema: string; table: string; tkind: string; name: string; validated: boolean; def: string | null; columns: string[] }
interface SeqRow { schema: string; name: string; last: string | null; increment: string | null; ownerSchema: string | null; ownerTable: string | null; ownerColumn: string | null; ownerType: string | null }
const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export const parseKeyConstraints = (rows: Array<Record<string, unknown>>): KeyCon[] => rows.flatMap((r) => (s(r.schema) && s(r.table) && s(r.name) && s(r.type)) ? [{ schema: s(r.schema)!, table: s(r.table)!, tkind: s(r.tkind) ?? 'r', name: s(r.name)!, type: s(r.type)!, validated: r.validated !== false, match: s(r.match) ?? 's', cols: strArr(r.cols), refSchema: s(r.refSchema), refTable: s(r.refTable), refKind: s(r.refKind), refCols: strArr(r.refCols) }] : []);
export const parseCheckConstraints = (rows: Array<Record<string, unknown>>): CheckCon[] => rows.flatMap((r) => (s(r.schema) && s(r.table) && s(r.name)) ? [{ schema: s(r.schema)!, table: s(r.table)!, tkind: s(r.tkind) ?? 'r', name: s(r.name)!, validated: r.validated !== false, def: s(r.def), columns: strArr(r.columns) ?? [] }] : []);
export const parseSequences = (rows: Array<Record<string, unknown>>): SeqRow[] => rows.flatMap((r) => { const o = (r.owner && typeof r.owner === 'object' ? r.owner : {}) as Record<string, unknown>; return (s(r.schema) && s(r.name)) ? [{ schema: s(r.schema)!, name: s(r.name)!, last: s(r.last), increment: s(r.increment), ownerSchema: s(o.schema), ownerTable: s(o.table), ownerColumn: s(o.column), ownerType: s(o.type) }] : []; });

class Family {
  checked = 0; violating: string[] = []; skippedN = 0; unsupported = 0; violations = 0; notValidated = 0;
}

export async function validateIntegrity(ins: DataInspector, ctx: {
  keys: KeyCon[]; checks: CheckCon[]; sequences: SeqRow[]; expectedSequences: SequenceValue[] | null; actualCounts: Map<string, number>; knownTables: Set<string>; partitioned: Set<string>;
}, o: IntegrityOptions = DEFAULT_INTEGRITY_OPTIONS): Promise<IntegrityResult> {
  const skipped: SkippedCheck[] = []; const timedOut: SkippedCheck[] = []; let statements = 0; let stopped: 'TIMEOUT' | 'ABORTED' | null = null;
  const fam = { pkNull: new Family(), pkUnique: new Family(), unique: new Family(), fk: new Family(), check: new Family(), seq: new Family() };
  type F = keyof typeof fam;
  const skip = (f: F, code: string, target: string, reason: string) => { fam[f].skippedN++; skipped.push({ code, target, reason }); };
  const tooBig = (schema: string, table: string) => { const n = ctx.actualCounts.get(relKey(schema, table)); return n !== undefined && n > o.maxRowsPerCheck; };
  const exec = async (f: F, code: string, target: string, sql: () => string): Promise<number | null> => {
    if (statements >= o.maxStatements) { skip(f, code, target, 'STATEMENT_BUDGET_EXHAUSTED'); return null; }
    let text: string; try { text = sql(); } catch (e) { if (e instanceof UnsafeIdentifier) { skip(f, code, target, 'UNSAFE_IDENTIFIER'); return null; } throw e; }
    statements++;
    try { return await ins.count(text); } catch (e) {
      if (!(e instanceof QueryFailed)) throw e;
      if (e.code === 'TIMEOUT') { fam[f].skippedN++; timedOut.push({ code, target, reason: 'STATEMENT_TIMEOUT' }); } else skip(f, code, target, e.code === 'PERMISSION' ? 'PERMISSION_DENIED' : `QUERY_${e.code}`);
      return null;
    }
  };
  const label = (k: { schema: string; table: string; name: string }) => `${k.schema}.${k.table}.${k.name}`;
  try {
    // ---- primary keys / unique constraints
    for (const k of ctx.keys.filter((x) => x.type === 'p' || x.type === 'u')) {
      const part = ctx.partitioned.has(relKey(k.schema, k.table)); const f: F = k.type === 'p' ? 'pkUnique' : 'unique'; const target = label(k);
      if (!k.cols || !k.cols.every(isSafeIdent) || !isSafeIdent(k.schema) || !isSafeIdent(k.table)) { fam[f].unsupported++; skip(f, 'INTEGRITY_KEY', target, 'UNSAFE_OR_UNKNOWN_COLUMNS'); if (k.type === 'p') fam.pkNull.skippedN++; continue; }
      if (tooBig(k.schema, k.table)) { skip(f, 'INTEGRITY_KEY', target, 'TABLE_TOO_LARGE'); if (k.type === 'p') { fam.pkNull.skippedN++; } continue; }
      if (k.type === 'p') {
        const nulls = await exec('pkNull', 'INTEGRITY_PK_NULL', target, () => nullKeySql({ schema: k.schema, table: k.table, partitioned: part, cols: k.cols! }));
        if (nulls !== null) { fam.pkNull.checked++; if (nulls > 0) { fam.pkNull.violating.push(`${target} rows ${nulls}`); fam.pkNull.violations += nulls; } }
      }
      const dups = await exec(f, 'INTEGRITY_KEY', target, () => duplicateKeySql({ schema: k.schema, table: k.table, partitioned: part, cols: k.cols!, skipNulls: k.type === 'u', limit: o.violationLimit }));
      if (dups !== null) { fam[f].checked++; if (dups > 0) { fam[f].violating.push(`${target} duplicateGroups ${dups}${dups >= o.violationLimit ? '+' : ''}`); fam[f].violations += dups; } }
      if (!k.validated) fam[f].notValidated++;
    }
    // ---- foreign keys
    for (const k of ctx.keys.filter((x) => x.type === 'f')) {
      const target = label(k);
      if (!k.cols || !k.refCols || !k.refSchema || !k.refTable || !k.cols.every(isSafeIdent) || !k.refCols.every(isSafeIdent) || !isSafeIdent(k.schema) || !isSafeIdent(k.table) || !isSafeIdent(k.refSchema) || !isSafeIdent(k.refTable)) { fam.fk.unsupported++; skip('fk', 'INTEGRITY_FK', target, 'UNSAFE_OR_UNKNOWN_COLUMNS'); continue; }
      if (!ctx.knownTables.has(relKey(k.refSchema, k.refTable))) { skip('fk', 'INTEGRITY_FK', target, 'REFERENCED_TABLE_NOT_FOUND'); continue; }
      if (tooBig(k.schema, k.table) || tooBig(k.refSchema, k.refTable)) { skip('fk', 'INTEGRITY_FK', target, 'TABLE_TOO_LARGE'); continue; }
      const orphans = await exec('fk', 'INTEGRITY_FK', target, () => orphanSql({ schema: k.schema, table: k.table, partitioned: ctx.partitioned.has(relKey(k.schema, k.table)), cols: k.cols!, refSchema: k.refSchema!, refTable: k.refTable!, refPartitioned: ctx.partitioned.has(relKey(k.refSchema!, k.refTable!)), refCols: k.refCols!, full: k.match === 'f', limit: o.violationLimit }));
      if (orphans !== null) { fam.fk.checked++; if (orphans > 0) { fam.fk.violating.push(`${target} orphans ${orphans}${orphans >= o.violationLimit ? '+' : ''}`); fam.fk.violations += orphans; } }
      if (!k.validated) fam.fk.notValidated++;
    }
    // ---- CHECK constraints (expression executed only when it is made of allow-listed tokens)
    for (const k of ctx.checks) {
      const target = label(k);
      if (!isSafeIdent(k.schema) || !isSafeIdent(k.table)) { fam.check.unsupported++; skip('check', 'INTEGRITY_CHECK', target, 'UNSAFE_IDENTIFIER'); continue; }
      if (k.validated) { fam.check.checked++; continue; } // PostgreSQL validated every existing row when the constraint was (re)created during the restore
      const expr = safeCheckExpression(k.def, k.columns);
      if (!expr) { fam.check.unsupported++; skip('check', 'INTEGRITY_CHECK', target, 'NOT_VALID_EXPRESSION_UNSUPPORTED'); continue; }
      if (tooBig(k.schema, k.table)) { skip('check', 'INTEGRITY_CHECK', target, 'TABLE_TOO_LARGE'); continue; }
      const bad = await exec('check', 'INTEGRITY_CHECK', target, () => checkViolationSql({ schema: k.schema, table: k.table, partitioned: ctx.partitioned.has(relKey(k.schema, k.table)), expr, limit: o.violationLimit }));
      fam.check.notValidated++;
      if (bad !== null) { fam.check.checked++; if (bad > 0) { fam.check.violating.push(`${target} violations ${bad}${bad >= o.violationLimit ? '+' : ''}`); fam.check.violations += bad; } }
    }
    // ---- sequences: against the backup's own setval AND against the owning column's maximum
    const expSeq = new Map((ctx.expectedSequences ?? []).map((v) => [relKey(v.schema, v.name), v]));
    for (const q of ctx.sequences) {
      const target = relKey(q.schema, q.name); const e = expSeq.get(target); const inc = q.increment === null ? NaN : Number(q.increment);
      let judged = false;
      if (ctx.expectedSequences) {
        if (!e) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'NO_EXPECTED_VALUE_IN_BACKUP'); }
        else if (q.last === null && e.isCalled) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'LAST_VALUE_NOT_READABLE'); }
        else { judged = true; const okVal = e.isCalled ? q.last === e.value : q.last === null; fam.seq.checked++; if (!okVal) { fam.seq.violating.push(`${target} state differs from the backup`); fam.seq.violations++; } }
      }
      if (q.ownerSchema && q.ownerTable && q.ownerColumn && /^(integer|bigint|smallint)$/.test(q.ownerType ?? '') && Number.isFinite(inc) && inc > 0) {
        const ot = relKey(q.ownerSchema, q.ownerTable);
        if (!ctx.knownTables.has(ot)) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'OWNER_TABLE_NOT_FOUND'); continue; }
        if (tooBig(q.ownerSchema, q.ownerTable)) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'TABLE_TOO_LARGE'); continue; }
        if (statements >= o.maxStatements) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'STATEMENT_BUDGET_EXHAUSTED'); continue; }
        let sql: string; try { sql = maxColumnSql(q.ownerSchema, q.ownerTable, q.ownerColumn, ctx.partitioned.has(ot)); } catch (er) { if (er instanceof UnsafeIdentifier) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'UNSAFE_IDENTIFIER'); continue; } throw er; }
        statements++;
        try {
          const rows = await ins.query(sql); const mx = rows[0]?.[0] ?? '';
          if (mx === '') { if (!judged) { fam.seq.checked++; } continue; } // empty table: nothing the sequence could collide with
          if (!/^-?\d{1,19}$/.test(mx)) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'MAX_NOT_READABLE'); continue; }
          if (q.last === null) { skip('seq', 'INTEGRITY_SEQUENCE', target, 'LAST_VALUE_NOT_READABLE'); continue; }
          const behind = BigInt(mx) > BigInt(q.last);
          if (!judged) fam.seq.checked++;
          if (behind) { fam.seq.violating.push(`${target} behind ${q.ownerTable}.${q.ownerColumn}`); fam.seq.violations++; }
        } catch (er) { if (!(er instanceof QueryFailed)) throw er; if (er.code === 'TIMEOUT') { fam.seq.skippedN++; timedOut.push({ code: 'INTEGRITY_SEQUENCE', target, reason: 'STATEMENT_TIMEOUT' }); } else skip('seq', 'INTEGRITY_SEQUENCE', target, `QUERY_${er.code}`); }
      } else if (!judged && !(ctx.expectedSequences && !e)) skip('seq', 'INTEGRITY_SEQUENCE', target, 'NOT_COMPARABLE_NO_OWNER_OR_NON_INTEGER');
    }
  } catch (e) { if (!(e instanceof InspectionStopped)) throw e; stopped = e.code; timedOut.push({ code: 'INTEGRITY_DEADLINE', target: null, reason: stopped === 'ABORTED' ? 'ABORTED' : 'INSPECTION_DEADLINE' }); }

  const mk = (f: F, code: string, none: string, ok: string, bad: string): DataCheck => {
    const x = fam[f]; const incomplete = x.skippedN > 0 || x.unsupported > 0 || stopped !== null;
    const status = x.violations > 0 ? 'FAILED' : incomplete ? 'INCONCLUSIVE' : x.checked > 0 ? 'PASSED' : 'INFO';
    return makeDataCheck({ code, status, message: x.violations > 0 ? bad : incomplete ? `${ok.split(';')[0]}: some checks were skipped, timed out or unsupported, so this family is inconclusive.` : x.checked > 0 ? ok : none, actual: x.violations, mismatched: x.violating.slice(0, 20), details: { checked: x.checked, violating: x.violating.length, skipped: x.skippedN, unsupported: x.unsupported, notValidatedConstraints: x.notValidated } });
  };
  const checks: DataCheck[] = [
    mk('pkNull', 'INTEGRITY_PK_NULL', 'No primary key exists to check.', 'No primary-key column contains NULL; checked by reading the data.', 'Primary-key columns contain NULL.'),
    mk('pkUnique', 'INTEGRITY_PK_UNIQUE', 'No primary key exists to check.', 'No duplicate primary-key values; checked by reading the data.', 'Duplicate primary-key values exist.'),
    mk('unique', 'INTEGRITY_UNIQUE', 'No unique constraint exists to check.', 'No duplicate values under any unique constraint; checked by reading the data.', 'Duplicate values exist under a unique constraint.'),
    mk('fk', 'INTEGRITY_FK_ORPHANS', 'No foreign key exists to check.', 'No orphaned foreign-key references; checked by reading the data.', 'Orphaned foreign-key references exist.'),
    mk('check', 'INTEGRITY_CHECK_CONSTRAINTS', 'No CHECK constraint exists to check.', 'CHECK constraints hold: validated constraints were verified by PostgreSQL during the restore, NOT VALID ones were evaluated.', 'Rows violate a CHECK constraint.'),
    mk('seq', 'INTEGRITY_SEQUENCES', 'No sequence exists to check.', 'Sequences match the backup and are not behind their column maximum.', 'A sequence differs from the backup or is behind the data it feeds.'),
    makeDataCheck({ code: 'INTEGRITY_APP_RULES', status: 'INFO', message: 'No reliable machine-readable source of application-level business rules exists in the backup, so none were checked. Constraints were checked against the data; their presence is not treated as proof of business correctness.' }),
  ];
  const section = makeDataSection(checks, { PASSED: 'All executed read-only integrity checks passed.', FAILED: 'Read-only integrity checks found violations.', INCONCLUSIVE: 'No violation was found, but some checks were skipped, timed out or unsupported.', NOT_AVAILABLE: 'Data integrity could not be validated.' });
  return { section, stopped, skipped, timedOut, statements };
}
