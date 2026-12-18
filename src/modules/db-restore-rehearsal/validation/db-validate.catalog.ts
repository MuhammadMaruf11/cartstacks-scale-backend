/**
 * PHASE 09DBB — read-only inspection of the restored scratch database through PostgreSQL system catalogs.
 *
 *   - every statement is a constant of THIS file (nothing from a request, a backup, an object name or the environment is ever interpolated;
 *     the only variable parts are two integers for paging). Each statement is a single SELECT: `assertSafeCatalogSql` refuses anything else
 *     (second statement, DML/DDL/COPY/SET/…, comments, backslashes, control characters) BEFORE a process is started.
 *   - the statements run only through the 09DA `SqlRunner` of the proven environment (psql, shell:false, scrubbed env, harness-issued
 *     libpq variables), against the scratch database of THIS run. DATABASE_URL is never read.
 *   - BEFORE EVERY statement the target is re-proven (`CatalogInspector.query`): the 09DA configuration is still safe, the name is a harness
 *     name, the handle was issued by this harness instance, and the server-side ownership comment still matches. If any of that fails the
 *     inspection stops at once (`ValidationRefused`): no further statement is sent.
 *   - rows come back as one jsonb text per row (no tab/newline can appear in a value), in pages, with a stable order.
 *   - a catalog part that cannot be read is reported as such (`ok:false` + a fixed code). It is never an empty result.
 */
import { isHarnessDatabaseName } from '../../../common/restore-env';
import type { RestoreDatabase } from '../../../common/restore-env';
import type { InspectionPort } from '../db-restore.environment';

export class ValidationRefused extends Error { readonly code: string; constructor(code: string, message: string) { super(message); this.code = code; this.name = 'ValidationRefused'; } }
export class InspectionStopped extends Error { readonly code: 'TIMEOUT' | 'ABORTED'; constructor(code: 'TIMEOUT' | 'ABORTED') { super(code); this.code = code; this.name = 'InspectionStopped'; } }

