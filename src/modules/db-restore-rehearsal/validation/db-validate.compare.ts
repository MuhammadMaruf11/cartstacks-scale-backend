/**
 * PHASE 09DBB — compares what the BACKUP says (SourceExpectation) with what the RESTORED DATABASE has (ActualCatalog). Pure.
 *
 * The result is five independent sections. The rules that keep the verdict honest:
 *   - no source => every section is NOT_AVAILABLE; no inspected database => every section is NOT_AVAILABLE. Never PASSED.
 *   - a catalog part that could not be read makes the checks that depend on it NOT_AVAILABLE (never an "empty = nothing missing").
 *   - OWNERSHIP and ACLs: the 09DBA restore ran with --no-owner --no-acl, so the source statements were deliberately NOT executed. Ownership and
 *     ACL fidelity is then INCONCLUSIVE (code *_NOT_RESTORED_BY_OPTION) — it is never PASSED because the restoring role happens to match, and
 *     never FAILED because the source roles are absent (that is intended). What CAN be checked in that mode is reported separately: every
 *     restored object is owned by the restoring role, and no non-default ACL appeared out of nowhere.
 *   - if a future restore preserves ownership/ACLs, the same inputs are compared one-to-one and a difference is FAILED.
 */
import type { ActualCatalog, CatalogPartName } from './db-validate.catalog';
import { k2, k3, normSig } from './db-validate.source';
import type { AclKind, ConstraintType, ScriptAcl, SourceExpectation } from './db-validate.source';
import { makeCheck, makeSection, notAvailableSection } from './db-validate.types';
import type { MismatchedObject, RestoreStrategyFacts, SectionName, SectionStatus, ValidationCheck, ValidationSection } from './db-validate.types';
import type { RoleSnapshot } from '../../../common/restore-env/role-fidelity';

export interface ExtensionManifest { extensionVersions?: Record<string, string> }
export interface CompareInput {
  strategy: RestoreStrategyFacts;
  source: SourceExpectation | null;
  sourceCode: string | null;
  actual: ActualCatalog | null;
  actualCode: string | null;
  /** an independently inspected source manifest (optional; never taken from a request) */
  manifest?: ExtensionManifest | null;
  roleSnapshot?: RoleSnapshot | null;
}

type Row = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const partRows = (a: ActualCatalog, n: CatalogPartName): Row[] | null => (a.parts[n].ok ? a.parts[n].rows : null);
const unavailable = (a: ActualCatalog, names: CatalogPartName[]): CatalogPartName[] => names.filter((n) => !a.parts[n].ok);
export function normalizeDef(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').replace(/;\s*$/, '').replace(/\bONLY\s+/gi, '').replace(/\bpublic\./g, '').replace(/\bpg_catalog\./g, '')
    .replace(/"([a-z_][a-z0-9_$]*)"/g, '$1').replace(/\s*([(),])\s*/g, '$1').trim();
}
const diff = (exp: Iterable<string>, act: Iterable<string>) => { const e = new Set(exp); const a = new Set(act); return { missing: [...e].filter((x) => !a.has(x)).sort(), unexpected: [...a].filter((x) => !e.has(x)).sort(), both: [...e].filter((x) => a.has(x)).sort() }; };
const verdict = (missing: unknown[], unexpected: unknown[], mismatched: unknown[]): 'PASSED' | 'FAILED' => (missing.length + unexpected.length + mismatched.length === 0 ? 'PASSED' : 'FAILED');
const na = (code: string, message: string): ValidationCheck => makeCheck({ code, status: 'NOT_AVAILABLE', message });
const summaries = (name: string): Record<SectionStatus, string> => ({
  PASSED: `${name}: every check passed.`, FAILED: `${name}: at least one check failed.`, INCONCLUSIVE: `${name}: no check failed, but at least one could not be established (see the check codes).`, NOT_AVAILABLE: `${name}: could not be inspected; this is NOT a pass.`,
});
const gate = (name: string, i: CompareInput): ValidationSection | null => {
  if (!i.source) return notAvailableSection(`${name.toUpperCase()}_SOURCE_UNAVAILABLE`, `The expected objects could not be derived from the backup (${i.sourceCode ?? 'UNKNOWN'}), so nothing can be compared.`, summaries(name).NOT_AVAILABLE);
  if (!i.actual) return notAvailableSection(`${name.toUpperCase()}_DATABASE_NOT_INSPECTED`, `The restored database could not be inspected (${i.actualCode ?? 'UNKNOWN'}), so nothing can be compared.`, summaries(name).NOT_AVAILABLE);
  return null;
};

// ================================================================================================ schema
const REL_KIND: Record<string, string> = { r: 'TABLE', p: 'TABLE', f: 'FOREIGN TABLE', v: 'VIEW', m: 'MATERIALIZED VIEW', S: 'SEQUENCE' };

