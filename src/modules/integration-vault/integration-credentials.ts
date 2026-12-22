/**
 * V1.1.0 Task 07 - which settings hold integration credentials, and the pure transforms between what the admin forms send /
 * expect (the existing settings contract) and what is stored (masked marker in site_settings + encrypted values in the vault).
 * No Nest / Prisma imports.
 *
 * Credential inventory (verified in the code base): only two site_settings keys carry integration credentials, and NO backend
 * code consumes them today (only the admin pages read / write them):
 *   payment_gateway    { gateways: [{ id, name, provider, status, mode, charge, apiKey, apiSecret }] }   -> gateways.<id>.apiKey / .apiSecret
 *   ecommerce_tracking { ..., fbAccessToken, ga4ApiSecret }                                                -> fbAccessToken / ga4ApiSecret
 * Everything else (public pixel ids, order / fee / refund settings, env secrets such as SMTP / JWT / Cloudinary / bKash /
 * SSLCommerz, runtime tokens) is NOT vault material.
 */
export const CREDENTIAL_MASK = '••••••••';
export const VAULT_KEY_PREFIX = '__vault__:';
export const vaultRowKey = (integration: string) => `${VAULT_KEY_PREFIX}${integration}`;
export const isReservedVaultKey = (key: unknown): boolean => typeof key === 'string' && key.startsWith(VAULT_KEY_PREFIX);

export interface CredentialSchema {
  integration: string;
  kind: 'flat' | 'list';
  fields: readonly string[];
  listField?: string;
  idField?: string;
}

export const CREDENTIAL_SCHEMAS: Readonly<Record<string, CredentialSchema>> = {
  payment_gateway: { integration: 'payment_gateway', kind: 'list', listField: 'gateways', idField: 'id', fields: ['apiKey', 'apiSecret'] },
  ecommerce_tracking: { integration: 'ecommerce_tracking', kind: 'flat', fields: ['fbAccessToken', 'ga4ApiSecret'] },
};
export const credentialSchemaFor = (settingKey: string): CredentialSchema | undefined =>
  Object.prototype.hasOwnProperty.call(CREDENTIAL_SCHEMAS, settingKey) ? CREDENTIAL_SCHEMAS[settingKey] : undefined;

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CREDENTIAL_LENGTH = 2048;

export class CredentialInputError extends Error {}

export function isCredentialFieldName(schema: CredentialSchema, name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (schema.kind === 'flat') return schema.fields.includes(name);
  const m = /^([A-Za-z]+)\.([A-Za-z0-9_-]{1,64})\.([A-Za-z]+)$/.exec(name);
  return !!m && m[1] === schema.listField && schema.fields.includes(m[3]);
}