// ------------------------------------------------------------------------------------------------ the statements
const SYS = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'";
const EXT = (cls: string, alias: string, col = 'oid') => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.deptype = 'e' AND d.classid = '${cls}'::regclass AND d.objid = ${alias}.${col})`;
const ACL_ROW = (a = 'a') => `'grantor', pg_get_userbyid(${a}.grantor), 'grantee', CASE WHEN ${a}.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(${a}.grantee) END, 'privilege', ${a}.privilege_type, 'grantable', ${a}.is_grantable`;

export const CATALOG_QUERIES = {
  meta: "SELECT jsonb_build_object('serverVersionNum', current_setting('server_version_num'), 'currentUser', current_user, 'database', current_database(), 'currentUserIsSuper', (SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user)) AS j",
  schemas: `SELECT jsonb_build_object('name', n.nspname, 'owner', pg_get_userbyid(n.nspowner)) AS j FROM pg_namespace n WHERE ${SYS}`,
  relations: `SELECT jsonb_build_object('schema', n.nspname, 'name', c.relname, 'kind', c.relkind, 'owner', pg_get_userbyid(c.relowner)) AS j FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','v','m','S','f') AND ${SYS} AND ${EXT('pg_class', 'c')}`,
  indexes: `SELECT jsonb_build_object('schema', n.nspname, 'name', ic.relname, 'table', tc.relname, 'def', pg_get_indexdef(i.indexrelid), 'constraintBacked', EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p','u','x'))) AS j FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class tc ON tc.oid = i.indrelid JOIN pg_namespace n ON n.oid = ic.relnamespace WHERE ${SYS} AND ${EXT('pg_class', 'tc')}`,
  constraints: `SELECT jsonb_build_object('schema', n.nspname, 'table', COALESCE(c.relname, t.typname), 'name', k.conname, 'type', k.contype, 'def', pg_get_constraintdef(k.oid), 'domain', k.contypid <> 0) AS j FROM pg_constraint k LEFT JOIN pg_class c ON c.oid = k.conrelid LEFT JOIN pg_type t ON t.oid = k.contypid JOIN pg_namespace n ON n.oid = COALESCE(c.relnamespace, t.typnamespace) WHERE k.contype IN ('p','u','f','c','x') AND ${SYS} AND COALESCE(to_jsonb(k) ->> 'conparentid', '0') = '0' AND (k.contype <> 'c' OR k.conislocal) AND ${EXT('pg_class', 'c')}`,
  extensions: "SELECT jsonb_build_object('name', e.extname, 'version', e.extversion, 'schema', n.nspname, 'defaultVersion', (SELECT a.default_version FROM pg_available_extensions a WHERE a.name = e.extname)) AS j FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace",
  types: `SELECT jsonb_build_object('schema', n.nspname, 'name', t.typname, 'kind', t.typtype, 'owner', pg_get_userbyid(t.typowner)) AS j FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE ${SYS} AND (t.typcategory <> 'A' OR t.typtype = 'd') AND (t.typtype IN ('e','r','d','b') OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))) AND ${EXT('pg_type', 't')}`,
  functions: `SELECT jsonb_build_object('schema', n.nspname, 'name', p.proname, 'args', oidvectortypes(p.proargtypes), 'owner', pg_get_userbyid(p.proowner)) AS j FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${SYS} AND ${EXT('pg_proc', 'p')}`,
  triggers: `SELECT jsonb_build_object('schema', n.nspname, 'table', c.relname, 'name', t.tgname) AS j FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND COALESCE(to_jsonb(t) ->> 'tgparentid', '0') = '0' AND ${SYS}`,
  roles: "SELECT jsonb_build_object('name', r.rolname, 'superuser', r.rolsuper, 'inherit', r.rolinherit, 'createRole', r.rolcreaterole, 'createDb', r.rolcreatedb, 'login', r.rolcanlogin, 'replication', r.rolreplication, 'bypassRls', r.rolbypassrls, 'connectionLimit', r.rolconnlimit, 'validUntil', CASE WHEN r.rolvaliduntil IS NULL THEN NULL WHEN r.rolvaliduntil = 'infinity'::timestamptz THEN 'infinity' ELSE to_char(r.rolvaliduntil AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') END) AS j FROM pg_roles r",
  memberships: "SELECT jsonb_build_object('role', g.rolname, 'member', mbr.rolname, 'grantor', gr.rolname, 'admin', m.admin_option, 'inherit', COALESCE((to_jsonb(m)->>'inherit_option')::boolean,true), 'set', COALESCE((to_jsonb(m)->>'set_option')::boolean,true)) AS j FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid JOIN pg_roles mbr ON mbr.oid=m.member JOIN pg_roles gr ON gr.oid=m.grantor",
  aclRel: `SELECT jsonb_build_object('kind', 'REL', 'schema', n.nspname, 'name', c.relname, 'owner', pg_get_userbyid(c.relowner), ${ACL_ROW()}) AS j FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN LATERAL aclexplode(c.relacl) a ON true WHERE c.relacl IS NOT NULL AND c.relkind IN ('r','p','v','m','S','f') AND ${SYS} AND c.relacl IS DISTINCT FROM acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner)`,
  aclSchema: `SELECT jsonb_build_object('kind', 'SCHEMA', 'schema', NULL, 'name', n.nspname, 'owner', pg_get_userbyid(n.nspowner), ${ACL_ROW()}) AS j FROM pg_namespace n LEFT JOIN LATERAL aclexplode(n.nspacl) a ON true WHERE n.nspacl IS NOT NULL AND ${SYS} AND n.nspacl IS DISTINCT FROM acldefault('n'::"char", n.nspowner)`,
  aclFunction: `SELECT jsonb_build_object('kind', 'FUNCTION', 'schema', n.nspname, 'name', p.proname, 'args', oidvectortypes(p.proargtypes), 'owner', pg_get_userbyid(p.proowner), ${ACL_ROW()}) AS j FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace LEFT JOIN LATERAL aclexplode(p.proacl) a ON true WHERE p.proacl IS NOT NULL AND ${SYS} AND ${EXT('pg_proc', 'p')} AND p.proacl IS DISTINCT FROM acldefault('f'::"char", p.proowner)`,
  aclDatabase: `SELECT jsonb_build_object('kind', 'DATABASE', 'schema', NULL, 'name', d.datname, 'owner', pg_get_userbyid(d.datdba), ${ACL_ROW()}) AS j FROM pg_database d LEFT JOIN LATERAL aclexplode(d.datacl) a ON true WHERE d.datname = current_database() AND d.datacl IS NOT NULL AND d.datacl IS DISTINCT FROM acldefault('d'::"char", d.datdba)`,
  aclDefault: `SELECT jsonb_build_object('role', pg_get_userbyid(d.defaclrole), 'schema', (SELECT s.nspname FROM pg_namespace s WHERE s.oid = d.defaclnamespace), 'objtype', d.defaclobjtype, ${ACL_ROW()}) AS j FROM pg_default_acl d LEFT JOIN LATERAL aclexplode(d.defaclacl) a ON true`,
} as const;
export type CatalogPartName = Exclude<keyof typeof CATALOG_QUERIES, 'meta'>;
export const CATALOG_PART_NAMES = (Object.keys(CATALOG_QUERIES) as Array<keyof typeof CATALOG_QUERIES>).filter((k) => k !== 'meta') as CatalogPartName[];

