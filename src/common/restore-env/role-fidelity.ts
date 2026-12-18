/** Password-free snapshot of PostgreSQL global role metadata used only by 09DB restore rehearsals. */
export interface RoleFacts {
  name: string;
  superuser: boolean;
  inherit: boolean;
  createRole: boolean;
  createDb: boolean;
  login: boolean;
  replication: boolean;
  bypassRls: boolean;
  connectionLimit: number;
  validUntil: string | null;
}
export interface MembershipFacts { role: string; member: string; grantor: string; admin: boolean; inherit: boolean; set: boolean }
export interface DefaultPrivilegeFact { role: string; schema: string | null; objectType: 'r' | 'S' | 'f' | 'T' | 'n'; grantor: string; grantee: string; privilege: string; grantable: boolean }
export interface RoleSnapshot { version: 1 | 2; database?: string; roles: RoleFacts[]; memberships: MembershipFacts[]; defaultPrivileges?: DefaultPrivilegeFact[] }

/** A PostgreSQL role/member pair may have multiple grantors on PG16+. Fidelity requires an exact set. */
export function membershipRowsMatchExactly(expected: readonly MembershipFacts[], rows: readonly (readonly string[])[]): boolean {
  const key = (v: any) => [v?.grantor, v?.admin, v?.inherit, v?.set].join('\0');
  const wanted = expected.map(key).sort();
  const actual: string[] = [];
  for (const row of rows) {
    if (typeof row?.[0] !== 'string') return false;
    try {
      const v = JSON.parse(row[0]);
      if (typeof v?.grantor !== 'string' || ![v.admin, v.inherit, v.set].every((b: unknown) => typeof b === 'boolean')) return false;
      actual.push(key(v));
    } catch { return false; }
  }
  actual.sort();
  return JSON.stringify(actual) === JSON.stringify(wanted);
}

/** Bounded, credential-free catalog evidence for an exact membership mismatch. */
export function describeMembershipRows(rows: readonly (readonly string[])[]): string {
  const values = rows.slice(0, 8).map(([raw]) => {
    try {
      const v = JSON.parse(raw);
      return typeof v?.grantor === 'string'
        ? `${v.grantor} (ADMIN=${String(v.admin)}, INHERIT=${String(v.inherit)}, SET=${String(v.set)})`
        : '<unreadable catalog row>';
    } catch { return '<unreadable catalog row>'; }
  });
  if (!values.length) return '<none>';
  if (rows.length > 8) values.push(`<${rows.length - 8} additional row(s)>`);
  return values.join('; ');
}

const ident = /^[^\u0000-\u001F\u007F]{1,63}$/u;
const bool = (v: unknown): v is boolean => typeof v === 'boolean';