const hasControlCharacter = (s: string): boolean => [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** A credential value: non-empty string, <= 2048 chars, no control characters. The message never echoes the value. */
export function validateCredentialValue(v: unknown): string {
  if (typeof v !== 'string') throw new CredentialInputError('A credential value must be a string.');
  const t = v.trim();
  if (t.length === 0 || t.length > MAX_CREDENTIAL_LENGTH || hasControlCharacter(t)) {
    throw new CredentialInputError('A credential value must be 1-2048 printable characters.');
  }
  return t;
}

const hasLegacyPlaintext = (v: unknown) => typeof v === 'string' && v.length > 0 && v !== CREDENTIAL_MASK;

/** Items of a `list` schema keyed by id string. */
function itemsById(schema: CredentialSchema, value: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const list = isPlain(value) ? value[schema.listField!] : undefined;
  if (Array.isArray(list)) for (const it of list) if (isPlain(it) && it[schema.idField!] !== undefined && it[schema.idField!] !== null) out.set(String(it[schema.idField!]), it);
  return out;
}

/** Names of credential fields still stored as PLAINTEXT in a settings row value (legacy, un-migrated). */
export function legacyPlaintextNames(schema: CredentialSchema, rowValue: unknown): string[] {
  const names: string[] = [];
  if (schema.kind === 'flat') {
    if (isPlain(rowValue)) for (const f of schema.fields) if (hasLegacyPlaintext(rowValue[f])) names.push(f);
  } else {
    for (const [id, it] of itemsById(schema, rowValue)) for (const f of schema.fields) if (hasLegacyPlaintext(it[f])) names.push(`${schema.listField}.${id}.${f}`);
  }
  return names;
}

/** Read view: every non-empty credential becomes the mask; empty / absent stay as they are. Returns a copy; never mutates. */
export function maskCredentialValue(schema: CredentialSchema, rowValue: unknown): unknown {
  if (!isPlain(rowValue)) return rowValue;
  const maskFields = (obj: Record<string, unknown>) => {
    const copy: Record<string, unknown> = { ...obj };
    for (const f of schema.fields) if (typeof copy[f] === 'string' && copy[f].length > 0) copy[f] = CREDENTIAL_MASK;
    return copy;
  };
  if (schema.kind === 'flat') return maskFields(rowValue);
  const list: unknown = rowValue[schema.listField!];
  return { ...rowValue, [schema.listField!]: Array.isArray(list) ? list.map((it: unknown) => (isPlain(it) ? maskFields(it) : it)) : list };
}

export interface WritePlan {
  /** what is stored in site_settings: credential fields hold the mask (vaulted) / the untouched legacy plaintext / nothing */
  storedValue: unknown;
  /** credential name -> new plaintext value (goes to the vault, encrypted) */
  set: Record<string, string>;
  /** credential names to delete from the vault */
  remove: string[];
}

/**
 * Translates what an admin form submits into a write plan. Per credential field:
 *   absent | the mask      -> keep what is stored (vault value, or the legacy plaintext that has not been migrated)
 *   '' | null              -> delete the credential
 *   any other string       -> new value (validated) -> vault
 * The row NEVER receives a new plaintext credential.
 *
 * EVERY way of destroying a stored credential (vaulted or legacy plaintext) is reported in `remove`, so the caller's Super
 * Admin check covers it: an emptied field, a list entry dropped from the list, or a value that replaces the whole object /
 * list. Vault values whose entry was never in the settings row (provisioned through the vault API) are not touched.
 */
export function planCredentialWrite(schema: CredentialSchema, incoming: unknown, existingRow: unknown, vaulted: ReadonlySet<string>): WritePlan {
  const set: Record<string, string> = {};
  const removed = new Set<string>();
  const removeStored = (name: string, existingVal: unknown) => {
    if (vaulted.has(name) || hasLegacyPlaintext(existingVal)) removed.add(name);
  };
  const existing = schema.kind === 'list' ? itemsById(schema, existingRow) : new Map<string, Record<string, unknown>>();
  const plan = (storedValue: unknown): WritePlan => ({ storedValue, set, remove: [...removed] });

  /** List entries that exist in the row but not in `keptIds` lose their credentials; so do legacy entries without an id. */
  const removeDroppedEntries = (keptIds: ReadonlySet<string>, storedList: unknown[]) => {
    for (const [id, it] of existing) if (!keptIds.has(id)) for (const f of schema.fields) removeStored(`${schema.listField}.${id}.${f}`, it[f]);
    const rows = isPlain(existingRow) ? existingRow[schema.listField!] : undefined;
    if (!Array.isArray(rows)) return;
    for (const it of rows) {
      if (!isPlain(it) || (it[schema.idField!] !== undefined && it[schema.idField!] !== null)) continue;
      for (const f of schema.fields) {
        if (hasLegacyPlaintext(it[f]) && !storedList.some((s) => isPlain(s) && s[f] === it[f])) removed.add(`${schema.listField}.(no id).${f}`);
      }
    }
  };
  /** The submitted value replaces the whole object / list: every credential it held is destroyed. */
  const removeEverything = () => {
    if (schema.kind === 'list') return removeDroppedEntries(new Set(), []);
    for (const f of schema.fields) removeStored(f, isPlain(existingRow) ? existingRow[f] : undefined);
  };

  if (!isPlain(incoming)) {
    removeEverything();
    return plan(incoming);
  }

  const resolveField = (name: string, raw: unknown, existingItem: Record<string, unknown> | undefined, field: string): { keep: boolean; stored?: unknown } => {
    const existingVal = existingItem?.[field];
    const preserve = () => (vaulted.has(name) ? { keep: true, stored: CREDENTIAL_MASK } : hasLegacyPlaintext(existingVal) ? { keep: true, stored: existingVal } : { keep: false });
    if (raw === undefined || raw === CREDENTIAL_MASK) return preserve();
    if (raw === '' || raw === null) { removeStored(name, existingVal); return { keep: false }; }
    set[name] = validateCredentialValue(raw);
    return { keep: true, stored: CREDENTIAL_MASK };
  };

  if (schema.kind === 'flat') {
    const stored: Record<string, unknown> = { ...incoming };
    for (const f of schema.fields) {
      const r = resolveField(f, incoming[f], isPlain(existingRow) ? existingRow : undefined, f);
      if (r.keep) stored[f] = r.stored; else delete stored[f];
    }
    return plan(stored);
  }

  const list = incoming[schema.listField!];
  if (!Array.isArray(list)) {
    removeEverything();
    return plan(incoming);
  }
  const storedList = list.map((it: unknown) => {
    if (!isPlain(it)) return it;
    const copy: Record<string, unknown> = { ...it };
    const id = it[schema.idField!] as string | number | null | undefined;
    for (const f of schema.fields) {
      if (id === undefined || id === null || !ID_PATTERN.test(String(id))) {
        // no usable id: a credential cannot be bound to a vault field. Only complain if the entry actually carries one.
        const before = id === undefined || id === null ? undefined : existing.get(String(id))?.[f];
        const unchanged = it[f] === undefined || it[f] === CREDENTIAL_MASK;
        // an older entry whose id cannot be bound to a vault field keeps its legacy value when the form re-submits the mask
        if (unchanged && hasLegacyPlaintext(before)) { copy[f] = before; continue; }
        if (hasLegacyPlaintext(it[f])) throw new CredentialInputError('A gateway entry needs a valid id to store credentials.');
        if (hasLegacyPlaintext(before)) removed.add(`${schema.listField}.${String(id)}.${f}`);
        delete copy[f];
        continue;
      }
      const name = `${schema.listField}.${String(id)}.${f}`;
      const r = resolveField(name, it[f], existing.get(String(id)), f);
      if (r.keep) copy[f] = r.stored; else delete copy[f];
    }
    return copy;
  });
  const keptIds = new Set<string>();
  for (const it of list) if (isPlain(it) && it[schema.idField!] !== undefined && it[schema.idField!] !== null) keptIds.add(String(it[schema.idField!]));
  removeDroppedEntries(keptIds, storedList);
  return plan({ ...incoming, [schema.listField!]: storedList });
}

/** Server-side resolution: legacy plaintext (not yet migrated) overlaid by vault values. Never exposed through an API. */
export function resolveCredentialMap(schema: CredentialSchema, rowValue: unknown, vaultValues: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (schema.kind === 'flat') {
    if (isPlain(rowValue)) for (const f of schema.fields) if (hasLegacyPlaintext(rowValue[f])) out[f] = rowValue[f] as string;
  } else {
    for (const [id, it] of itemsById(schema, rowValue)) for (const f of schema.fields) if (hasLegacyPlaintext(it[f])) out[`${schema.listField}.${id}.${f}`] = it[f] as string;
  }
  return { ...out, ...vaultValues };
}

/** Mirrors a vault change into the settings row's markers (mask when set, field removed when deleted). Pure. */
export function markRowValue(schema: CredentialSchema, rowValue: unknown, changes: Record<string, string | null>): { value: unknown; changed: boolean } {
  if (!isPlain(rowValue)) return { value: rowValue, changed: false };
  let changed = false;
  const apply = (target: Record<string, unknown>, field: string, v: string | null) => {
    if (v === null) { if (field in target) { delete target[field]; changed = true; } }
    else if (target[field] !== CREDENTIAL_MASK) { target[field] = CREDENTIAL_MASK; changed = true; }
  };
  if (schema.kind === 'flat') {
    const copy = { ...rowValue };
    for (const [name, v] of Object.entries(changes)) apply(copy, name, v);
    return { value: copy, changed };
  }
  const list = rowValue[schema.listField!];
  if (!Array.isArray(list)) return { value: rowValue, changed: false };
  const items: unknown[] = list.map((it: unknown) => (isPlain(it) ? { ...it } : it));
  for (const [name, v] of Object.entries(changes)) {
    const [, id, field] = name.split('.');
    const target = items.find((it) => isPlain(it) && String(it[schema.idField!] as string | number) === id);
    if (isPlain(target)) apply(target, field, v);
  }
  return { value: { ...rowValue, [schema.listField!]: items }, changed };
}
