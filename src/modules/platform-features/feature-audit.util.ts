/**
 * Pure builder for feature-configuration audit rows (AuditLogService.record input). No Nest / Prisma imports.
 * module 'platform_features'; entityId = the target ('module:<id>' | 'flag:<id>' | 'ui:<id>'). Only booleans are recorded, so
 * there is nothing to redact; the Task 04 redaction still runs on top. No-op changes produce no entries.
 */
import {
  FeatureConfig,
  FlagDefinition,
  ModuleDefinition,
  Registry,
} from './feature-registry';

export const FEATURE_AUDIT_MODULE = 'platform_features';
export const FEATURE_AUDIT_ACTIONS = {
  module: 'feature.module.update',
  flag: 'feature.flag.update',
  ui: 'feature.ui.update',
} as const;

export interface FeatureAuditEntry {
  actorId: string | null;
  action: string;
  module: string;
  entityId: string;
  before: { value: boolean; revision: number };
  after: { value: boolean; revision: number };
}

const modVal = (c: FeatureConfig, m: ModuleDefinition) =>
  c.modules[m.id]?.enabled ?? m.defaultEnabled;
const flagVal = (c: FeatureConfig, f: FlagDefinition) =>
  c.flags[f.id] ?? f.defaultValue;
const uiVal = (c: FeatureConfig, id: string) => c.ui[id]?.visible ?? true;

export function featureAuditEntries(
  actorId: string | null,
  before: FeatureConfig,
  after: FeatureConfig,
  reg: Registry,
): FeatureAuditEntry[] {
  const out: FeatureAuditEntry[] = [];
  const push = (action: string, entityId: string, b: boolean, a: boolean) => {
    if (b !== a)
      out.push({
        actorId,
        action,
        module: FEATURE_AUDIT_MODULE,
        entityId,
        before: { value: b, revision: before.revision },
        after: { value: a, revision: after.revision },
      });
  };
  for (const m of reg.modules) {
    push(
      FEATURE_AUDIT_ACTIONS.module,
      `module:${m.id}`,
      modVal(before, m),
      modVal(after, m),
    );
    push(
      FEATURE_AUDIT_ACTIONS.ui,
      `ui:${m.id}`,
      uiVal(before, m.id),
      uiVal(after, m.id),
    );
  }
  for (const f of reg.flags)
    push(
      FEATURE_AUDIT_ACTIONS.flag,
      `flag:${f.id}`,
      flagVal(before, f),
      flagVal(after, f),
    );
  return out;
}
