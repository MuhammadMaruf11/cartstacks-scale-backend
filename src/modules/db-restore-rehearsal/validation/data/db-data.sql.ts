/**
 * PHASE 09DBC — every SQL statement validation sends to the restored scratch database.
 *
 *   - constants (catalog reads) or statements GENERATED from catalog names. A generated statement only ever contains identifiers that passed
 *     `quoteIdent` (a strict allow-list charset: nothing else is quoted, escaped or guessed) and integers clamped here. A name outside the
 *     charset is NOT queried: the caller reports it as UNSAFE_IDENTIFIER (inconclusive). No value from a request, a backup script or the
 *     environment is ever interpolated, and no row value is ever read: the statements return counts, flags and names only.
 *   - `assertSafeDataSql` refuses anything but ONE bounded SELECT (no second statement, comments, backslash, control characters, DML/DDL/
 *     COPY/SET/…), looking at the statement WITHOUT its quoted literals and quoted identifiers.
 *   - on top of that the server itself is told default_transaction_read_only=on + statement_timeout whenever the environment can (see
 *     InspectionPort.queryReadOnly); the result record says which enforcement applied.
 */
import { FORBIDDEN_SQL_WORDS, ValidationRefused } from '../db-validate.catalog';

export class UnsafeIdentifier extends Error { constructor() { super('unsafe identifier'); this.name = 'UnsafeIdentifier'; } }

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
export const isSafeIdent = (s: unknown): s is string => typeof s === 'string' && IDENT_RE.test(s);
/** "name" — only for names of the allow-listed charset; anything else throws UnsafeIdentifier (never escaped, never guessed). */
export function quoteIdent(s: unknown): string { if (!isSafeIdent(s)) throw new UnsafeIdentifier(); return `"${s}"`; }
export const quoteTable = (schema: unknown, table: unknown): string => `${quoteIdent(schema)}.${quoteIdent(table)}`;

export function assertSafeDataSql(sql: unknown): string {
  if (typeof sql !== 'string' || !sql.startsWith('SELECT ') || sql.length > 1900) throw new ValidationRefused('SQL_REFUSED', 'Only a single bounded SELECT may be sent to the restored database.');
  if (/[\\\u0000-\u001F\u007F;]|--|\/\*/.test(sql)) throw new ValidationRefused('SQL_REFUSED', 'The statement contains a forbidden character.');
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"[^"]*"/g, '""');
  if (FORBIDDEN_SQL_WORDS.test(bare)) throw new ValidationRefused('SQL_REFUSED', 'The statement contains a forbidden keyword.');
  if (/\b(pg_sleep|lo_|pg_read|dblink|nextval|setval|currval|set_config)/i.test(bare)) throw new ValidationRefused('SQL_REFUSED', 'The statement contains a forbidden function.');
  return sql;
}

const SYS = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'";
const EXT = (alias: string) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.deptype = 'e' AND d.classid = 'pg_class'::regclass AND d.objid = ${alias}.oid)`;
const COLS = (conkeyCol: string, rel: string) => `(SELECT jsonb_agg(a.attname ORDER BY u.ord) FROM unnest(${conkeyCol}) WITH ORDINALITY u(num, ord) JOIN pg_attribute a ON a.attrelid = ${rel} AND a.attnum = u.num)`;

export const DATA_CATALOG = {
  relations: `SELECT jsonb_build_object('schema', n.nspname, 'name', c.relname, 'kind', c.relkind, 'isPartition', c.relispartition, 'readable', has_table_privilege(c.oid, 'SELECT'), 'parentSchema', (SELECT pn.nspname FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace WHERE i.inhrelid = c.oid AND c.relispartition LIMIT 1), 'parentName', (SELECT pc.relname FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent WHERE i.inhrelid = c.oid AND c.relispartition LIMIT 1)) AS j FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','v','m','f') AND c.relpersistence <> 't' AND ${SYS} AND ${EXT('c')}`,
  keyConstraints: `SELECT jsonb_build_object('schema', n.nspname, 'table', c.relname, 'tkind', c.relkind, 'name', k.conname, 'type', k.contype, 'validated', k.convalidated, 'match', k.confmatchtype, 'cols', ${COLS('k.conkey', 'k.conrelid')}, 'refSchema', rn.nspname, 'refTable', rc.relname, 'refKind', rc.relkind, 'refCols', ${COLS('k.confkey', 'k.confrelid')}) AS j FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_class rc ON rc.oid = k.confrelid LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace WHERE k.contype IN ('p','u','f') AND c.relkind IN ('r','p') AND ${SYS} AND ${EXT('c')} AND COALESCE(to_jsonb(k) ->> 'conparentid', '0') = '0'`,
  checkConstraints: `SELECT jsonb_build_object('schema', n.nspname, 'table', c.relname, 'tkind', c.relkind, 'name', k.conname, 'validated', k.convalidated, 'def', pg_get_constraintdef(k.oid), 'columns', (SELECT jsonb_agg(a.attname) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)) AS j FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE k.contype = 'c' AND k.conislocal AND c.relkind IN ('r','p') AND ${SYS} AND ${EXT('c')} AND COALESCE(to_jsonb(k) ->> 'conparentid', '0') = '0'`,
  notNullColumns: `SELECT jsonb_build_object('schema', n.nspname, 'table', c.relname, 'column', a.attname) AS j FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND c.relkind IN ('r','p') AND ${SYS} AND ${EXT('c')} AND EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p' AND a.attnum = ANY (k.conkey))`,
  sequences: `SELECT jsonb_build_object('schema', s.schemaname, 'name', s.sequencename, 'last', s.last_value::text, 'increment', s.increment_by::text, 'min', s.min_value::text, 'max', s.max_value::text, 'owner', (SELECT jsonb_build_object('schema', tn.nspname, 'table', tc.relname, 'column', a.attname, 'type', format_type(a.atttypid, NULL)) FROM pg_depend d JOIN pg_class tc ON tc.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = tc.relnamespace JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid WHERE d.objid = (quote_ident(s.schemaname) || '.' || quote_ident(s.sequencename))::regclass AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a','i') AND d.refobjsubid > 0 LIMIT 1)) AS j FROM pg_sequences s WHERE s.schemaname !~ '^pg_' AND s.schemaname <> 'information_schema'`,
  migrationTable: `SELECT jsonb_build_object('schema', n.nspname, 'kind', c.relkind) AS j FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = '_prisma_migrations' AND c.relkind IN ('r','p','v','m','f') AND ${SYS}`,
  migrationColumns: `SELECT jsonb_build_object('schema', n.nspname, 'name', a.attname, 'type', format_type(a.atttypid, NULL), 'notNull', a.attnotnull) AS j FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = '_prisma_migrations' AND c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped AND ${SYS}`,
} as const;
export type DataCatalogName = keyof typeof DATA_CATALOG;

