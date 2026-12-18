/**
 * PHASE 09DBD — the derived, conservative recovery-readiness report of ONE restore run. Pure: it only reads the immutable records.
 *
 * Rules (never relaxed by any caller):
 *   - every item below is ESSENTIAL; a FAILED essential item => RECOVERY_NOT_READY;
 *   - otherwise anything that is not PASSED (INCONCLUSIVE, NOT_AVAILABLE, SKIPPED, a missing record) => RECOVERY_INCONCLUSIVE ("not proven ready");
 *   - RECOVERY_READY only when EVERY essential item PASSED;
 *   - a successful application boot never overrides a data-integrity, migration-history, structural or restore-execution problem;
 *   - 09DBB ownership / ACL / roles stay essential: under `--no-owner --no-acl` they can only be INCONCLUSIVE, so such a restore can never be ready;
 *   - the 09DBA COMPLETED outcome keeps its historical meaning ("pg_restore exited 0") and is one essential item, nothing more.
 */
import { SECTION_NAMES } from '../validation/db-validate.types';
import { DATA_SECTION_NAMES } from '../validation/data/db-data.types';
import type { ValidationRecord } from '../validation/db-validate.types';
import type { DataValidationRecord } from '../validation/data/db-data.types';
import type { RestoreRunRecord } from '../db-restore.types';
import { COMPAT_SECTION_NAMES } from './compat.types';
import type { CompatRecord, IsolationEntry } from './compat.types';

export const READINESS_VERSION = 1;
export type Classification = 'RECOVERY_READY' | 'RECOVERY_NOT_READY' | 'RECOVERY_INCONCLUSIVE';
export type ItemStatus = 'PASSED' | 'FAILED' | 'INCONCLUSIVE' | 'NOT_AVAILABLE' | 'MISSING';
export interface EssentialItem { id: string; stage: 'RESTORE_EXECUTION' | 'STRUCTURAL_09DBB' | 'DATA_09DBC' | 'APPLICATION_09DBD'; status: ItemStatus; essential: true; reason: string }

const ST = (s: string): ItemStatus => (s === 'PASSED' || s === 'FAILED' || s === 'INCONCLUSIVE' || s === 'NOT_AVAILABLE' ? s : 'INCONCLUSIVE');

export interface ReadinessInput { run: RestoreRunRecord; structural: ValidationRecord | null; data: DataValidationRecord | null; compat: CompatRecord | null }