export function compareSchema(i: CompareInput): ValidationSection {
  const g = gate('schema', i); if (g) return g;
  const src = i.source!; const act = i.actual!; const checks: ValidationCheck[] = [];
  const srcIssues = src.tocUnparsedLines + src.ambiguousNames + (src.script?.unparsed ?? 0) + (src.tocDeclaredMismatch ? 1 : 0);
  checks.push(srcIssues > 0
    ? makeCheck({ code: 'SCHEMA_SOURCE_PARSE', status: 'INCONCLUSIVE', message: `The backup's contents could not be read completely (${src.tocUnparsedLines} unreadable table-of-contents line(s), ${src.ambiguousNames} ambiguous name(s), ${src.script?.unparsed ?? 0} unreadable statement(s)${src.tocDeclaredMismatch ? ', the entry count differs from the one recorded at verification' : ''}). The comparison below may be incomplete.` })
    : makeCheck({ code: 'SCHEMA_SOURCE_PARSE', status: 'INFO', message: `The backup's table of contents (${src.tocEntries} entries) and schema script were read completely.`, actual: src.tocEntries }));
  if (!src.script) checks.push(na('SCHEMA_SCRIPT_UNAVAILABLE', 'The schema script of the backup could not be produced, so index/constraint definitions, inline CHECK constraints and partitioning cannot be compared.'));

  // ---- schemas
  const sch = partRows(act, 'schemas');
  if (!sch) checks.push(na('SCHEMA_NAMESPACES', `The schemas of the restored database could not be read (${act.parts.schemas.code}).`));
  else {
    const exp = [...src.schemas].filter((s) => s !== 'pg_catalog' && s !== 'information_schema'); const actNames = sch.map((r) => str(r.name));
    const d = diff(exp, actNames); const unexpected = d.unexpected.filter((s) => s !== 'public'); const missing = d.missing;
    checks.push(makeCheck({ code: 'SCHEMA_NAMESPACES', status: verdict(missing, unexpected, []), message: `${exp.length} schema(s) expected from the backup, ${actNames.length} present (public always exists in a fresh database).`, expected: exp.length, actual: actNames.length, missing, unexpected }));
  }

  // ---- relations
  const rels = partRows(act, 'relations');
  const actRel = new Map<string, string>(); const actPartitioned = new Set<string>();
  if (rels) for (const r of rels) { const key = k2(str(r.schema), str(r.name)); actRel.set(key, REL_KIND[str(r.kind)] ?? 'OTHER'); if (str(r.kind) === 'p') actPartitioned.add(key); }
  const relKinds: Array<[string, string]> = [['SCHEMA_TABLES', 'TABLE'], ['SCHEMA_VIEWS', 'VIEW'], ['SCHEMA_MATERIALIZED_VIEWS', 'MATERIALIZED VIEW'], ['SCHEMA_SEQUENCES', 'SEQUENCE'], ['SCHEMA_FOREIGN_TABLES', 'FOREIGN TABLE']];
  for (const [code, kind] of relKinds) {
    const expKeys = [...src.relations].filter(([, k]) => k === kind).map(([k]) => k);
    const actKeys = [...actRel].filter(([, k]) => k === kind).map(([k]) => k);
    if (code === 'SCHEMA_FOREIGN_TABLES' && expKeys.length + actKeys.length === 0) continue;
    if (!rels) { checks.push(na(code, `The relations of the restored database could not be read (${act.parts.relations.code}).`)); continue; }
    const mismatched: MismatchedObject[] = [];
    const missing = expKeys.filter((k) => { const a = actRel.get(k); if (a === undefined) return true; if (a !== kind) { mismatched.push({ object: k, aspect: 'KIND' }); return false; } return false; });
    const unexpected = actKeys.filter((k) => { const e = src.relations.get(k); return e === undefined; });
    if (kind === 'TABLE' && src.script) for (const k of expKeys) if (actRel.get(k) === 'TABLE' && src.partitionedTables.has(k) !== actPartitioned.has(k)) mismatched.push({ object: k, aspect: 'PARTITIONING' });
    checks.push(makeCheck({ code, status: verdict(missing, unexpected, mismatched), message: `${expKeys.length} expected, ${actKeys.length} present.`, expected: expKeys.length, actual: actKeys.length, missing, unexpected, mismatched }));
  }

  // ---- indexes
  const idx = partRows(act, 'indexes');
  if (!idx) checks.push(na('SCHEMA_INDEXES', `The indexes of the restored database could not be read (${act.parts.indexes.code}).`));
  else {
    const actIdx = new Map<string, string>(); for (const r of idx) if (r.constraintBacked !== true) actIdx.set(k2(str(r.schema), str(r.name)), str(r.def));
    const d = diff(src.indexes.keys(), actIdx.keys()); const mismatched: MismatchedObject[] = [];
    if (src.script) for (const k of d.both) { const e = src.indexes.get(k); if (e && normalizeDef(e.def) !== normalizeDef(actIdx.get(k)!)) mismatched.push({ object: k, aspect: 'DEFINITION' }); }
    checks.push(makeCheck({ code: 'SCHEMA_INDEXES', status: verdict(d.missing, d.unexpected, mismatched), message: `${src.indexes.size} index(es) expected (constraint-backed indexes are checked as constraints), ${actIdx.size} present.`, expected: src.indexes.size, actual: actIdx.size, missing: d.missing, unexpected: d.unexpected, mismatched }));
  }

  // ---- constraints
  const cons = partRows(act, 'constraints');
  const groups: Array<[string, ConstraintType, string]> = [['SCHEMA_PRIMARY_KEYS', 'p', 'primary key'], ['SCHEMA_UNIQUE_CONSTRAINTS', 'u', 'unique'], ['SCHEMA_FOREIGN_KEYS', 'f', 'foreign key'], ['SCHEMA_CHECK_CONSTRAINTS', 'c', 'check'], ['SCHEMA_EXCLUSION_CONSTRAINTS', 'x', 'exclusion']];
  if (!cons) for (const [code] of groups) { if (code !== 'SCHEMA_EXCLUSION_CONSTRAINTS') checks.push(na(code, `The constraints of the restored database could not be read (${act.parts.constraints.code}).`)); }
  else {
    const actC = new Map<string, { type: string; def: string }>(); for (const r of cons) actC.set(k3(str(r.schema), str(r.table), str(r.name)), { type: str(r.type), def: str(r.def) });
    const typesKnown = !!src.script;
    for (const [code, t, label] of groups) {
      const expKeys = [...src.constraints].filter(([, v]) => v.type === t).map(([k]) => k);
      const actKeys = [...actC].filter(([, v]) => v.type === t).map(([k]) => k);
      if (code === 'SCHEMA_EXCLUSION_CONSTRAINTS' && expKeys.length + actKeys.length === 0) continue;
      if (!typesKnown && t !== 'f') { checks.push(na(code, 'Constraint types need the schema script of the backup, which is unavailable.')); continue; }
      const mismatched: MismatchedObject[] = [];
      const missing = expKeys.filter((k) => !actC.has(k));
      const unexpected = actKeys.filter((k) => !src.constraints.has(k));
      for (const k of expKeys) { const a = actC.get(k); const e = src.constraints.get(k)!; if (!a) continue; if (a.type !== t) mismatched.push({ object: k, aspect: 'TYPE' }); else if (e.def && normalizeDef(e.def) !== normalizeDef(a.def)) mismatched.push({ object: k, aspect: 'DEFINITION' }); }
      for (const k of actKeys) { const e = src.constraints.get(k); if (e && e.type !== null && e.type !== t) mismatched.push({ object: k, aspect: 'TYPE' }); }
      checks.push(makeCheck({ code, status: verdict(missing, unexpected, mismatched), message: `${expKeys.length} ${label} constraint(s) expected, ${actKeys.length} present.`, expected: expKeys.length, actual: actKeys.length, missing, unexpected, mismatched }));
    }
  }

  // ---- types and domains
  const types = partRows(act, 'types');
  for (const [code, kind] of [['SCHEMA_TYPES', 'TYPE'], ['SCHEMA_DOMAINS', 'DOMAIN']] as const) {
    if (!types) { checks.push(na(code, `The types of the restored database could not be read (${act.parts.types.code}).`)); continue; }
    const expKeys = [...src.types].filter(([, k]) => k === kind).map(([k]) => k);
    const actKeys = types.filter((r) => (str(r.kind) === 'd') === (kind === 'DOMAIN')).map((r) => k2(str(r.schema), str(r.name)));
    const d = diff(expKeys, actKeys);
    checks.push(makeCheck({ code, status: verdict(d.missing, d.unexpected, []), message: `${expKeys.length} expected, ${actKeys.length} present.`, expected: expKeys.length, actual: actKeys.length, missing: d.missing, unexpected: d.unexpected }));
  }

  // ---- functions (compared by schema.name with the number of overloads: argument formatting differs between pg_dump and the catalog)
  const fns = partRows(act, 'functions');
  if (!fns) checks.push(na('SCHEMA_FUNCTIONS', `The functions of the restored database could not be read (${act.parts.functions.code}).`));
  else {
    const actF = new Map<string, number>(); for (const r of fns) { const k = k2(str(r.schema), str(r.name)); actF.set(k, (actF.get(k) ?? 0) + 1); }
    const d = diff(src.functions.keys(), actF.keys()); const mismatched: MismatchedObject[] = d.both.filter((k) => src.functions.get(k) !== actF.get(k)).map((k) => ({ object: k, aspect: 'OVERLOAD_COUNT' }));
    const expTotal = [...src.functions.values()].reduce((a, b) => a + b, 0); const actTotal = [...actF.values()].reduce((a, b) => a + b, 0);
    checks.push(makeCheck({ code: 'SCHEMA_FUNCTIONS', status: verdict(d.missing, d.unexpected, mismatched), message: `${expTotal} routine(s) expected, ${actTotal} present (extension-owned objects are excluded on both sides).`, expected: expTotal, actual: actTotal, missing: d.missing, unexpected: d.unexpected, mismatched }));
  }

  // ---- triggers
  const trg = partRows(act, 'triggers');
  if (!trg) checks.push(na('SCHEMA_TRIGGERS', `The triggers of the restored database could not be read (${act.parts.triggers.code}).`));
  else {
    const actT = trg.map((r) => k3(str(r.schema), str(r.table), str(r.name))); const d = diff(src.triggers, actT);
    checks.push(makeCheck({ code: 'SCHEMA_TRIGGERS', status: verdict(d.missing, d.unexpected, []), message: `${src.triggers.size} trigger(s) expected, ${actT.length} present.`, expected: src.triggers.size, actual: actT.length, missing: d.missing, unexpected: d.unexpected }));
  }
  return makeSection(checks, summaries('Schema'));
}

