/**
 * V1.1.0 Task 06 - pure builder for settings audit rows (AuditLogService.record input). No Nest / Prisma imports.
 *
 *  - actorId is the authenticated user (controller: @CurrentUser('id')); module 'settings'; entityId = the setting key.
 *  - Values are stored ONLY for registry keys flagged auditValues (small, non-secret business settings). For every other key -
 *    and always for sensitive / unknown keys - only the changed top-level FIELD NAMES are stored, so a credential in
 *    payment_gateway / ecommerce_tracking / custom_script can never reach audit_logs. (Task 04 redaction still runs on top.)
 *  - An update that changes nothing builds no entry (no duplicate / noise rows). Autosaved drafts are not audited.
 */
import { settingMeta } from './settings-registry';

export const SETTING_AUDIT_MODULE = 'settings';
export const SETTING_AUDIT_ACTIONS = { create: 'setting.create', update: 'setting.update', delete: 'setting.delete' } as const;

export type SettingAuditEntry = {
  actorId: string | null;
  action: string;
  module: string;
  entityId: string | null;
  before?: unknown;
  after?: unknown;
};

const MAX_FIELD_NAMES = 50;
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Deterministic JSON (sorted keys) so key order never produces a fake "change". */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (isPlain(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

export function changedFieldNames(before: unknown, after: unknown): string[] {
  const b = isPlain(before) ? before : {};
  const a = isPlain(after) ? after : {};
  return [...new Set([...Object.keys(b), ...Object.keys(a)])]
    .filter((k) => stableStringify(b[k]) !== stableStringify(a[k]))
    .sort()
    .slice(0, MAX_FIELD_NAMES);
}

export function settingAuditEntry(input: {
  actorId: string | null;
  key: string;
  /** stored value before the write; `undefined` = the key did not exist (or was not read) */
  before: unknown;
  /** value after the write; `undefined` = the key was deleted */
  after: unknown;
  /** true when `before` is known to be absent, false when it is known to exist; undefined = unknown */
  existed?: boolean;
}): SettingAuditEntry | null {
  const meta = settingMeta(input.key);
  if (meta.audit === false) return null;
  const deleted = input.after === undefined;
  const existed = input.existed ?? input.before !== undefined;
  if (!deleted && existed && input.before !== undefined && stableStringify(input.before) === stableStringify(input.after)) return null; // no-op
  const action = deleted ? SETTING_AUDIT_ACTIONS.delete : existed ? SETTING_AUDIT_ACTIONS.update : SETTING_AUDIT_ACTIONS.create;
  const withValues = meta.auditValues === true && !meta.sensitive;
  const entry: SettingAuditEntry = { actorId: input.actorId, action, module: SETTING_AUDIT_MODULE, entityId: input.key };
  if (withValues) {
    if (input.before !== undefined) entry.before = input.before;
    if (!deleted) entry.after = input.after;
  } else {
    const fields = changedFieldNames(input.before, deleted ? undefined : input.after);
    if (input.before !== undefined || deleted) entry.before = { existed: true };
    if (!deleted) entry.after = { changedFields: fields, group: meta.group, valueRecorded: false };
    else entry.after = { deleted: true, valueRecorded: false };
  }
  return entry;
}

/** Best-effort: the write has already succeeded; an audit failure is reported through `onError` and never thrown. */
export async function recordSettingAuditBestEffort(
  audit: { record(entry: SettingAuditEntry): Promise<unknown> } | null | undefined,
  entry: SettingAuditEntry | null,
  onError: (message: string, err: unknown) => void,
): Promise<boolean> {
  if (!audit || !entry) return false;
  try {
    await audit.record(entry);
    return true;
  } catch (err) {
    onError(`audit write failed for ${entry.action} (${entry.module}/${entry.entityId ?? '-'})`, err);
    return false;
  }
}
