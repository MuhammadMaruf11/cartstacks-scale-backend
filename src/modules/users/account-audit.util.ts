/**
 * V1.1.0 Task 04 - pure builders for the account-management audit entries (AuditLogService.record input).
 * No Nest / Prisma imports.
 *
 * Rules
 *  - module is always 'accounts'; entityId is the affected user's id; actorId is ALWAYS the authenticated user
 *    (the controller passes @CurrentUser('id'); no DTO field can set it).
 *  - Only role / isActive / name are stored as values. Email, phone and address are PII: only the FIELD NAME is listed
 *    in `changedFields` (email additionally as a masked preview). Passwords, hashes and tokens are never read here.
 *  - An entry is built only for a change that really happened (null when nothing changed), so a no-op never creates a row.
 */
export const ACCOUNT_AUDIT_MODULE = 'accounts';

export const ACCOUNT_AUDIT_ACTIONS = {
  create: 'account.create',
  update: 'account.update',
  deactivate: 'account.deactivate',
  passwordChange: 'account.password_change',
  passwordChangeFailed: 'account.password_change_failed',
} as const;

export type AccountAuditEntry = {
  actorId: string | null;
  action: string;
  module: string;
  entityId: string | null;
  before?: unknown;
  after?: unknown;
};

export interface AccountSnapshot {
  id?: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  role?: string | null;
  isActive?: boolean | null;
}

const PII_FIELDS = ['email', 'phone', 'address'] as const;
const VALUE_FIELDS = ['name', 'role', 'isActive'] as const;

export function maskEmailForAudit(email: unknown): string | null {
  if (typeof email !== 'string' || !email.trim()) return null;
  const [local, domain] = email.trim().split('@');
  return domain ? `${local.slice(0, 1)}***@${domain}` : '***';
}

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

export function accountCreatedAudit(input: { actorId: string | null; user: AccountSnapshot & { id: string } }): AccountAuditEntry {
  return {
    actorId: input.actorId,
    action: ACCOUNT_AUDIT_ACTIONS.create,
    module: ACCOUNT_AUDIT_MODULE,
    entityId: input.user.id,
    after: { role: input.user.role ?? null, isActive: input.user.isActive ?? null, name: input.user.name ?? null, emailMasked: maskEmailForAudit(input.user.email) },
  };
}

/** null when no audited field changed. Reactivation is an update; deactivation has its own builder. */
export function accountUpdatedAudit(input: { actorId: string | null; before: AccountSnapshot; after: AccountSnapshot & { id: string } }): AccountAuditEntry | null {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const changedFields: string[] = [];
  for (const f of VALUE_FIELDS) {
    if (!same(input.before[f], input.after[f])) {
      before[f] = input.before[f] ?? null;
      after[f] = input.after[f] ?? null;
      changedFields.push(f);
    }
  }
  for (const f of PII_FIELDS) {
    if (!same(input.before[f], input.after[f])) {
      changedFields.push(f);
      if (f === 'email') {
        before.emailMasked = maskEmailForAudit(input.before.email);
        after.emailMasked = maskEmailForAudit(input.after.email);
      }
    }
  }
  if (changedFields.length === 0) return null;
  const deactivated = input.before.isActive === true && input.after.isActive === false;
  return {
    actorId: input.actorId,
    action: deactivated && changedFields.length === 1 ? ACCOUNT_AUDIT_ACTIONS.deactivate : ACCOUNT_AUDIT_ACTIONS.update,
    module: ACCOUNT_AUDIT_MODULE,
    entityId: input.after.id,
    before,
    after: { ...after, changedFields },
  };
}

/** DELETE /users/:id is a soft delete (isActive=false). null when the account was already inactive. */
export function accountDeactivatedAudit(input: { actorId: string | null; before: AccountSnapshot; after: AccountSnapshot & { id: string } }): AccountAuditEntry | null {
  if (input.before.isActive === false) return null;
  return {
    actorId: input.actorId,
    action: ACCOUNT_AUDIT_ACTIONS.deactivate,
    module: ACCOUNT_AUDIT_MODULE,
    entityId: input.after.id,
    before: { isActive: input.before.isActive ?? null, role: input.before.role ?? null },
    after: { isActive: false, role: input.after.role ?? null, changedFields: ['isActive'] },
  };
}

/** Records THAT the password changed (and that sessions were revoked), never any value. */
export function accountPasswordChangedAudit(input: { actorId: string | null; userId: string }): AccountAuditEntry {
  return {
    actorId: input.actorId,
    action: ACCOUNT_AUDIT_ACTIONS.passwordChange,
    module: ACCOUNT_AUDIT_MODULE,
    entityId: input.userId,
    after: { outcome: 'SUCCESS', sessionsRevoked: true },
  };
}

/** Only for an attempt that really failed the current-password check. */
export function accountPasswordChangeFailedAudit(input: { actorId: string | null; userId: string }): AccountAuditEntry {
  return {
    actorId: input.actorId,
    action: ACCOUNT_AUDIT_ACTIONS.passwordChangeFailed,
    module: ACCOUNT_AUDIT_MODULE,
    entityId: input.userId,
    after: { outcome: 'FAILED', reason: 'INVALID_CURRENT_PASSWORD' },
  };
}

/**
 * Best-effort write used by the account flows: the business operation has ALREADY succeeded/failed by the time this runs,
 * so an audit failure is logged (loudly) and swallowed - it can neither turn a success into a failure nor hide a failure.
 */
export async function recordAuditBestEffort(
  audit: { record(entry: AccountAuditEntry): Promise<unknown> } | null | undefined,
  entry: AccountAuditEntry | null,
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