const PAGE = 1000;
export const DATA_PAGE = PAGE;
export const pagedSql = (inner: string, offset: number): string => assertSafeDataSql(`SELECT j::text FROM (${inner}) q ORDER BY j LIMIT ${PAGE} OFFSET ${Math.max(0, Math.min(Math.floor(offset), 10_000_000))}`);

const clampInt = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.floor(Number.isFinite(n) ? n : lo)));

// ------------------------------------------------------------------------------------------------ generated statements (counts only)
/** exact row count of the table's OWN rows (partitions and inheritance children are counted as their own tables) */
export const countSql = (schema: string, table: string): string => assertSafeDataSql(`SELECT count(*)::text FROM ONLY ${quoteTable(schema, table)}`);
export function batchCountSql(tables: Array<{ schema: string; table: string }>): string {
  const parts = tables.map((t, i) => `SELECT jsonb_build_object('i', ${i}, 'n', (SELECT count(*) FROM ONLY ${quoteTable(t.schema, t.table)}))::text`);
  return assertSafeDataSql(parts.join(' UNION ALL '));
}
const from = (schema: string, table: string, partitioned: boolean) => `${partitioned ? '' : 'ONLY '}${quoteTable(schema, table)}`;
export function duplicateKeySql(o: { schema: string; table: string; partitioned: boolean; cols: string[]; skipNulls: boolean; limit: number }): string {
  if (!o.cols.length) throw new UnsafeIdentifier();
  const cols = o.cols.map(quoteIdent); const notNull = o.skipNulls ? ` WHERE ${cols.map((c) => `${c} IS NOT NULL`).join(' AND ')}` : '';
  return assertSafeDataSql(`SELECT count(*)::text FROM (SELECT 1 FROM ${from(o.schema, o.table, o.partitioned)}${notNull} GROUP BY ${cols.join(', ')} HAVING count(*) > 1 LIMIT ${clampInt(o.limit, 1, 100000)}) q`);
}
export function nullKeySql(o: { schema: string; table: string; partitioned: boolean; cols: string[] }): string {
  if (!o.cols.length) throw new UnsafeIdentifier();
  return assertSafeDataSql(`SELECT count(*)::text FROM ${from(o.schema, o.table, o.partitioned)} WHERE ${o.cols.map(quoteIdent).map((c) => `${c} IS NULL`).join(' OR ')}`);
}
export function orphanSql(o: { schema: string; table: string; partitioned: boolean; cols: string[]; refSchema: string; refTable: string; refPartitioned: boolean; refCols: string[]; full: boolean; limit: number }): string {
  if (!o.cols.length || o.cols.length !== o.refCols.length) throw new UnsafeIdentifier();
  const c = o.cols.map((x) => `c.${quoteIdent(x)}`); const p = o.refCols.map((x) => `p.${quoteIdent(x)}`);
  const present = o.full ? `(${c.map((x) => `${x} IS NOT NULL`).join(' OR ')})` : c.map((x) => `${x} IS NOT NULL`).join(' AND ');
  const join = c.map((x, i) => `${p[i]} = ${x}`).join(' AND ');
  return assertSafeDataSql(`SELECT count(*)::text FROM (SELECT 1 FROM ${from(o.schema, o.table, o.partitioned)} c WHERE ${present} AND NOT EXISTS (SELECT 1 FROM ${from(o.refSchema, o.refTable, o.refPartitioned)} p WHERE ${join}) LIMIT ${clampInt(o.limit, 1, 100000)}) q`);
}
export function checkViolationSql(o: { schema: string; table: string; partitioned: boolean; expr: string; limit: number }): string {
  return assertSafeDataSql(`SELECT count(*)::text FROM (SELECT 1 FROM ${from(o.schema, o.table, o.partitioned)} WHERE (${o.expr}) IS FALSE LIMIT ${clampInt(o.limit, 1, 100000)}) q`);
}
export const maxColumnSql = (schema: string, table: string, column: string, partitioned: boolean): string => assertSafeDataSql(`SELECT coalesce(max(${quoteIdent(column)})::text, '') FROM ${from(schema, table, partitioned)}`);
export const migrationRowsSql = (schema: string): string => `SELECT jsonb_build_object('id', id, 'checksum', checksum, 'name', migration_name, 'started', extract(epoch from started_at)::text, 'finished', extract(epoch from finished_at)::text, 'rolledBack', extract(epoch from rolled_back_at)::text, 'steps', applied_steps_count, 'hasLogs', logs IS NOT NULL) AS j FROM ${quoteTable(schema, '_prisma_migrations')}`;