// ================================================================================================ extensions
export function compareExtensions(i: CompareInput): ValidationSection {
  const g = gate('extensions', i); if (g) return g;
  const src = i.source!; const act = i.actual!; const checks: ValidationCheck[] = [];
  const rows = partRows(act, 'extensions');
  if (!rows) return notAvailableSection('EXTENSIONS_INSPECTION_FAILED', `The extensions of the restored database could not be read (${act.parts.extensions.code}).`, summaries('Extensions').NOT_AVAILABLE);
  const actE = new Map(rows.map((r) => [str(r.name), { version: str(r.version), schema: str(r.schema), def: r.defaultVersion == null ? null : str(r.defaultVersion) }]));
  const expNames = [...src.extensions.keys()]; const d = diff(expNames, actE.keys()); const unexpected = d.unexpected.filter((n) => n !== 'plpgsql');
  checks.push(makeCheck({ code: 'EXTENSIONS_PRESENT', status: verdict(d.missing, unexpected, []), message: `${expNames.length} extension(s) expected from the backup, ${actE.size} installed (plpgsql ships with every database).`, expected: expNames.length, actual: actE.size, missing: d.missing, unexpected }));
  const withSchema = d.both.filter((n) => src.extensions.get(n)!.schema !== null);
  if (d.both.length > 0 && !src.script) checks.push(na('EXTENSIONS_SCHEMA', 'The installation schema of each extension needs the schema script of the backup, which is unavailable.'));
  else if (d.both.length > 0) {
    const mismatched = withSchema.filter((n) => src.extensions.get(n)!.schema !== actE.get(n)!.schema).map((n) => ({ object: n, aspect: 'SCHEMA' }));
    checks.push(makeCheck({ code: 'EXTENSIONS_SCHEMA', status: verdict([], [], mismatched), message: `${withSchema.length} extension(s) compared for their installation schema.`, expected: withSchema.length, actual: withSchema.length - mismatched.length, mismatched }));
  }
  const behind = [...actE].filter(([, v]) => v.def !== null && v.def !== v.version).map(([n]) => ({ object: n, aspect: 'BEHIND_SERVER_DEFAULT' }));
  const manifest = i.manifest?.extensionVersions;
  if (manifest) {
    const mism: MismatchedObject[] = []; let compared = 0;
    for (const [n, v] of Object.entries(manifest)) { const a = actE.get(n); if (!a) continue; compared++; if (a.version !== v) mism.push({ object: n, aspect: 'VERSION' }); }
    checks.push(makeCheck({ code: 'EXTENSIONS_VERSION', status: compared === 0 ? 'INCONCLUSIVE' : verdict([], [], mism), message: compared === 0 ? 'The source manifest named no installed extension, so no version was compared.' : `${compared} extension version(s) compared with the independently inspected source manifest.`, expected: compared, actual: compared - mism.length, mismatched: mism }));
  } else {
    checks.push(makeCheck({ code: 'EXTENSIONS_VERSION_NOT_RECORDED', status: 'INFO', message: `A PostgreSQL backup does not record extension versions, so installed versions were not compared with a source. ${behind.length} installed extension(s) are older than the version this server offers.`, expected: null, actual: actE.size, mismatched: behind }));
  }
  return makeSection(checks, summaries('Extensions'));
}

