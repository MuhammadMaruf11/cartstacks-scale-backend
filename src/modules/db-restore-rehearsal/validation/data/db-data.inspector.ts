/**
 * PHASE 09DBC — one guarded, re-proven, read-only statement at a time.
 * Before EVERY statement: stop/deadline check, `assertSafeDataSql`, and the 09DA proof that the target is still the disposable scratch database
 * of this harness instance. A refusal throws `ValidationRefused` and nothing further is sent. Failures of a single statement are classified into
 * fixed codes (never PostgreSQL text) so a section can report a timeout / permission problem without aborting everything.
 */
import { isHarnessDatabaseName } from '../../../../common/restore-env';
import type { RestoreDatabase } from '../../../../common/restore-env';
import type { InspectionPort } from '../../db-restore.environment';
import { CatalogInspector, InspectionStopped, ValidationRefused } from '../db-validate.catalog';
import type { InspectorControl } from '../db-validate.catalog';
import { DATA_CATALOG, DATA_PAGE, assertSafeDataSql, pagedSql } from './db-data.sql';
import type { DataCatalogName } from './db-data.sql';
import type { ReadOnlyEnforcement } from './db-data.types';

export { InspectionStopped, ValidationRefused };
export type QueryFailCode = 'TIMEOUT' | 'PERMISSION' | 'UNREACHABLE' | 'TOOL_UNAVAILABLE' | 'FAILED';
export class QueryFailed extends Error { readonly code: QueryFailCode; constructor(code: QueryFailCode) { super(code); this.code = code; this.name = 'QueryFailed'; } }

export function classifyQueryFailure(e: unknown): QueryFailCode {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : '';
  const msg = String((e as { message?: unknown })?.message ?? '');
  if (/did not finish in time|statement timeout|canceling statement/i.test(msg)) return 'TIMEOUT';
  if (/permission/i.test(msg)) return 'PERMISSION';
  if (code === 'SERVER_UNREACHABLE') return 'UNREACHABLE';
  if (code === 'TOOL_MISSING' || code === 'TOOL_UNUSABLE') return 'TOOL_UNAVAILABLE';
  return 'FAILED';
}

export interface DataInspectorControl extends InspectorControl { statementTimeoutMs: number }
export interface DataPart { ok: boolean; code: string | null; rows: Array<Record<string, unknown>> }
const MAX_PAGES = 200;

export class DataInspector {
  completed = 0;
  readonly enforcement: ReadOnlyEnforcement;
  private readonly proof: CatalogInspector;
  private readonly port: InspectionPort;
  readonly target: RestoreDatabase;
  private readonly ctl: DataInspectorControl;
  constructor(port: InspectionPort, target: RestoreDatabase, ctl: DataInspectorControl) {
    this.port = port; this.target = target; this.ctl = ctl;
    this.proof = new CatalogInspector(port, target, ctl);
    this.enforcement = typeof port.queryReadOnly === 'function' ? 'GUARD_AND_SERVER' : 'GUARD_ONLY';
  }
  get proofs(): number { return this.proof.proofs; }
  /** re-proves the target (no statement is sent). Throws ValidationRefused / InspectionStopped. */
  async prove(): Promise<void> { this.stopCheck(); if (!isHarnessDatabaseName(this.target?.name)) throw new ValidationRefused('TARGET_REFUSED', 'The inspection target is not a scratch database created by the restore harness.'); await this.proof.prove(); }
  private stopCheck(): void {
    if (this.ctl.signal?.aborted) throw new InspectionStopped('ABORTED');
    if ((this.ctl.now ?? Date.now)() > this.ctl.deadlineAt) throw new InspectionStopped('TIMEOUT');
  }
  /** Throws ValidationRefused / InspectionStopped (stop everything) or QueryFailed (this statement only). */
  async query(sql: string, statementTimeoutMs?: number): Promise<string[][]> {
    this.stopCheck();
    assertSafeDataSql(sql);
    if (!isHarnessDatabaseName(this.target?.name)) throw new ValidationRefused('TARGET_REFUSED', 'The inspection target is not a scratch database created by the restore harness.');
    await this.proof.prove();
    this.stopCheck();
    const ms = Math.max(100, Math.min(statementTimeoutMs ?? this.ctl.statementTimeoutMs, this.ctl.statementTimeoutMs));
    try {
      const rows = this.port.queryReadOnly ? await this.port.queryReadOnly(this.target.name, sql, { statementTimeoutMs: ms }) : await this.port.query(this.target.name, sql);
      this.completed++;
      return rows;
    } catch (e) { throw new QueryFailed(classifyQueryFailure(e)); }
  }
  /** a single count statement -> number, or throws QueryFailed */
  async count(sql: string): Promise<number> {
    const rows = await this.query(sql); const n = Number(rows[0]?.[0]);
    if (!Number.isSafeInteger(n) || n < 0) throw new QueryFailed('FAILED');
    return n;
  }
  async part(name: DataCatalogName | string, inner?: string): Promise<DataPart> {
    const sql0 = inner ?? DATA_CATALOG[name as DataCatalogName];
    const rows: Array<Record<string, unknown>> = [];
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await this.query(pagedSql(sql0, page * DATA_PAGE));
        for (const r of res) {
          let v: unknown; try { v = JSON.parse(r[0] ?? ''); } catch { return { ok: false, code: 'CATALOG_ROW_UNREADABLE', rows: [] }; }
          if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, code: 'CATALOG_ROW_UNREADABLE', rows: [] };
          rows.push(v as Record<string, unknown>);
        }
        if (res.length < DATA_PAGE) return { ok: true, code: null, rows };
      }
      return { ok: false, code: 'CATALOG_TOO_LARGE', rows: [] };
    } catch (e) { if (e instanceof QueryFailed) return { ok: false, code: `QUERY_${e.code}`, rows: [] }; throw e; }
  }
}