const PAGE = 1000;
const MAX_PAGES = 500;
export const FORBIDDEN_SQL_WORDS = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|GRANT|REVOKE|COPY|CALL|EXECUTE|SET|RESET|COMMENT|LOCK|VACUUM|ANALYZE|REINDEX|CLUSTER|REFRESH|LISTEN|NOTIFY|PREPARE|DECLARE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|DO|INTO|LO_IMPORT|LO_EXPORT|PG_READ_FILE|PG_READ_BINARY_FILE|PG_LS_DIR|PG_SLEEP|DBLINK|PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|SET_CONFIG)\b/i;

/** Refuses anything but ONE read-only SELECT. Called for every statement before a process exists. */
export function assertSafeCatalogSql(sql: unknown): string {
  if (typeof sql !== 'string' || !sql.startsWith('SELECT ') || sql.length > 1990) throw new ValidationRefused('SQL_REFUSED', 'Only a single bounded SELECT may be sent to the restored database.');
  if (/[\\\u0000-\u001F\u007F;]|--|\/\*/.test(sql)) throw new ValidationRefused('SQL_REFUSED', 'The statement contains a forbidden character.');
  const noLiterals = sql.replace(/'[^']*'/g, "''");
  if (FORBIDDEN_SQL_WORDS.test(noLiterals)) throw new ValidationRefused('SQL_REFUSED', 'The statement contains a forbidden keyword.');
  return sql;
}
export const pageSql = (inner: string, offset: number): string => assertSafeCatalogSql(`SELECT j::text FROM (${inner}) q ORDER BY j LIMIT ${PAGE} OFFSET ${Math.max(0, Math.floor(offset))}`);

// ------------------------------------------------------------------------------------------------ the guarded inspector
export interface InspectorControl { signal?: AbortSignal; deadlineAt: number; now?: () => number }

export class CatalogInspector {
  /** statements that ran to completion against the scratch database */
  completed = 0;
  /** target proofs performed (one per statement) */
  proofs = 0;
  private readonly port: InspectionPort;
  readonly target: RestoreDatabase;
  private readonly ctl: InspectorControl;
  constructor(port: InspectionPort, target: RestoreDatabase, ctl: InspectorControl) { this.port = port; this.target = target; this.ctl = ctl; }

  private stopCheck(): void {
    if (this.ctl.signal?.aborted) throw new InspectionStopped('ABORTED');
    if ((this.ctl.now ?? Date.now)() > this.ctl.deadlineAt) throw new InspectionStopped('TIMEOUT');
  }

  /** Re-proves that the target is still a disposable scratch database owned by this harness instance. Throws ValidationRefused. */
  async prove(): Promise<void> {
    this.stopCheck();
    const name = this.target?.name;
    if (!isHarnessDatabaseName(name)) throw new ValidationRefused('TARGET_REFUSED', 'The inspection target is not a scratch database created by the restore harness.');
    try { this.port.assertConfigSafe(); await this.port.assertOwned(this.target); this.proofs++; } catch (e) {
      const code = typeof (e as { code?: unknown })?.code === 'string' ? String((e as { code: string }).code) : 'TARGET_REFUSED';
      throw new ValidationRefused(/^[A-Z_]{3,40}$/.test(code) ? code : 'TARGET_REFUSED', 'The scratch database could not be proven to be a disposable database created by this restore environment. Nothing was inspected.');
    }
  }

  /** Revalidates the disposable target, then runs ONE read-only statement against it. */
  async query(sql: string): Promise<string[][]> {
    this.stopCheck();
    assertSafeCatalogSql(sql);
    await this.prove();
    this.stopCheck();
    const rows = await this.port.query(this.target.name, sql);
    this.completed++;
    return rows;
  }
}