// ================================================================================================ roles
export function requiredSourceRoles(src: SourceExpectation, s: RestoreStrategyFacts): { all: Set<string>; required: Set<string> } {
  const all = new Set<string>([...src.roles.owners, ...src.roles.grantees, ...src.roles.defaultAclRoles].filter((r) => r !== 'PUBLIC'));
  const required = new Set<string>();
  if (!s.ownershipSkipped) src.roles.owners.forEach((r) => required.add(r));
  if (!s.aclSkipped) { src.roles.grantees.forEach((r) => required.add(r)); src.roles.defaultAclRoles.forEach((r) => required.add(r)); }
  return { all, required };
}
export function compareRoles(i: CompareInput): ValidationSection {
  const g = gate('roles', i); if (g) return g;
  const src = i.source!; const act = i.actual!; const checks: ValidationCheck[] = [];
  const rows = partRows(act, 'roles');
  if (!rows) return notAvailableSection('ROLES_INSPECTION_FAILED', `The roles of the disposable server could not be read (${act.parts.roles.code}).`, summaries('Roles').NOT_AVAILABLE);
  const present = new Set(rows.map((r) => str(r.name)));
  const { all, required } = requiredSourceRoles(src, i.strategy);
  checks.push(makeCheck({ code: 'ROLES_SOURCE_REFERENCES', status: 'INFO', message: `The backup references ${all.size} role(s) (object owners, GRANT/REVOKE grantees, default-privilege roles). The disposable server has ${present.size} non-system role(s).`, expected: all.size, actual: present.size }));
  if (src.tocUnparsedLines > 0 || (src.script?.unparsed ?? 0) > 0 || !src.script) checks.push(makeCheck({ code: 'ROLES_SOURCE_INCOMPLETE', status: 'INCONCLUSIVE', message: 'The backup could not be read completely, so the list of referenced roles may be incomplete.' }));
  const absent = [...all].filter((r) => !present.has(r)).sort();
  if (!i.strategy.ownershipSkipped && !i.strategy.aclSkipped) {
    const snap = i.roleSnapshot;
    if (!snap) checks.push(makeCheck({ code: 'ROLE_SNAPSHOT_UNAVAILABLE', status: 'INCONCLUSIVE', message: 'The backup has no verified password-free source role/attribute/membership snapshot; role fidelity cannot be established.' }));
    else {
      const expected = new Map(snap.roles.map((r) => [r.name, r]));
      const actualRoles = new Map(rows.map((r) => [str(r.name), r]));
      const attrs = ['superuser','inherit','createRole','createDb','login','replication','bypassRls','connectionLimit','validUntil'];
      const mismatched = [...all].flatMap((name) => {
        const e = expected.get(name); const a = actualRoles.get(name);
        if (!e || !a) return [];
        const bad = attrs.filter((k) => String((e as any)[k] ?? '') !== String(a[k] ?? ''));
        return bad.map((k) => ({ object: name, aspect: `ROLE_${k.toUpperCase()}` }));
      });
      const missingSnapshotRoles = [...all].filter((name) => !expected.has(name));
      checks.push(makeCheck({ code: 'ROLE_ATTRIBUTES', status: missingSnapshotRoles.length ? 'INCONCLUSIVE' : verdict([], [], mismatched), message: `${all.size} archive-referenced role(s) compared against source role attributes.`, expected: all.size, actual: all.size - missingSnapshotRoles.length, missing: missingSnapshotRoles, mismatched }));
      const expectedMemberships = snap.memberships.filter((m) => all.has(m.role) || all.has(m.member));
      const part = i.actual?.parts.memberships;
      const actualMembershipRows = part?.ok ? part.rows : null;
      if (!Array.isArray(actualMembershipRows)) checks.push(makeCheck({ code: 'ROLE_MEMBERSHIPS_UNAVAILABLE', status: 'INCONCLUSIVE', message: 'Role membership evidence was not captured from the restored server.' }));
      else {
        const expectedLinks = new Set(expectedMemberships.map((m) => `${m.role}\0${m.member}\0${m.grantor}\0${m.admin}\0${m.inherit}\0${m.set}`));
        const actualRelevant = actualMembershipRows.filter((m: any) => all.has(str(m.role)) || all.has(str(m.member)));
        const actualLinks = new Set(actualRelevant.map((m: any) => `${str(m.role)}\0${str(m.member)}\0${str(m.grantor)}\0${String(m.admin)}\0${String(m.inherit)}\0${String(m.set)}`));
        const missing = [...expectedLinks].filter((x) => !actualLinks.has(x));
        const unexpected = [...actualLinks].filter((x) => !expectedLinks.has(x));
        checks.push(makeCheck({ code: 'ROLE_MEMBERSHIPS', status: verdict(missing, unexpected, []), message: `${expectedLinks.size} source membership(s) involving archive-referenced roles compared.`, expected: expectedLinks.size, actual: expectedLinks.size - missing.length, missing, unexpected }));
      }
    }
  }
  const absentRequired = absent.filter((r) => required.has(r)); const absentIntended = absent.filter((r) => !required.has(r));
  if (absentRequired.length > 0) checks.push(makeCheck({ code: 'ROLES_MISSING', status: 'FAILED', message: `${absentRequired.length} role(s) that the restore needed (ownership/ACL were to be restored) are absent from the disposable server. No role is created by validation.`, expected: required.size, actual: required.size - absentRequired.length, missing: absentRequired }));
  else if (absentIntended.length > 0) checks.push(makeCheck({ code: 'ROLES_ABSENT_INTENTIONAL', status: 'INCONCLUSIVE', message: `${absentIntended.length} role(s) referenced by the backup do not exist in the disposable environment. That is intended: the restore ran with ${[i.strategy.ownershipSkipped ? '--no-owner' : '', i.strategy.aclSkipped ? '--no-acl' : ''].filter(Boolean).join(' ')}, so no statement needed them, and validation never creates roles. Role fidelity is therefore not established.`, expected: all.size, actual: all.size - absentIntended.length, missing: absentIntended }));
  else checks.push(makeCheck({ code: all.size === 0 ? 'ROLES_NONE_REFERENCED' : 'ROLES_ALL_PRESENT', status: 'PASSED', message: all.size === 0 ? 'The backup references no roles.' : `All ${all.size} role(s) referenced by the backup exist on the disposable server.`, expected: all.size, actual: all.size }));
  return makeSection(checks, summaries('Roles'));
}

