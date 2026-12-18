/**
 * PHASE 09DBB — what the BACKUP says the database should contain. Pure parsers: no I/O, no SQL, no Nest.
 *
 * Two read-only views of the archive, both produced by `pg_restore` WITHOUT a database connection (see db-validate.source-exec.ts):
 *   1. `pg_restore --list`            the table of contents: every object with its schema, name and OWNER (the 09B archive keeps ownership).
 *   2. `pg_restore --schema-only -f -` the SQL script of the schema (no data): index / constraint definitions, inline CHECK constraints,
 *                                     extension schemas, GRANT / REVOKE / ALTER DEFAULT PRIVILEGES. The script is parsed in memory and
 *                                     discarded; it is never stored, logged or returned.
 *
 * Nothing here is hard-coded to the Bikubuy schema. A line or statement that cannot be understood is COUNTED (`unparsed`) so the caller can
 * refuse to call the comparison complete — it is never guessed.
 */

// ------------------------------------------------------------------------------------------------ identifiers
/** Reads `a`, `"A b"`, `a.b`, `"a"."b"` from s at pos. Returns the parts and the index after the path. */
export function readIdentPath(s: string, pos = 0): { parts: string[]; end: number } | null {
  const parts: string[] = []; let i = pos;
  for (;;) {
    while (s[i] === ' ') i++;
    let part = '';
    if (s[i] === '"') {
      i++;
      for (;;) {
        if (i >= s.length) return null;
        if (s[i] === '"') { if (s[i + 1] === '"') { part += '"'; i += 2; continue; } i++; break; }
        part += s[i++];
      }
    } else {
      const m = /^[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*/.exec(s.slice(i));
      if (!m) return null;
      part = m[0].toLowerCase(); i += m[0].length;
    }
    parts.push(part);
    if (s[i] === '.') { i++; continue; }
    return { parts, end: i };
  }
}

// ------------------------------------------------------------------------------------------------ the table of contents
export interface TocEntry { dumpId: number; desc: string; schema: string | null; tag: string; owner: string | null }
export interface ParsedToc {
  entries: TocEntry[];
  declaredEntries: number | null;
  /** non-comment lines that did not look like a TOC entry */
  unparsedLines: number;
  dumpedFromVersion: string | null;
  dumpedByVersion: string | null;
}

const TOC_DESCS = [
  'ACCESS METHOD', 'AGGREGATE', 'BLOB', 'BLOBS', 'CAST', 'CHECK CONSTRAINT', 'COLLATION', 'COMMENT', 'CONSTRAINT', 'CONVERSION', 'DATABASE PROPERTIES', 'DATABASE',
  'DEFAULT ACL', 'DEFAULT', 'DOMAIN', 'ENCODING', 'EVENT TRIGGER', 'EXTENSION', 'FK CONSTRAINT', 'FOREIGN DATA WRAPPER', 'FOREIGN TABLE', 'FUNCTION', 'INDEX ATTACH', 'INDEX',
  'LARGE OBJECT', 'MATERIALIZED VIEW DATA', 'MATERIALIZED VIEW', 'OPERATOR CLASS', 'OPERATOR FAMILY', 'OPERATOR', 'POLICY', 'PROCEDURAL LANGUAGE', 'PROCEDURE',
  'PUBLICATION TABLES IN SCHEMA', 'PUBLICATION TABLE', 'PUBLICATION', 'ROW SECURITY', 'RULE', 'SCHEMA', 'SEARCHPATH', 'SECURITY LABEL', 'SEQUENCE OWNED BY', 'SEQUENCE SET', 'SEQUENCE',
  'SERVER', 'SHELL TYPE', 'STATISTICS', 'STDSTRINGS', 'SUBSCRIPTION TABLE', 'SUBSCRIPTION', 'TABLE ATTACH', 'TABLE DATA', 'TABLE', 'TEXT SEARCH CONFIGURATION', 'TEXT SEARCH DICTIONARY',
  'TEXT SEARCH PARSER', 'TEXT SEARCH TEMPLATE', 'TRANSFORM', 'TRIGGER', 'TYPE', 'USER MAPPING', 'VIEW', 'ACL',
].sort((a, b) => b.length - a.length);
const TOC_LINE_RE = new RegExp(`^(\\d+); (\\d+) (\\d+) (${TOC_DESCS.map((d) => d.replace(/ /g, '\\s')).join('|')}) (.+)$`);

export function parseToc(text: string): ParsedToc {
  const out: ParsedToc = { entries: [], declaredEntries: null, unparsedLines: 0, dumpedFromVersion: null, dumpedByVersion: null };
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    if (line.startsWith(';')) {
      let m: RegExpExecArray | null;
      if ((m = /^;\s+TOC Entries:\s+(\d+)\s*$/.exec(line))) out.declaredEntries = Number(m[1]);
      else if ((m = /^;\s+Dumped from database version:\s+(\S+)/.exec(line))) out.dumpedFromVersion = m[1];
      else if ((m = /^;\s+Dumped by pg_dump version:\s+(\S+)/.exec(line))) out.dumpedByVersion = m[1];
      continue;
    }
    const m = TOC_LINE_RE.exec(line);
    if (!m) { out.unparsedLines++; continue; }
    const desc = m[4].replace(/\s+/g, ' ');
    const rest = m[5];
    const sp = rest.indexOf(' ');
    if (sp <= 0) { out.unparsedLines++; continue; }
    const schemaTok = rest.slice(0, sp); const afterSchema = rest.slice(sp + 1);
    const lastSp = afterSchema.lastIndexOf(' ');
    const tag = lastSp < 0 ? afterSchema : afterSchema.slice(0, lastSp);
    const ownerTok = lastSp < 0 ? '-' : afterSchema.slice(lastSp + 1);
    out.entries.push({ dumpId: Number(m[1]), desc, schema: schemaTok === '-' ? null : schemaTok, tag: tag.trim(), owner: ownerTok === '-' || ownerTok === '' ? null : ownerTok });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ the schema script
/** Splits a pg_dump script into statements. Respects '…', E'…', "…", $tag$…$tag$, -- and /* *​/ comments. Returns whitespace-normalised text (outside quotes). */
export function splitStatements(script: string): string[] {
  const out: string[] = []; let cur = ''; let i = 0; const n = script.length;
  const push = () => { const t = cur.trim(); if (t) out.push(t); cur = ''; };
  let pendingSpace = false;
  const add = (s: string) => { if (pendingSpace && cur.length) cur += ' '; pendingSpace = false; cur += s; };
  while (i < n) {
    const c = script[i];
    if (c === '-' && script[i + 1] === '-') { while (i < n && script[i] !== '\n') i++; pendingSpace = true; continue; }
    if (c === '/' && script[i + 1] === '*') { const e = script.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; pendingSpace = true; continue; }
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r') { pendingSpace = true; i++; continue; }
    if (c === "'") {
      const esc = /[Ee]$/.test(cur) && !pendingSpace;
      let j = i + 1;
      for (;;) {
        if (j >= n) break;
        if (esc && script[j] === '\\') { j += 2; continue; }
        if (script[j] === "'") { if (script[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      add(script.slice(i, Math.min(j + 1, n))); i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      for (;;) { if (j >= n) break; if (script[j] === '"') { if (script[j + 1] === '"') { j += 2; continue; } break; } j++; }
      add(script.slice(i, Math.min(j + 1, n))); i = j + 1; continue;
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(script.slice(i, i + 64));
      if (m) { const e = script.indexOf(m[0], i + m[0].length); const end = e < 0 ? n : e + m[0].length; add('$$BODY$$'); i = end; continue; }
    }
    if (c === ';') { push(); i++; pendingSpace = false; continue; }
    add(c); i++;
  }
  push();
  return out;
}

export type ConstraintType = 'p' | 'u' | 'f' | 'c' | 'x';
export interface ScriptConstraint { schema: string; table: string; name: string; type: ConstraintType; def: string; inline: boolean; domain: boolean }
export interface ScriptIndex { schema: string; table: string; name: string; unique: boolean; def: string }
export interface ScriptExtension { name: string; schema: string | null }
export interface ScriptTable { schema: string; name: string; partitioned: boolean }
export type AclKind = 'REL' | 'SCHEMA' | 'FUNCTION' | 'DATABASE' | 'TYPE';
export interface ScriptAcl { op: 'GRANT' | 'REVOKE'; kind: AclKind; schema: string | null; name: string; privileges: string[]; grantees: string[]; columnLevel: boolean }
export interface ScriptDefaultAcl { role: string | null; schema: string | null; objtype: string; op: 'GRANT' | 'REVOKE'; privileges: string[]; grantees: string[] }
export interface ParsedScript {
  statements: number;
  unparsed: number;
  extensions: ScriptExtension[];
  tables: ScriptTable[];
  constraints: ScriptConstraint[];
  indexes: ScriptIndex[];
  acls: ScriptAcl[];
  defaultAcls: ScriptDefaultAcl[];
  /** GRANT/REVOKE forms that were recognised but cannot be modelled (column privileges, unknown object kinds) */
  unsupportedAcl: number;
}

const CONSTRAINT_KEYWORDS: Array<[RegExp, ConstraintType]> = [[/^CHECK\b/i, 'c'], [/^PRIMARY KEY\b/i, 'p'], [/^UNIQUE\b/i, 'u'], [/^FOREIGN KEY\b/i, 'f'], [/^EXCLUDE\b/i, 'x']];
const constraintType = (def: string): ConstraintType | null => { for (const [re, t] of CONSTRAINT_KEYWORDS) if (re.test(def)) return t; return null; };

function splitTopLevel(body: string): string[] {
  const parts: string[] = []; let depth = 0; let cur = ''; let q: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (q) { cur += c; if (c === q) { if (body[i + 1] === q) { cur += body[++i]; } else q = null; } continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '(') depth++; else if (c === ')') depth--;
    if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function matchingParen(s: string, open: number): number {
  let depth = 0; let q: string | null = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) { if (s[i + 1] === q) i++; else q = null; } continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '(') depth++; else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

const ACL_ALL: Record<AclKind, string[]> = {
  REL: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'], SCHEMA: ['USAGE', 'CREATE'], FUNCTION: ['EXECUTE'], DATABASE: ['CONNECT', 'CREATE', 'TEMPORARY'], TYPE: ['USAGE'],
};
/** `ALL` for a SEQUENCE is USAGE, SELECT, UPDATE; the caller passes seq=true. */
export function expandPrivileges(list: string[], kind: AclKind, seq = false): string[] {
  const out = new Set<string>();
  for (const p of list) {
    if (p === 'ALL' || p === 'ALL PRIVILEGES') (seq ? ['USAGE', 'SELECT', 'UPDATE'] : ACL_ALL[kind]).forEach((x) => out.add(x));
    else out.add(p === 'TEMP' ? 'TEMPORARY' : p);
  }
  return [...out].sort();
}

function parseGrantees(s: string): string[] {
  const out: string[] = []; let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === ',') i++;
    if (i >= s.length) break;
    if (/^GROUP /i.test(s.slice(i))) i += 6;
    if (/^PUBLIC\b/i.test(s.slice(i)) && s[i] !== '"') { out.push('PUBLIC'); i += 6; continue; }
    const r = readIdentPath(s, i); if (!r || r.parts.length !== 1) break;
    out.push(r.parts[0]); i = r.end;
  }
  return out;
}

export function parseScript(script: string): ParsedScript {
  const res: ParsedScript = { statements: 0, unparsed: 0, extensions: [], tables: [], constraints: [], indexes: [], acls: [], defaultAcls: [], unsupportedAcl: 0 };
  const stmts = splitStatements(script);
  res.statements = stmts.length;
  for (const raw of stmts) {
    // psql meta-commands that newer pg_dump/pg_restore versions put around the script (\restrict <key> … \unrestrict <key>) are not SQL
    const st = raw.replace(/^\\(?:restrict|unrestrict)\s+\S+\s*/i, '').trim();
    if (!st) continue;
    let m: RegExpExecArray | null;
    if (/^(SET|SELECT|REFRESH MATERIALIZED VIEW|COMMENT ON|ALTER .* OWNER TO|CREATE SCHEMA|CREATE SEQUENCE|CREATE VIEW|CREATE MATERIALIZED VIEW|CREATE TYPE|CREATE FUNCTION|CREATE OR REPLACE FUNCTION|CREATE PROCEDURE|CREATE AGGREGATE|CREATE TRIGGER|CREATE OR REPLACE TRIGGER|CREATE RULE|CREATE POLICY|CREATE COLLATION|CREATE TEXT SEARCH|CREATE CAST|CREATE OPERATOR|CREATE FOREIGN|CREATE SERVER|CREATE EVENT TRIGGER|CREATE PUBLICATION|CREATE STATISTICS|CREATE ACCESS METHOD|CREATE CONVERSION|ALTER (SEQUENCE|TABLE|INDEX|VIEW|SCHEMA|DOMAIN|TYPE|FUNCTION|MATERIALIZED VIEW|PUBLICATION|EXTENSION|FOREIGN TABLE) )/i.test(st) && !/^ALTER (TABLE|DOMAIN) .* ADD CONSTRAINT /i.test(st) && !/^ALTER DEFAULT/i.test(st)) {
      continue; // recognised, not needed by the comparison (ownership comes from the TOC)
    }
    if ((m = /^CREATE EXTENSION (?:IF NOT EXISTS )?/i.exec(st))) {
      const nm = readIdentPath(st, m[0].length); if (!nm) { res.unparsed++; continue; }
      const sm = /\sWITH SCHEMA\s+/i.exec(st.slice(nm.end)); let schema: string | null = null;
      if (sm) { const sc = readIdentPath(st, nm.end + sm.index + sm[0].length); schema = sc ? sc.parts[0] : null; }
      res.extensions.push({ name: nm.parts[nm.parts.length - 1], schema }); continue;
    }
    if ((m = /^CREATE (?:UNLOGGED |GLOBAL TEMPORARY )?TABLE (?:IF NOT EXISTS )?/i.exec(st))) {
      const nm = readIdentPath(st, m[0].length); const open = nm ? st.indexOf('(', nm.end) : -1;
      if (!nm || nm.parts.length !== 2 || open < 0) { res.unparsed++; continue; }
      const close = matchingParen(st, open); if (close < 0) { res.unparsed++; continue; }
      const [schema, table] = nm.parts; const tail = st.slice(close + 1);
      res.tables.push({ schema, name: table, partitioned: /\bPARTITION BY\b/i.test(tail) });
      for (const el of splitTopLevel(st.slice(open + 1, close))) {
        const cm = /^CONSTRAINT\s+/i.exec(el); if (!cm) continue;
        const cn = readIdentPath(el, cm[0].length); if (!cn) { res.unparsed++; continue; }
        const def = el.slice(cn.end).trim(); const type = constraintType(def);
        if (type) res.constraints.push({ schema, table, name: cn.parts[0], type, def, inline: true, domain: false });
      }
      continue;
    }
    if ((m = /^CREATE DOMAIN /i.exec(st))) {
      const nm = readIdentPath(st, m[0].length); if (!nm) { res.unparsed++; continue; }
      const schema = nm.parts.length === 2 ? nm.parts[0] : 'public'; const re = /\bCONSTRAINT\s+/gi; let cm: RegExpExecArray | null; const body = st.slice(nm.end);
      while ((cm = re.exec(body))) {
        const cn = readIdentPath(body, cm.index + cm[0].length); if (!cn) continue;
        const def = body.slice(cn.end).trim(); const type = constraintType(def);
        if (type === 'c') res.constraints.push({ schema, table: nm.parts[nm.parts.length - 1], name: cn.parts[0], type, def: def.replace(/\s+CONSTRAINT\s+.*$/i, ''), inline: true, domain: true });
      }
      continue;
    }
    if ((m = /^ALTER (TABLE|DOMAIN) (?:ONLY )?/i.exec(st))) {
      const rel = readIdentPath(st, m[0].length); const rest = rel ? st.slice(rel.end) : '';
      const am = /^\s+ADD CONSTRAINT\s+/i.exec(rest);
      if (rel && am) {
        const cn = readIdentPath(rest, am[0].length); if (!cn) { res.unparsed++; continue; }
        const def = rest.slice(cn.end).trim(); const type = constraintType(def);
        const schema = rel.parts.length === 2 ? rel.parts[0] : 'public';
        if (!type) { res.unparsed++; continue; }
        res.constraints.push({ schema, table: rel.parts[rel.parts.length - 1], name: cn.parts[0], type, def, inline: false, domain: /^DOMAIN$/i.test(m[1]) });
        continue;
      }
      continue; // ALTER TABLE … ATTACH PARTITION / ALTER COLUMN / … : not compared here
    }
    if ((m = /^CREATE (UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?/i.exec(st))) {
      const nm = readIdentPath(st, m[0].length); const on = nm ? /^\s+ON (?:ONLY )?/i.exec(st.slice(nm.end)) : null;
      if (!nm || !on) { res.unparsed++; continue; }
      const tb = readIdentPath(st, nm.end + on[0].length); if (!tb || tb.parts.length !== 2) { res.unparsed++; continue; }
      res.indexes.push({ schema: tb.parts[0], table: tb.parts[1], name: nm.parts[nm.parts.length - 1], unique: !!m[1], def: st });
      continue;
    }
    if ((m = /^ALTER DEFAULT PRIVILEGES\s+/i.exec(st))) {
      let rest = st.slice(m[0].length); let role: string | null = null; let schema: string | null = null;
      for (let k = 0; k < 2; k++) {
        let fm: RegExpExecArray | null;
        if ((fm = /^FOR (?:ROLE|USER) /i.exec(rest))) { const r = readIdentPath(rest, fm[0].length); if (!r) break; role = r.parts[0]; rest = rest.slice(r.end).trim(); }
        else if ((fm = /^IN SCHEMA /i.exec(rest))) { const r = readIdentPath(rest, fm[0].length); if (!r) break; schema = r.parts[0]; rest = rest.slice(r.end).trim(); }
      }
      const g = /^(GRANT|REVOKE)\s+(.+?)\s+ON\s+(TABLES|SEQUENCES|FUNCTIONS|ROUTINES|TYPES|SCHEMAS)\s+(?:TO|FROM)\s+(.+?)(?:\s+WITH GRANT OPTION)?$/i.exec(rest);
      if (!g) { res.unparsed++; continue; }
      const objtype = g[3].toUpperCase();
      const kind: AclKind = objtype === 'TABLES' ? 'REL' : objtype === 'SEQUENCES' ? 'REL' : objtype === 'FUNCTIONS' || objtype === 'ROUTINES' ? 'FUNCTION' : objtype === 'TYPES' ? 'TYPE' : 'SCHEMA';
      res.defaultAcls.push({ role, schema, objtype, op: g[1].toUpperCase() as 'GRANT' | 'REVOKE', privileges: expandPrivileges(g[2].split(',').map((x) => x.trim().toUpperCase()), kind, objtype === 'SEQUENCES'), grantees: parseGrantees(g[4]) });
      continue;
    }
    if ((m = /^(GRANT|REVOKE)\s+(?:GRANT OPTION FOR\s+)?(.+?)\s+ON\s+(.+?)\s+(?:TO|FROM)\s+(.+?)(?:\s+WITH GRANT OPTION)?(?:\s+GRANTED BY\s+\S+)?(?:\s+CASCADE|\s+RESTRICT)?$/i.exec(st))) {
      const op = m[1].toUpperCase() as 'GRANT' | 'REVOKE'; const privText = m[2]; const target = m[3];
      const km = /^(TABLE|SEQUENCE|SCHEMA|FUNCTION|PROCEDURE|ROUTINE|DATABASE|TYPE|DOMAIN|FOREIGN TABLE|FOREIGN DATA WRAPPER|FOREIGN SERVER|LANGUAGE|LARGE OBJECT|TABLESPACE|ALL .*)\s+/i.exec(target);
      const kindWord = km ? km[1].toUpperCase() : 'TABLE'; const objText = km ? target.slice(km[0].length) : target;
      const kind: AclKind | null = kindWord === 'TABLE' || kindWord === 'SEQUENCE' || kindWord === 'FOREIGN TABLE' ? 'REL' : kindWord === 'SCHEMA' ? 'SCHEMA' : kindWord === 'FUNCTION' || kindWord === 'PROCEDURE' || kindWord === 'ROUTINE' ? 'FUNCTION' : kindWord === 'DATABASE' ? 'DATABASE' : kindWord === 'TYPE' || kindWord === 'DOMAIN' ? 'TYPE' : null;
      const columnLevel = /\(/.test(privText);
      const obj = kind ? readIdentPath(objText, 0) : null;
      if (!kind || !obj || columnLevel) { res.unsupportedAcl++; continue; }
      const schema = kind === 'SCHEMA' || kind === 'DATABASE' ? null : obj.parts.length === 2 ? obj.parts[0] : 'public';
      const name = obj.parts[obj.parts.length - 1];
      const fullName = kind === 'FUNCTION' ? `${name}${objText.slice(obj.end).trim()}` : name;
      const privileges = expandPrivileges(privText.split(',').map((x) => x.trim().toUpperCase()), kind, kindWord === 'SEQUENCE');
      res.acls.push({ op, kind, schema, name: fullName, privileges, grantees: parseGrantees(m[4]), columnLevel: false });
      continue;
    }
    if (/^(CREATE|ALTER|DROP|REVOKE|GRANT|COMMENT|SECURITY LABEL|SELECT|SET|RESET|BEGIN|COMMIT)\b/i.test(st)) { if (/^(GRANT|REVOKE)\b/i.test(st)) res.unsupportedAcl++; continue; }
    res.unparsed++;
  }
  return res;
}

// ------------------------------------------------------------------------------------------------ the expectation
export type RelKind = 'TABLE' | 'FOREIGN TABLE' | 'VIEW' | 'MATERIALIZED VIEW' | 'SEQUENCE';
export interface ExpectedOwners {
  schemas: Map<string, string>;
  relations: Map<string, string>;
  types: Map<string, string>;
  /** `schema.name` -> owners of the overloads */
  functions: Map<string, string[]>;
  functionSigs: Map<string, string>;
}
export interface SourceExpectation {
  schemas: Set<string>;
  relations: Map<string, RelKind>;
  partitionedTables: Set<string>;
  indexes: Map<string, ScriptIndex | null>;
  /** key `schema.table.name` */
  constraints: Map<string, { type: ConstraintType | null; def: string | null; domain: boolean }>;
  extensions: Map<string, { schema: string | null }>;
  types: Map<string, 'TYPE' | 'DOMAIN'>;
  /** `schema.name` -> number of overloads */
  functions: Map<string, number>;
  triggers: Set<string>;
  owners: ExpectedOwners;
  roles: { owners: Set<string>; grantees: Set<string>; defaultAclRoles: Set<string> };
  aclEntryCount: number;
  defaultAclEntryCount: number;
  script: ParsedScript | null;
  /** names that contain a space cannot be split reliably in the TOC tag */
  ambiguousNames: number;
  tocEntries: number;
  tocUnparsedLines: number;
  tocDeclaredMismatch: boolean;
}

export const k2 = (schema: string, name: string) => `${schema}.${name}`;
export const k3 = (schema: string, table: string, name: string) => `${schema}.${table}.${name}`;
export const normSig = (s: string) => s.toLowerCase().replace(/\bpublic\./g, '').replace(/\bpg_catalog\./g, '').replace(/"/g, '').replace(/\s+/g, '');
const KEEP_OWNER: RelKind[] = ['TABLE', 'FOREIGN TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE'];

/**
 * `listedEntries`: how many entries the verification (09CB) counted in `pg_restore --list` for this archive. The header's own "TOC Entries"
 * number is NOT used: pg_restore counts entries it never lists (encoding, search path, …), so it legitimately differs from the listing.
 */
export function buildSourceExpectation(toc: ParsedToc, script: ParsedScript | null, listedEntries: number | null = null): SourceExpectation {
  const e: SourceExpectation = {
    schemas: new Set(), relations: new Map(), partitionedTables: new Set(), indexes: new Map(), constraints: new Map(), extensions: new Map(), types: new Map(), functions: new Map(), triggers: new Set(),
    owners: { schemas: new Map(), relations: new Map(), types: new Map(), functions: new Map(), functionSigs: new Map() },
    roles: { owners: new Set(), grantees: new Set(), defaultAclRoles: new Set() }, aclEntryCount: 0, defaultAclEntryCount: 0, script, ambiguousNames: 0,
    tocEntries: toc.entries.length, tocUnparsedLines: toc.unparsedLines, tocDeclaredMismatch: listedEntries !== null && listedEntries !== toc.entries.length + toc.unparsedLines,
  };
  const scriptIdx = new Map((script?.indexes ?? []).map((i) => [k2(i.schema, i.name), i]));
  const scriptCons = new Map((script?.constraints ?? []).map((c) => [k3(c.schema, c.table, c.name), c]));
  const splitTag = (tag: string): [string, string] | null => { const p = tag.split(' '); if (p.length === 2) return [p[0], p[1]]; e.ambiguousNames++; return null; };
  for (const t of toc.entries) {
    if (t.schema && t.schema !== 'pg_catalog') e.schemas.add(t.schema);
    if (t.owner) e.roles.owners.add(t.owner);
    switch (t.desc) {
      case 'SCHEMA': e.schemas.add(t.tag); if (t.owner) e.owners.schemas.set(t.tag, t.owner); break;
      case 'TABLE': case 'FOREIGN TABLE': case 'VIEW': case 'MATERIALIZED VIEW': case 'SEQUENCE': {
        if (!t.schema) break; const key = k2(t.schema, t.tag); e.relations.set(key, t.desc as RelKind);
        if (t.owner && KEEP_OWNER.includes(t.desc as RelKind)) e.owners.relations.set(key, t.owner);
        break;
      }
      case 'INDEX': if (t.schema) { const key = k2(t.schema, t.tag); e.indexes.set(key, scriptIdx.get(key) ?? null); } break;
      case 'CONSTRAINT': case 'CHECK CONSTRAINT': case 'FK CONSTRAINT': {
        if (!t.schema) break; const sp = splitTag(t.tag); if (!sp) break;
        const key = k3(t.schema, sp[0], sp[1]); const sc = scriptCons.get(key);
        e.constraints.set(key, { type: sc?.type ?? (t.desc === 'FK CONSTRAINT' ? 'f' : null), def: sc?.def ?? null, domain: sc?.domain ?? t.desc === 'CHECK CONSTRAINT' });
        break;
      }
      case 'TRIGGER': if (t.schema) { const sp = splitTag(t.tag); if (sp) e.triggers.add(k3(t.schema, sp[0], sp[1])); } break;
      case 'EXTENSION': e.extensions.set(t.tag, { schema: script?.extensions.find((x) => x.name === t.tag)?.schema ?? null }); break;
      case 'TYPE': case 'DOMAIN': if (t.schema) { const key = k2(t.schema, t.tag); e.types.set(key, t.desc); if (t.owner) e.owners.types.set(key, t.owner); } break;
      case 'FUNCTION': case 'PROCEDURE': case 'AGGREGATE': {
        if (!t.schema) break; const par = t.tag.indexOf('('); const name = par < 0 ? t.tag : t.tag.slice(0, par); const key = k2(t.schema, name);
        e.functions.set(key, (e.functions.get(key) ?? 0) + 1);
        if (t.owner) { e.owners.functions.set(key, [...(e.owners.functions.get(key) ?? []), t.owner]); e.owners.functionSigs.set(`${t.schema}.${normSig(t.tag)}`, t.owner); }
        break;
      }
      case 'ACL': e.aclEntryCount++; break;
      case 'DEFAULT ACL': e.defaultAclEntryCount++; break;
      default: break;
    }
  }
  for (const p of script?.tables ?? []) if (p.partitioned) e.partitionedTables.add(k2(p.schema, p.name));
  // inline CHECK constraints are part of CREATE TABLE and have no TOC entry of their own
  for (const c of script?.constraints ?? []) if (c.inline) e.constraints.set(k3(c.schema, c.table, c.name), { type: c.type, def: c.def, domain: c.domain });
  for (const a of script?.acls ?? []) for (const g of a.grantees) if (g !== 'PUBLIC') e.roles.grantees.add(g);
  for (const d of script?.defaultAcls ?? []) { if (d.role) e.roles.defaultAclRoles.add(d.role); for (const g of d.grantees) if (g !== 'PUBLIC') e.roles.grantees.add(g); }
  return e;
}