// ------------------------------------------------------------------------------------------------ rows
export interface CatalogPart { ok: boolean; code: string | null; rows: Array<Record<string, unknown>> }
export interface CatalogMeta { serverVersionNum: number; currentUser: string; database: string; currentUserIsSuper: boolean }
export interface ActualCatalog { meta: CatalogMeta | null; metaCode: string | null; parts: Record<CatalogPartName, CatalogPart>; statements: number; stopCode: 'TIMEOUT' | 'ABORTED' | null }

const failCode = (e: unknown): string => {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : '';
  const msg = String((e as { message?: unknown })?.message ?? '');
  if (/did not finish in time/i.test(msg)) return 'QUERY_TIMEOUT';
  if (code === 'SERVER_UNREACHABLE') return 'SERVER_UNREACHABLE';
  if (code === 'TOOL_MISSING' || code === 'TOOL_UNUSABLE') return 'TOOL_UNAVAILABLE';
  return 'QUERY_FAILED';
};

async function fetchPart(ins: CatalogInspector, inner: string): Promise<CatalogPart> {
  const rows: Array<Record<string, unknown>> = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await ins.query(pageSql(inner, page * PAGE));
    for (const r of res) {
      let v: unknown;
      try { v = JSON.parse(r[0] ?? ''); } catch { return { ok: false, code: 'CATALOG_ROW_UNREADABLE', rows: [] }; }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, code: 'CATALOG_ROW_UNREADABLE', rows: [] };
      rows.push(v as Record<string, unknown>);
    }
    if (res.length < PAGE) return { ok: true, code: null, rows };
  }
  return { ok: false, code: 'CATALOG_TOO_LARGE', rows: [] };
}

/**
 * Reads every catalog part. A refusal or a stop (timeout/abort) propagates (ValidationRefused / InspectionStopped) and ends the inspection;
 * a failed statement only marks ITS part unavailable. An unreachable server ends the loop (the remaining parts are marked unavailable).
 */
export async function loadActualCatalog(ins: CatalogInspector): Promise<ActualCatalog> {
  const parts = Object.fromEntries(CATALOG_PART_NAMES.map((n) => [n, { ok: false, code: 'NOT_ATTEMPTED', rows: [] } as CatalogPart])) as Record<CatalogPartName, CatalogPart>;
  let meta: CatalogMeta | null = null; let metaCode: string | null = 'NOT_ATTEMPTED'; let stopCode: 'TIMEOUT' | 'ABORTED' | null = null;
  const guard = async <T>(fn: () => Promise<T>): Promise<{ v: T } | { code: string }> => {
    try { return { v: await fn() }; } catch (e) {
      if (e instanceof ValidationRefused) throw e; // the target is no longer provably disposable: everything read so far is discarded by the caller
      if (e instanceof InspectionStopped) { stopCode = e.code; return { code: e.code === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED' }; }
      return { code: failCode(e) };
    }
  };
  const m = await guard(async () => (await fetchPart(ins, CATALOG_QUERIES.meta)));
  if ('v' in m && m.v.ok && m.v.rows[0]) {
    const r = m.v.rows[0];
    const num = Number(r.serverVersionNum);
    if (Number.isInteger(num) && typeof r.currentUser === 'string' && typeof r.database === 'string') { meta = { serverVersionNum: num, currentUser: r.currentUser, database: r.database, currentUserIsSuper: r.currentUserIsSuper === true }; metaCode = null; } else metaCode = 'CATALOG_ROW_UNREADABLE';
  } else metaCode = 'v' in m ? (m.v.code ?? 'QUERY_FAILED') : m.code;
  if (meta && meta.database !== ins.target.name) { meta = null; metaCode = 'DATABASE_MISMATCH'; throw new ValidationRefused('TARGET_REFUSED', 'The inspected database is not the scratch database of this run. Nothing was inspected.'); }
  let unreachable = metaCode === 'SERVER_UNREACHABLE';
  for (const name of CATALOG_PART_NAMES) {
    if (stopCode) { parts[name] = { ok: false, code: stopCode === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED', rows: [] }; continue; }
    if (unreachable || !meta) { parts[name] = { ok: false, code: unreachable ? 'SERVER_UNREACHABLE' : 'META_UNAVAILABLE', rows: [] }; continue; }
    const r = await guard(() => fetchPart(ins, CATALOG_QUERIES[name]));
    if ('v' in r) parts[name] = r.v; else { parts[name] = { ok: false, code: r.code, rows: [] }; if (r.code === 'SERVER_UNREACHABLE') unreachable = true; }
  }
  return { meta, metaCode, parts, statements: ins.completed, stopCode };
}