// ================================================================================================ ownership
export function compareOwnership(i: CompareInput): ValidationSection {
  const g = gate('ownership', i); if (g) return g;
  const src = i.source!; const act = i.actual!; const checks: ValidationCheck[] = [];
  const need: CatalogPartName[] = ['schemas', 'relations', 'types', 'functions'];
  const bad = unavailable(act, need);
  if (bad.length || !act.meta) return notAvailableSection('OWNERSHIP_INSPECTION_FAILED', `Object owners could not be read from the restored database (${bad.join(', ') || 'meta'}).`, summaries('Ownership').NOT_AVAILABLE);
  const me = act.meta.currentUser;
  const aSchemas = new Map(partRows(act, 'schemas')!.map((r) => [str(r.name), str(r.owner)]));
  const aRels = new Map(partRows(act, 'relations')!.map((r) => [k2(str(r.schema), str(r.name)), str(r.owner)]));
  const aTypes = new Map(partRows(act, 'types')!.map((r) => [k2(str(r.schema), str(r.name)), str(r.owner)]));
  const aFnSig = new Map(partRows(act, 'functions')!.map((r) => [`${str(r.schema)}.${normSig(`${str(r.name)}(${str(r.args)})`)}`, str(r.owner)]));
  const total = aSchemas.size - (aSchemas.has('public') ? 1 : 0) + aRels.size + aTypes.size + aFnSig.size;
  const sourceOwned = src.owners.schemas.size + src.owners.relations.size + src.owners.types.size + src.owners.functionSigs.size;
  checks.push(makeCheck({ code: 'OWNERSHIP_SOURCE_OWNERS', status: 'INFO', message: `The backup records an owner for ${sourceOwned} schema/relation/type/function object(s) held by ${src.roles.owners.size} distinct role(s).`, expected: sourceOwned, actual: total }));
  if (src.tocUnparsedLines > 0) checks.push(makeCheck({ code: 'OWNERSHIP_SOURCE_INCOMPLETE', status: 'INCONCLUSIVE', message: 'The backup table of contents could not be read completely, so source ownership may be incomplete.' }));

  if (i.strategy.ownershipSkipped) {
    const off: MismatchedObject[] = [];
    for (const [k, o] of aSchemas) if (k !== 'public' && o !== me) off.push({ object: `schema ${k}`, aspect: 'OWNER' });
    for (const [k, o] of aRels) if (o !== me) off.push({ object: k, aspect: 'OWNER' });
    for (const [k, o] of aTypes) if (o !== me) off.push({ object: k, aspect: 'OWNER' });
    for (const [k, o] of aFnSig) if (o !== me) off.push({ object: k, aspect: 'OWNER' });
    checks.push(off.length === 0
      ? makeCheck({ code: 'OWNERSHIP_RESTORE_ROLE_UNIFORM', status: 'INFO', message: `All ${total} restored object(s) are owned by the restoring role, exactly as --no-owner implies. This shows the option was applied; it is not ownership fidelity.`, expected: total, actual: total })
      : makeCheck({ code: 'OWNERSHIP_UNEXPECTED_OWNER', status: 'FAILED', message: `${off.length} restored object(s) are owned by a role other than the restoring role although --no-owner was used; the restore strategy cannot explain that.`, expected: total, actual: total - off.length, mismatched: off }));
    if (!i.strategy.optionsKnown) checks.push(makeCheck({ code: 'RESTORE_OPTIONS_UNKNOWN', status: 'INCONCLUSIVE', message: 'The run record does not state which pg_restore ownership option was used; ownership is treated as skipped.' }));
    checks.push(sourceOwned === 0
      ? makeCheck({ code: 'OWNERSHIP_SOURCE_NOT_ESTABLISHED', status: 'INCONCLUSIVE', message: 'The backup does not record object owners (for example it was made with --no-owner), so ownership fidelity cannot be established.', expected: 0, actual: total })
      : makeCheck({ code: 'OWNERSHIP_NOT_RESTORED_BY_OPTION', status: 'INCONCLUSIVE', message: `Ownership was intentionally NOT restored (--no-owner): the ${sourceOwned} source owner(s) held by ${src.roles.owners.size} role(s) were skipped. Ownership fidelity is not claimed.`, expected: sourceOwned, actual: null }));
    return makeSection(checks, summaries('Ownership'));
  }

  // ownership WAS restored: compare one by one
  const mism: MismatchedObject[] = []; let compared = 0;
  const cmp = (label: string, exp: string | undefined, actual: string | undefined) => { if (exp === undefined || actual === undefined) return; compared++; if (exp !== actual) mism.push({ object: label, aspect: 'OWNER' }); };
  for (const [k, o] of src.owners.schemas) cmp(`schema ${k}`, o, aSchemas.get(k));
  for (const [k, o] of src.owners.relations) cmp(k, o, aRels.get(k));
  for (const [k, o] of src.owners.types) cmp(k, o, aTypes.get(k));
  for (const [k, o] of src.owners.functionSigs) cmp(k, o, aFnSig.get(k));
  checks.push(compared === 0
    ? makeCheck({ code: 'OWNERSHIP_NOTHING_COMPARED', status: 'INCONCLUSIVE', message: 'No object with a recorded source owner was found in the restored database, so ownership was not compared.' })
    : makeCheck({ code: 'OWNERSHIP_MATCH', status: verdict([], [], mism), message: `${compared} object owner(s) compared with the backup.`, expected: compared, actual: compared - mism.length, mismatched: mism }));
  return makeSection(checks, summaries('Ownership'));
}