/** Strictly validates role metadata returned by the source catalog query or read from a backup manifest. */
export function parseRoleSnapshot(value: unknown): RoleSnapshot | null {
  if (!value || typeof value !== 'object' || ![1, 2].includes((value as any).version) || !Array.isArray((value as any).roles) || !Array.isArray((value as any).memberships)) return null;
  if ((value as any).version === 2 && (!Array.isArray((value as any).defaultPrivileges) || typeof (value as any).database !== 'string' || !ident.test((value as any).database))) return null;
  const roles: RoleFacts[] = [];
  const seen = new Set<string>();
  for (const r of (value as any).roles) {
    if (!r || typeof r !== 'object' || typeof r.name !== 'string' || !ident.test(r.name) || seen.has(r.name)
      || !['superuser','inherit','createRole','createDb','login','replication','bypassRls'].every((k) => bool(r[k]))
      || !Number.isInteger(r.connectionLimit) || r.connectionLimit < -1 || (r.validUntil !== null && typeof r.validUntil !== 'string')) return null;
    seen.add(r.name);
    roles.push({ name: r.name, superuser:r.superuser, inherit:r.inherit, createRole:r.createRole, createDb:r.createDb, login:r.login, replication:r.replication, bypassRls:r.bypassRls, connectionLimit:r.connectionLimit, validUntil:r.validUntil });
  }
  if (seen.has('PUBLIC')) return null; // PUBLIC is a pseudo-grantee, never a PostgreSQL role.
  const memberships: MembershipFacts[] = [];
  const links = new Set<string>();
  for (const m of (value as any).memberships) {
    if (!m || typeof m !== 'object' || ![m.role,m.member,m.grantor].every((n) => typeof n === 'string' && ident.test(n)) || ![m.admin,m.inherit,m.set].every(bool)
      || !seen.has(m.role) || !seen.has(m.member) || !seen.has(m.grantor)) return null;
    const key = `${m.role}\0${m.member}\0${m.grantor}`;
    if (links.has(key)) return null;
    links.add(key);
    memberships.push({ role:m.role, member:m.member, grantor:m.grantor, admin:m.admin, inherit:m.inherit, set:m.set });
  }
  roles.sort((a,b) => a.name.localeCompare(b.name));
  memberships.sort((a,b) => `${a.role}\0${a.member}\0${a.grantor}`.localeCompare(`${b.role}\0${b.member}\0${b.grantor}`));
  if ((value as any).version === 1) return { version:1, roles, memberships };
  const defaults: DefaultPrivilegeFact[] = [];
  const defaultKeys = new Set<string>();
  for (const d of (value as any).defaultPrivileges) {
    if (!d || typeof d !== 'object' || typeof d.role !== 'string' || !ident.test(d.role) || !seen.has(d.role)
      || (d.schema !== null && (typeof d.schema !== 'string' || !ident.test(d.schema)))
      || !['r','S','f','T','n'].includes(d.objectType) || typeof d.grantor !== 'string' || !ident.test(d.grantor) || !seen.has(d.grantor)
      || !(d.grantee === 'PUBLIC' || (typeof d.grantee === 'string' && ident.test(d.grantee) && seen.has(d.grantee)))
      || typeof d.privilege !== 'string' || !/^[A-Z_]{2,24}$/.test(d.privilege) || !bool(d.grantable)) return null;
    const key = `${d.role}\0${d.schema ?? ''}\0${d.objectType}\0${d.grantor}\0${d.grantee}\0${d.privilege}\0${d.grantable}`;
    if (defaultKeys.has(key)) return null;
    defaultKeys.add(key); defaults.push({ role:d.role, schema:d.schema, objectType:d.objectType, grantor:d.grantor, grantee:d.grantee, privilege:d.privilege, grantable:d.grantable });
  }
  defaults.sort((a,b) => `${a.role}\0${a.schema ?? ''}\0${a.objectType}\0${a.grantor}\0${a.grantee}\0${a.privilege}\0${a.grantable}`.localeCompare(`${b.role}\0${b.schema ?? ''}\0${b.objectType}\0${b.grantor}\0${b.grantee}\0${b.privilege}\0${b.grantable}`));
  return { version:2, database:(value as any).database, roles, memberships, defaultPrivileges:defaults };
}

export const ROLE_SNAPSHOT_SQL = `SELECT jsonb_build_object(
 'version', 2,
 'database', current_database(),
 'roles', COALESCE((SELECT jsonb_agg(jsonb_build_object(
   'name', r.rolname, 'superuser', r.rolsuper, 'inherit', r.rolinherit, 'createRole', r.rolcreaterole,
   'createDb', r.rolcreatedb, 'login', r.rolcanlogin, 'replication', r.rolreplication, 'bypassRls', r.rolbypassrls,
   'connectionLimit', r.rolconnlimit, 'validUntil', CASE WHEN r.rolvaliduntil IS NULL THEN NULL ELSE to_char(r.rolvaliduntil AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') END) ORDER BY r.rolname) FROM pg_roles r), '[]'::jsonb),
 'memberships', COALESCE((SELECT jsonb_agg(jsonb_build_object(
   'role', granted.rolname, 'member', member.rolname, 'grantor', grantor.rolname,
   'admin', m.admin_option, 'inherit', COALESCE((to_jsonb(m)->>'inherit_option')::boolean, true),
   'set', COALESCE((to_jsonb(m)->>'set_option')::boolean, true)) ORDER BY granted.rolname, member.rolname, grantor.rolname)
   FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid JOIN pg_roles member ON member.oid=m.member JOIN pg_roles grantor ON grantor.oid=m.grantor), '[]'::jsonb),
 'defaultPrivileges', COALESCE((SELECT jsonb_agg(jsonb_build_object(
   'role', owner.rolname, 'schema', ns.nspname, 'objectType', d.defaclobjtype, 'grantor', grantor.rolname,
   'grantee', CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE grantee.rolname END, 'privilege', x.privilege_type, 'grantable', x.is_grantable)
   ORDER BY owner.rolname, ns.nspname, d.defaclobjtype, grantor.rolname, grantee.rolname, x.privilege_type, x.is_grantable)
   FROM pg_default_acl d JOIN pg_roles owner ON owner.oid=d.defaclrole LEFT JOIN pg_namespace ns ON ns.oid=NULLIF(d.defaclnamespace,0::oid)
   CROSS JOIN LATERAL aclexplode(d.defaclacl) x JOIN pg_roles grantor ON grantor.oid=x.grantor LEFT JOIN pg_roles grantee ON grantee.oid=x.grantee), '[]'::jsonb)
)::text AS snapshot`;