export function computeRecoveryReadiness(x: ReadinessInput, at: string) {
  const items: EssentialItem[] = []; const add = (id: string, stage: EssentialItem['stage'], status: ItemStatus, reason: string) => items.push({ id, stage, status, essential: true, reason });
  const { run, structural, data, compat } = x;

  // 1. restore execution (historical meaning unchanged: pg_restore exited 0 into the scratch database)
  add('RESTORE_EXECUTION', 'RESTORE_EXECUTION', run.executionOutcome === 'COMPLETED' ? 'PASSED' : run.executionOutcome === 'FAILED' ? 'FAILED' : 'INCONCLUSIVE',
    run.executionOutcome === 'COMPLETED' ? 'pg_restore exited normally (an execution result only).' : run.executionOutcome === 'FAILED' ? `The restore failed (${run.failureCode ?? 'unknown'}).` : 'The restore did not finish (interrupted or still running).');
  // 2. structural (09DBB). Restore-option evidence is authoritative here: even a malformed,
  // stale, or over-optimistic validation record cannot turn intentionally skipped source role,
  // owner, or ACL restoration into recovery proof.
  const restoreArgs = run.restoreOptions?.args;
  const restoreOptionsKnown = Array.isArray(restoreArgs);
  const rolesNotRestored = !restoreOptionsKnown || restoreArgs.includes('--no-owner') || restoreArgs.includes('--no-acl');
  const ownersNotRestored = !restoreOptionsKnown || restoreArgs.includes('--no-owner');
  const aclNotRestored = !restoreOptionsKnown || restoreArgs.includes('--no-acl');
  const evidenceStatus = (name: string, section: ValidationRecord['sections'][typeof SECTION_NAMES[number]] | undefined): ItemStatus => {
    if (!section || !Array.isArray(section.checks)) return 'INCONCLUSIVE';
    const checks = section.checks;
    const required: Record<string, string[][]> = {
      roles: [['ROLE_ATTRIBUTES'], ['ROLE_MEMBERSHIPS']],
      ownership: [['OWNERSHIP_MATCH', 'OWNERSHIP_NOTHING_COMPARED']],
      acl: [['ACL_MATCH', 'ACL_NOTHING_COMPARED'], ['ACL_DEFAULT_PRIVILEGES']],
    };
    for (const alternatives of required[name] ?? []) {
      const found = checks.filter((c) => alternatives.includes(c.code));
      if (!found.length) return 'INCONCLUSIVE'; // missing essential evidence never inherits a section-level PASSED
      if (found.some((c) => c.status !== 'PASSED')) return found.some((c) => c.status === 'FAILED') ? 'FAILED' : 'INCONCLUSIVE';
    }
    if (section.status === 'FAILED' || checks.some((c) => c.status === 'FAILED')) return 'FAILED';
    if (section.status !== 'PASSED' || checks.some((c) => c.status === 'INCONCLUSIVE' || c.status === 'NOT_AVAILABLE')) return 'INCONCLUSIVE';
    return 'PASSED';
  };
  for (const n of SECTION_NAMES) {
    const deliberatelySkipped = n === 'roles' ? rolesNotRestored : n === 'ownership' ? ownersNotRestored : n === 'acl' ? aclNotRestored : false;
    const derivedStatus = structural ? evidenceStatus(n, structural.sections[n]) : 'MISSING';
    const status = deliberatelySkipped ? 'INCONCLUSIVE' : derivedStatus;
    const reason = !structural ? 'No structural validation was recorded.' : deliberatelySkipped
      ? `The restore options do not prove ${n} fidelity; this essential check remains INCONCLUSIVE.`
      : structural.sections[n].summary;
    add(`STRUCTURAL.${n}`, 'STRUCTURAL_09DBB', status, reason);
  }
  // 3. data (09DBC)
  for (const n of DATA_SECTION_NAMES) add(`DATA.${n}`, 'DATA_09DBC', data ? ST(data.sections[n].status) : 'MISSING', data ? data.sections[n].summary : 'No data validation was recorded.');
  // 4. application (09DBD)
  for (const n of COMPAT_SECTION_NAMES) add(`APPLICATION.${n}`, 'APPLICATION_09DBD', compat ? ST(compat.sections[n].status) : 'MISSING', compat ? compat.sections[n].summary : 'No application-compatibility validation was recorded.');
  add('APPLICATION.processExitedNormally', 'APPLICATION_09DBD', compat ? (compat.process.exitedNormally ? 'PASSED' : compat.process.spawned ? 'INCONCLUSIVE' : 'NOT_AVAILABLE') : 'MISSING', compat ? (compat.process.exitedNormally ? 'The application process exited normally.' : 'The application process did not exit normally or was not started.') : 'No record.');
  add('APPLICATION.readOnlyEnforced', 'APPLICATION_09DBD', compat ? (compat.database.readOnlyEnforcement === 'SERVER_VERIFIED' ? 'PASSED' : 'INCONCLUSIVE') : 'MISSING', compat ? 'Read-only on the server was ' + (compat.database.readOnlyEnforcement === 'SERVER_VERIFIED' ? 'verified from inside the application connection.' : 'not verified.') : 'No record.');
  add('APPLICATION.networkIsolation', 'APPLICATION_09DBD', compat ? (compat.database.networkIsolation === 'ENFORCED' ? 'PASSED' : 'INCONCLUSIVE') : 'MISSING', compat ? 'OS-level child network isolation was ' + (compat.database.networkIsolation === 'ENFORCED' ? 'enforced and inspected.' : 'not established.') : 'No record.');
  add('APPLICATION.readOnlyReset', 'APPLICATION_09DBD', compat ? (compat.database.readOnlyReset === 'RESET' ? 'PASSED' : compat.database.readOnlyReset === 'FAILED' ? 'FAILED' : 'INCONCLUSIVE') : 'MISSING', compat ? 'Scratch database read-only default reset was ' + compat.database.readOnlyReset.toLowerCase() + '.' : 'No record.');
  add('APPLICATION.networkCleanup', 'APPLICATION_09DBD', compat ? (compat.database.networkCleanup === 'CLEANED' ? 'PASSED' : compat.database.networkCleanup === 'FAILED' ? 'FAILED' : 'INCONCLUSIVE') : 'MISSING', compat ? 'Firewall rule cleanup was ' + compat.database.networkCleanup.toLowerCase() + '.' : 'No record.');
  add('APPLICATION.workDirectoryCleanup', 'APPLICATION_09DBD', compat ? (compat.database.workDirectoryCleanup === 'CLEANED' ? 'PASSED' : compat.database.workDirectoryCleanup === 'FAILED' ? 'FAILED' : 'INCONCLUSIVE') : 'MISSING', compat ? 'Temporary work directory cleanup was ' + compat.database.workDirectoryCleanup.toLowerCase() + '.' : 'No record.');
  add('APPLICATION.databaseUnchanged', 'APPLICATION_09DBD', compat ? (compat.database.unchanged === 'UNCHANGED' ? 'PASSED' : compat.database.unchanged === 'CHANGED' ? 'FAILED' : 'INCONCLUSIVE') : 'MISSING', compat ? `The scratch database was ${compat.database.unchanged.toLowerCase()} by the application run.` : 'No record.');

  const failed = items.filter((i) => i.status === 'FAILED'); const notProven = items.filter((i) => i.status !== 'PASSED' && i.status !== 'FAILED');
  const classification: Classification = failed.length ? 'RECOVERY_NOT_READY' : notProven.length ? 'RECOVERY_INCONCLUSIVE' : 'RECOVERY_READY';
  const reasons = [...failed.map((i) => `${i.id}: FAILED — ${i.reason}`), ...notProven.map((i) => `${i.id}: ${i.status} — ${i.reason}`)];

  const limitations: string[] = [];
  const opts = run.restoreOptions;
  if (!opts || opts.args.includes('--no-owner') || opts.args.includes('--no-acl')) limitations.push('The restore used --no-owner --no-acl: object ownership and privileges were not restored, so 09DBB can only report them INCONCLUSIVE. Under the current restore options a restore can therefore never be classified RECOVERY_READY.');
  if (structural?.overall === 'INCONCLUSIVE') limitations.push('09DBB structural validation is INCONCLUSIVE (kept visible, never rounded up).');
  if (data && data.skipped.length) limitations.push(`09DBC skipped ${data.skipped.length} check(s) (kept visible).`);
  if (compat) limitations.push(...compat.limitations);
  limitations.push('A passing application check is not a statement of production compatibility: external integrations were disabled and are not proven.');

  const sumCounts = () => {
    const c = { passed: 0, failed: 0, skipped: 0, inconclusive: 0, notAvailable: 0 };
    const bump = (s: string) => { if (s === 'PASSED') c.passed++; else if (s === 'FAILED') c.failed++; else if (s === 'SKIPPED') c.skipped++; else if (s === 'NOT_AVAILABLE') c.notAvailable++; else if (s !== 'INFO') c.inconclusive++; };
    if (structural) for (const n of SECTION_NAMES) for (const k of structural.sections[n].checks) bump(k.status);
    if (data) for (const n of DATA_SECTION_NAMES) for (const k of data.sections[n].checks) bump(k.status);
    if (compat) for (const n of COMPAT_SECTION_NAMES) for (const t of compat.sections[n].tests) bump(t.status);
    return c;
  };
  const iso: IsolationEntry[] = compat?.isolation ?? [];
  return {
    reportVersion: READINESS_VERSION, phase: '09DBD' as const, runId: run.runId, backupId: run.backupId, generatedAt: at,
    classification, recoveryReady: classification === 'RECOVERY_READY',
    backup: { backupId: run.backupId, checksumSha256: run.verification?.checksumSha256 ?? null, archiveBytes: run.verification?.archiveBytes ?? null },
    restoreExecution: { status: run.status, executionOutcome: run.executionOutcome, stage: run.stage, exitCode: run.execution?.exitCode ?? null, durationMs: run.execution?.durationMs ?? null, failureCode: run.failureCode, note: 'COMPLETED means only that pg_restore exited 0 (09DBA).' },
    validations: {
      structural: { id: structural?.validationId ?? null, overall: structural?.overall ?? null, sections: structural ? Object.fromEntries(SECTION_NAMES.map((n) => [n, structural.sections[n].status])) : null },
      data: { id: data?.dataValidationId ?? null, overall: data?.overall ?? null, sections: data ? Object.fromEntries(DATA_SECTION_NAMES.map((n) => [n, data.sections[n].status])) : null },
      application: { id: compat?.compatId ?? null, overall: compat?.overall ?? null, sections: compat ? Object.fromEntries(COMPAT_SECTION_NAMES.map((n) => [n, compat.sections[n].status])) : null, bootstrapMethod: compat?.bootstrapMethod ?? null },
    },
    essentialChecks: items, counts: sumCounts(), reasons, limitations: [...new Set(limitations)],
    externalDependencies: iso, productionCompatibilityClaimed: false as const,
    note: 'Restore-validation evidence only. RECOVERY_READY requires every essential item to have PASSED; anything failed, inconclusive, skipped, unavailable or missing prevents it.',
  };
}
export type RecoveryReport = ReturnType<typeof computeRecoveryReadiness>;
export const readinessSummary = (r: RecoveryReport) => ({ classification: r.classification, recoveryReady: r.recoveryReady, essentialPassed: r.essentialChecks.filter((i) => i.status === 'PASSED').length, essentialTotal: r.essentialChecks.length, firstReason: r.reasons[0] ?? null });