// ================================================================================================ ACL
const DEFAULT_PRIVS: Record<AclKind, string[]> = { REL: ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'], SCHEMA: ['CREATE', 'USAGE'], FUNCTION: ['EXECUTE'], DATABASE: ['CONNECT', 'CREATE', 'TEMPORARY'], TYPE: ['USAGE'] };
const DEFAULT_PUBLIC: Record<AclKind, string[]> = { REL: [], SCHEMA: [], FUNCTION: ['EXECUTE'], DATABASE: ['CONNECT', 'TEMPORARY'], TYPE: ['USAGE'] };
type AclState = Map<string, Set<string>>;
const OWNER = '(owner)';
function defaultState(kind: AclKind, seq: boolean): AclState {
  const m: AclState = new Map(); m.set(OWNER, new Set(seq ? ['SELECT', 'UPDATE', 'USAGE'] : DEFAULT_PRIVS[kind]));
  if (DEFAULT_PUBLIC[kind].length) m.set('PUBLIC', new Set(DEFAULT_PUBLIC[kind]));
  return m;
}
const canon = (m: AclState): string => [...m].filter(([, s]) => [...s].some((p) => p !== 'MAINTAIN')).map(([g, s]) => `${g}:${[...s].filter((p) => p !== 'MAINTAIN').sort().join('+')}`).sort().join('|');

/** Applies the source GRANT/REVOKE statements in order on top of the PostgreSQL default privileges of each object. */
export function expectedAclStates(src: SourceExpectation): { states: Map<string, string>; typeAclStatements: number } {
  const objs = new Map<string, { state: AclState; owner: string | null }>(); let typeAclStatements = 0;
  for (const a of src.script?.acls ?? []) {
    if (a.kind === 'TYPE') { typeAclStatements++; continue; }
    const key = aclKey(a.kind, a.schema, a.kind === 'FUNCTION' ? sigOf(a) : a.name);
    let o = objs.get(key);
    if (!o) {
      const relKind = a.kind === 'REL' ? src.relations.get(k2(a.schema ?? 'public', a.name)) : undefined;
      const owner = a.kind === 'REL' ? src.owners.relations.get(k2(a.schema ?? 'public', a.name)) ?? null : a.kind === 'SCHEMA' ? src.owners.schemas.get(a.name) ?? null : a.kind === 'FUNCTION' ? src.owners.functionSigs.get(`${a.schema}.${sigOf(a)}`) ?? null : null;
      o = { state: defaultState(a.kind, relKind === 'SEQUENCE'), owner }; objs.set(key, o);
    }
    applyAcl(o.state, o.owner, a);
  }
  return { states: new Map([...objs].map(([k, v]) => [k, canon(v.state)])), typeAclStatements };
}
const sigOf = (a: ScriptAcl): string => normSig(a.name);
export const aclKey = (kind: AclKind, schema: string | null, name: string) => `${kind}|${schema ?? ''}|${name}`;
function applyAcl(state: AclState, owner: string | null, a: ScriptAcl): void {
  for (const raw of a.grantees) {
    const g = owner !== null && raw === owner ? OWNER : raw;
    if (a.op === 'GRANT') { const s = state.get(g) ?? new Set<string>(); a.privileges.forEach((p) => s.add(p)); state.set(g, s); }
    else { const s = state.get(g); if (s) { a.privileges.forEach((p) => s.delete(p)); if (s.size === 0) state.delete(g); } }
  }
}

export function compareAcl(i: CompareInput): ValidationSection {
  const g = gate('acl', i); if (g) return g;
  const src = i.source!; const act = i.actual!; const checks: ValidationCheck[] = [];
  const need: CatalogPartName[] = ['aclRel', 'aclSchema', 'aclFunction', 'aclDatabase', 'aclDefault', 'relations', 'schemas', 'functions'];
  const bad = unavailable(act, need);
  if (bad.length || !act.meta) return notAvailableSection('ACL_INSPECTION_INCOMPLETE', `ACLs could not be read completely from the restored database (${bad.join(', ') || 'meta'}); an incomplete inspection is never a pass.`, summaries('ACL').NOT_AVAILABLE);
  // actual explicit (non-default) ACLs, grouped per object
  const groups = new Map<string, { kind: AclKind; owner: string; state: AclState }>();
  const add = (kind: AclKind, schema: string | null, name: string, owner: string, grantee: unknown, priv: unknown) => {
    const key = aclKey(kind, schema, name); let o = groups.get(key); if (!o) { o = { kind, owner, state: new Map() }; groups.set(key, o); }
    if (typeof grantee === 'string' && typeof priv === 'string') { const gn = grantee === owner ? OWNER : grantee; const s = o.state.get(gn) ?? new Set<string>(); s.add(priv); o.state.set(gn, s); }
  };
  for (const r of partRows(act, 'aclRel')!) add('REL', str(r.schema), str(r.name), str(r.owner), r.grantee, r.privilege);
  for (const r of partRows(act, 'aclSchema')!) {
    if (str(r.name) === 'public') { const ok = (r.grantee === r.owner || r.grantee === 'pg_database_owner') && (r.privilege === 'USAGE' || r.privilege === 'CREATE') || (r.grantee === 'PUBLIC' && (r.privilege === 'USAGE' || r.privilege === 'CREATE')); if (ok) continue; } // the template's default for schema public
    add('SCHEMA', null, str(r.name), str(r.owner), r.grantee, r.privilege);
  }
  for (const r of partRows(act, 'aclFunction')!) add('FUNCTION', str(r.schema), normSig(`${str(r.name)}(${str(r.args)})`), str(r.owner), r.grantee, r.privilege);
  for (const r of partRows(act, 'aclDatabase')!) add('DATABASE', null, str(r.name), str(r.owner), r.grantee, r.privilege);
  const actualDefaultRows = partRows(act, 'aclDefault')!;
  const defaultAclGroups = new Set(actualDefaultRows.map((r) => `${str(r.role)}|${str(r.schema)}|${str(r.objtype)}`));
  const actualObjects = [...groups.keys()].map((k) => k.replace(/^[A-Z]+\|/, '').replace('|', '.').replace(/^\./, ''));
  const sourceAcl = src.aclEntryCount + src.defaultAclEntryCount;
  checks.push(makeCheck({ code: 'ACL_SOURCE_ENTRIES', status: 'INFO', message: `The backup holds ${src.aclEntryCount} object ACL entr${src.aclEntryCount === 1 ? 'y' : 'ies'} and ${src.defaultAclEntryCount} default-privilege entr${src.defaultAclEntryCount === 1 ? 'y' : 'ies'}; the restored database has ${groups.size} object(s) with a non-default ACL and ${defaultAclGroups.size} default-privilege group(s).`, expected: sourceAcl, actual: groups.size + defaultAclGroups.size }));
  if (src.tocUnparsedLines > 0) checks.push(makeCheck({ code: 'ACL_SOURCE_INCOMPLETE', status: 'INCONCLUSIVE', message: 'The backup table of contents could not be read completely, so the source ACLs may be incomplete.' }));

  if (i.strategy.aclSkipped) {
    if (groups.size + defaultAclGroups.size > 0) checks.push(makeCheck({ code: 'ACL_UNEXPECTED_PRESENT', status: 'FAILED', message: `${groups.size} object(s) and ${defaultAclGroups.size} default-privilege group(s) carry a non-default ACL although --no-acl was used; the restore strategy cannot explain that.`, expected: 0, actual: groups.size + defaultAclGroups.size, unexpected: actualObjects }));
    if (!i.strategy.optionsKnown) checks.push(makeCheck({ code: 'RESTORE_OPTIONS_UNKNOWN', status: 'INCONCLUSIVE', message: 'The run record does not state which pg_restore ACL option was used; ACLs are treated as skipped.' }));
    if (sourceAcl === 0 && src.tocUnparsedLines === 0 && groups.size + defaultAclGroups.size === 0) checks.push(makeCheck({ code: 'ACL_NONE_IN_SOURCE', status: 'PASSED', message: 'The backup holds no GRANT/REVOKE information and the restored database carries only default privileges.', expected: 0, actual: 0 }));
    else if (sourceAcl > 0) checks.push(makeCheck({ code: 'ACL_NOT_RESTORED_BY_OPTION', status: 'INCONCLUSIVE', message: `ACLs were intentionally NOT restored (--no-acl): the backup's ${src.aclEntryCount} object ACL entr${src.aclEntryCount === 1 ? 'y' : 'ies'} and ${src.defaultAclEntryCount} default-privilege entr${src.defaultAclEntryCount === 1 ? 'y' : 'ies'} were skipped. ACL fidelity is not claimed.`, expected: sourceAcl, actual: null }));
    return makeSection(checks, summaries('ACL'));
  }

  // ACLs WERE restored: compare the final privilege sets object by object
  if (!src.script) { checks.push(na('ACL_SCRIPT_UNAVAILABLE', 'The GRANT/REVOKE statements of the backup are unavailable, so ACLs cannot be compared.')); return makeSection(checks, summaries('ACL')); }
  const { states, typeAclStatements } = expectedAclStates(src);
  if (typeAclStatements > 0 || src.script.unsupportedAcl > 0) checks.push(makeCheck({ code: 'ACL_UNSUPPORTED_FORMS', status: 'INCONCLUSIVE', message: `${typeAclStatements} type/domain ACL statement(s) and ${src.script.unsupportedAcl} column-level or unrecognised GRANT/REVOKE statement(s) are not inspected.` }));
  const existing = {
    REL: new Map(partRows(act, 'relations')!.map((r) => [k2(str(r.schema), str(r.name)), { owner: str(r.owner), seq: str(r.kind) === 'S' }])),
    SCHEMA: new Map(partRows(act, 'schemas')!.map((r) => [str(r.name), { owner: str(r.owner), seq: false }])),
    FUNCTION: new Map(partRows(act, 'functions')!.map((r) => [`${str(r.schema)}.${normSig(`${str(r.name)}(${str(r.args)})`)}`, { owner: str(r.owner), seq: false }])),
  };
  const mism: MismatchedObject[] = []; let compared = 0;
  const keys = new Set([...states.keys(), ...groups.keys()]);
  for (const key of keys) {
    const [kind, schema, name] = key.split('|') as [AclKind, string, string];
    const label = kind === 'FUNCTION' ? `${schema}.${name}` : kind === 'REL' ? `${schema}.${name}` : name;
    const ex = kind === 'REL' ? existing.REL.get(`${schema}.${name}`) : kind === 'SCHEMA' ? existing.SCHEMA.get(name) : kind === 'FUNCTION' ? existing.FUNCTION.get(`${schema}.${name}`) : undefined;
    if (kind !== 'DATABASE' && !ex) { if (states.has(key)) { compared++; mism.push({ object: label, aspect: 'OBJECT_MISSING' }); } continue; }
    const exp = states.get(key) ?? canon(defaultState(kind, ex?.seq === true));
    const actual = groups.has(key) ? canon(groups.get(key)!.state) : canon(defaultState(kind, ex?.seq === true));
    compared++; if (exp !== actual) mism.push({ object: label, aspect: 'ACL' });
  }
  checks.push(compared === 0 ? makeCheck({ code: 'ACL_NOTHING_COMPARED', status: sourceAcl === 0 ? 'PASSED' : 'INCONCLUSIVE', message: sourceAcl === 0 ? 'No ACL in the backup and none in the restored database.' : 'The backup has ACL entries but none could be matched to an object.' })
    : makeCheck({ code: 'ACL_MATCH', status: verdict([], [], mism), message: `${compared} object ACL(s) compared (table/view/sequence, schema, function, database).`, expected: compared, actual: compared - mism.length, mismatched: mism }));
  const snapshot = i.roleSnapshot;
  if (!snapshot || snapshot.version !== 2 || !Array.isArray(snapshot.defaultPrivileges)) {
    checks.push(makeCheck({ code: 'ACL_DEFAULT_PRIVILEGES', status: 'INCONCLUSIVE', message: 'The backup lacks complete database-scoped source default-privilege catalog evidence (including grantor, grantee, privilege and grant option); exact fidelity cannot be established.', expected: null, actual: actualDefaultRows.length }));
  } else {
    const key = (x: { role: unknown; schema: unknown; objectType: unknown; grantor: unknown; grantee: unknown; privilege: unknown; grantable: unknown }) => JSON.stringify([x.role, x.schema ?? null, x.objectType, x.grantor, x.grantee, x.privilege, x.grantable]);
    const expectedDefaults = new Set(snapshot.defaultPrivileges.map((d) => key({ role:d.role, schema:d.schema, objectType:d.objectType, grantor:d.grantor, grantee:d.grantee, privilege:d.privilege, grantable:d.grantable })));
    const actualDefaults = new Set(actualDefaultRows.map((r) => key({ role:r.role, schema:r.schema, objectType:r.objtype, grantor:r.grantor, grantee:r.grantee, privilege:r.privilege, grantable:r.grantable })));
    const missing = [...expectedDefaults].filter((x) => !actualDefaults.has(x));
    const unexpected = [...actualDefaults].filter((x) => !expectedDefaults.has(x));
    const details = (xs: string[]) => xs.slice(0, 100).map((x) => { const [role, schema, objectType, grantor, grantee, privilege, grantable] = JSON.parse(x); return `${role}/${schema ?? '*'}/${objectType}: ${grantor} -> ${grantee} ${privilege}${grantable ? ' WITH GRANT OPTION' : ''}`; });
    checks.push(makeCheck({ code: 'ACL_DEFAULT_PRIVILEGES', status: verdict(missing, unexpected, []), message: `${expectedDefaults.size} source default-privilege grant row(s) compared with ${actualDefaults.size} restored catalog row(s), including grantor, grantee, object type, privilege and grant option.`, expected: expectedDefaults.size, actual: expectedDefaults.size - missing.length, missing: details(missing), unexpected: details(unexpected) }));
  }
  return makeSection(checks, summaries('ACL'));
}

export function compareAll(i: CompareInput): Record<SectionName, ValidationSection> {
  return { schema: compareSchema(i), roles: compareRoles(i), ownership: compareOwnership(i), acl: compareAcl(i), extensions: compareExtensions(i) };
}