// ------------------------------------------------------------------------------------------------ CHECK expressions
/**
 * A CHECK expression comes from the BACKUP, so it is never executed unless it is made only of: columns of this table, literals, comparison /
 * arithmetic operators, AND/OR/NOT/IS NULL/IN/ANY/ARRAY/BETWEEN/LIKE-like operators, casts to simple type names, and a few pure functions.
 * Anything else (sub-select, other function, keyword, quote or comment) returns null and the check is reported unsupported.
 */
const PURE_FUNCS = new Set(['length', 'char_length', 'lower', 'upper', 'btrim', 'abs', 'coalesce', 'nullif', 'greatest', 'least', 'round', 'trim']);
const WORDS = new Set(['and', 'or', 'not', 'is', 'null', 'true', 'false', 'in', 'any', 'all', 'array', 'between', 'like', 'ilike', 'escape', 'distinct', 'from', 'text', 'varchar', 'character', 'varying', 'integer', 'bigint', 'smallint', 'numeric', 'decimal', 'double', 'precision', 'real', 'boolean', 'date', 'timestamp', 'timestamptz', 'time', 'with', 'without', 'zone', 'bpchar', 'name', 'int4', 'int8', 'int2', 'float8', 'float4']);
export function safeCheckExpression(def: unknown, columns: string[]): string | null {
  if (typeof def !== 'string') return null;
  const m = /^CHECK \((.*)\)(?: NOT VALID)?$/s.exec(def.trim()); if (!m) return null;
  const body = m[1]; if (body.length > 600 || /[\\\u0000-\u001F\u007F;]|--|\/\*/.test(body)) return null;
  const cols = new Set(columns); let out = ''; let i = 0;
  const funcSeen = (name: string) => PURE_FUNCS.has(name);
  while (i < body.length) {
    const ch = body[i];
    if (/\s/.test(ch)) { out += ' '; i++; continue; }
    if (ch === "'") { const mm = /^'(?:[^']|'')*'/.exec(body.slice(i)); if (!mm || mm[0].length > 200) return null; out += mm[0]; i += mm[0].length; continue; }
    if (ch === '"') { const mm = /^"([^"]*)"/.exec(body.slice(i)); if (!mm || !cols.has(mm[1]) || !isSafeIdent(mm[1])) return null; out += `${mm[0]}`; i += mm[0].length; continue; }
    const num = /^[0-9]+(?:\.[0-9]+)?/.exec(body.slice(i)); if (num) { out += num[0]; i += num[0].length; continue; }
    const op = /^(?:::|<>|!=|<=|>=|~~\*|!~~\*|~~|!~~|\|\||[=<>+\-*\/%(),\[\]])/.exec(body.slice(i)); if (op) { out += op[0]; i += op[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(i)); if (!id) return null;
    const w = id[0]; const lw = w.toLowerCase(); const rest = body.slice(i + w.length);
    if (WORDS.has(lw)) { out += w; i += w.length; continue; }
    if (/^\s*\(/.test(rest)) { if (!funcSeen(lw)) return null; out += w; i += w.length; continue; }
    if (cols.has(w) && isSafeIdent(w)) { out += `"${w}"`; i += w.length; continue; } // unquoted identifiers are lower-case column names
    return null;
  }
  return /"[A-Za-z_]/.test(out) ? out : null; // an expression that references no column of this table is not evaluated
}
