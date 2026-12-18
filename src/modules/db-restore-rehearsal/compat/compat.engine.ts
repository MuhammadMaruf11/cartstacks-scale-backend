/**
 * PHASE 09DBD — one application-compatibility validation of a restored scratch database (parent side).
 *
 *   prove the target  ->  fingerprint BEFORE (per-table insert/update/delete counters, one read-only SELECT)  ->  database-level read-only default
 *   (through the 09DA harness)  ->  spawn the isolated child (`spawn`, `shell:false`, fresh environment, empty working directory, result channel on fd 3)
 *   ->  strict protocol parsing  ->  child exit / timeout / kill  ->  fingerprint AFTER  ->  remove the read-only default  ->  one immutable record.
 *
 * The target is re-proven before EVERY database operation (`DataInspector`). Nothing is concluded from silence: a planned test that did not report is
 * INCONCLUSIVE, a child that did not exit normally can never give PASSED, and a changed fingerprint is FAILED whatever the tests said.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { RestoreDatabase } from '../../../common/restore-env';
import type { RestoreEnvironment } from '../db-restore.environment';
import { ValidationStore } from '../validation/db-validate.store';
import { DataValidationStore } from '../validation/data/db-data.store';
import { DataInspector, InspectionStopped, ValidationRefused } from '../validation/data/db-data.inspector';
import { redactSensitive } from '../../../common/integrity/archive-verification';
import { CompatStore } from './compat.store';
import { LineSplitter, STATIC_TESTS, parseChildLine } from './compat.protocol';
import { CompatConfigError, buildCompatChildEnv } from './compat.config';
import { CompatNetworkIsolationError, createCompatNetworkBoundary, reserveLoopbackPort } from './compat.network';
import type { NetworkBoundary } from './compat.network';
import { COMPAT_CONTRACT_VERSION, COMPAT_NOTE, COMPAT_PHASE, COMPAT_SECTION_NAMES, compatIdOf, makeSection, makeTest, notAvailableSection, overallOfCompat, safeText } from './compat.types';
import type { CompatRecord, CompatSection, CompatSectionName, CompatTest, DatabaseFacts, IsolationEntry, ProcessFacts, SectionStatus, ValidationTrigger } from './compat.types';

export type CompatSpawn = (file: string, args: string[], opts: SpawnOptions) => ChildProcess;
export const FINGERPRINT_SQL = "SELECT s.schemaname || '.' || s.relname || ':' || s.n_tup_ins || ':' || s.n_tup_upd || ':' || s.n_tup_del FROM pg_stat_user_tables s ORDER BY 1 LIMIT 3000";
const FINGERPRINT_LIMIT = 3000;

export interface CompatEngineDeps {
  store: CompatStore; structuralStore: ValidationStore; dataStore: DataValidationStore;
  /** absolute path of the compiled child entry, or null when it does not exist (ts-node / test runs) */
  childEntry: () => string | null;
  nodePath?: string; now?: () => Date; spawnFn?: CompatSpawn; baseEnv?: NodeJS.ProcessEnv;
  /** upper bound of the whole child run (default min(RESTORE_TEST_TIMEOUT_MS, 5 min)) */
  timeoutMs?: number; timeoutFloorMs?: number; killGraceMs?: number; statsSettleMs?: number; statementTimeoutMs?: number; maxStderrBytes?: number;
  makeWorkDir?: () => Promise<string>; removeWorkDir?: (d: string) => Promise<void>; rnd?: (n: number) => Buffer;
  createNetworkBoundary?: typeof createCompatNetworkBoundary; reserveApiPort?: typeof reserveLoopbackPort;
}
export interface CompatRunInput { runId: string; backupId: string; trigger: ValidationTrigger; requestedBy: string | null; env: RestoreEnvironment; handle: RestoreDatabase; signal?: AbortSignal }

const NA = 'Not run; this is NOT a pass.';
const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());
const noProcess = (over: Partial<ProcessFacts> = {}): ProcessFacts => ({ spawned: false, exitCode: null, signal: null, exitedNormally: false, timedOut: false, killed: false, aborted: false, durationMs: null, protocolErrors: 0, stderrBytes: 0, ...over });
const noDb = (over: Partial<DatabaseFacts> = {}): DatabaseFacts => ({ networkIsolation: 'NOT_ATTEMPTED', networkEvidence: '', networkCleanup: 'NOT_APPLICABLE', workDirectoryCleanup: 'NOT_APPLICABLE', readOnlyEnforcement: 'NOT_ATTEMPTED', unchanged: 'INCONCLUSIVE', fingerprintTables: null, changedTables: [], readOnlyReset: 'NOT_APPLICABLE', ...over });

interface Fingerprint { digest: string; rows: Map<string, string>; truncated: boolean }

export class RestoreCompatEngine {
  private readonly now: () => Date;
  private readonly d: CompatEngineDeps;
  constructor(d: CompatEngineDeps) { this.d = d; this.now = d.now ?? (() => new Date()); }

  private async prerequisites(runId: string, backupId: string) {
    let s: { id: string | null; overall: SectionStatus | null } = { id: null, overall: null }; let dd: { id: string | null; overall: SectionStatus | null } = { id: null, overall: null };
    try { const r = (await this.d.structuralStore.latest(runId)).record; if (r && r.backupId === backupId) s = { id: r.validationId, overall: r.overall }; } catch { /* recorded as absent */ }
    try { const r = (await this.d.dataStore.latest(runId)).record; if (r && r.backupId === backupId) dd = { id: r.dataValidationId, overall: r.overall }; } catch { /* recorded as absent */ }
    return { s, d: dd };
  }

  async validate(i: CompatRunInput): Promise<CompatRecord> {
    const started = this.now(); const attempt = await this.d.store.nextAttempt(i.runId); const pre = await this.prerequisites(i.runId, i.backupId);
    const x = await this.execute(i).catch((): Outcome => outcomeNone('COMPAT_INTERNAL_ERROR', 'The compatibility validation failed because of an internal error. Nothing was concluded.'));
    const finished = this.now(); const at = finished.toISOString();
    const sections = Object.fromEntries(COMPAT_SECTION_NAMES.map((n) => [n, x.sections[n] ?? notAvailableSection(x.failureCode ?? 'NOT_RUN', 'This part did not run.', at)])) as Record<CompatSectionName, CompatSection>;
    const overall = overallOfCompat(sections, x.process, x.database);
    const rec: CompatRecord = {
      contractVersion: COMPAT_CONTRACT_VERSION, phase: COMPAT_PHASE, compatId: compatIdOf(i.runId, attempt), attempt, runId: i.runId, backupId: i.backupId,
      structuralValidationId: pre.s.id, structuralOverall: pre.s.overall, dataValidationId: pre.d.id, dataOverall: pre.d.overall, trigger: i.trigger, requestedBy: i.requestedBy,
      startedAt: started.toISOString(), finishedAt: at, durationMs: Math.max(0, finished.getTime() - started.getTime()), overall, fullyValidated: overall === 'PASSED',
      bootstrapMethod: x.process.spawned ? 'NESTJS_APP_MODULE_CHILD_PROCESS' : 'NONE', process: x.process, database: x.database, sections, isolation: x.isolation, limitations: x.limitations.slice(0, 20),
      productionCompatibilityClaimed: false, failureCode: x.failureCode, failureMessage: x.failureMessage === null ? null : safeText(x.failureMessage), note: COMPAT_NOTE,
    };
    await this.d.store.write(rec);
    return rec;
  }

  private async fingerprint(ins: DataInspector): Promise<Fingerprint | null> {
    try {
      const rows = await ins.query(FINGERPRINT_SQL); const map = new Map<string, string>();
      for (const r of rows) { const v = r[0] ?? ''; const k = v.split(':').slice(0, -3).join(':'); map.set(k, v.slice(k.length)); }
      return { digest: createHash('sha256').update([...map.entries()].map(([k, v]) => k + v).join('\n')).digest('hex'), rows: map, truncated: rows.length >= FINGERPRINT_LIMIT };
    } catch (e) { if (e instanceof ValidationRefused || e instanceof InspectionStopped) throw e; return null; }
  }

  private async execute(i: CompatRunInput): Promise<Outcome> {
    const port = i.env.inspection; const at0 = this.now().toISOString();
    if (!port || typeof port.setScratchReadOnly !== 'function') return outcomeNone('INSPECTION_UNAVAILABLE', 'The restore environment offers no way to enforce read-only on the scratch database, so the application was NOT started.');
    const entry = this.d.childEntry();
    if (!entry) return outcomeNone('CHILD_ENTRY_UNAVAILABLE', 'The compiled compatibility entry point does not exist in this build (run from the built application), so the application was NOT started.');
    const timeoutMs = Math.max(this.d.timeoutFloorMs ?? 10_000, this.d.timeoutMs ?? Math.min(i.env.config.timeoutMs, 5 * 60_000)); const deadlineAt = Date.now() + timeoutMs + 30_000;
    const ins = new DataInspector(port, i.handle, { signal: i.signal, deadlineAt, statementTimeoutMs: Math.max(500, this.d.statementTimeoutMs ?? 30_000) });
    try { await ins.prove(); } catch (e) { return outcomeNone(e instanceof ValidationRefused ? e.code : 'TARGET_REFUSED', 'The scratch database could not be proven to be disposable. The application was NOT started.'); }

    let before: Fingerprint | null = null;
    try { before = await this.fingerprint(ins); } catch (e) { return outcomeNone(e instanceof ValidationRefused ? e.code : 'TARGET_REFUSED', 'The scratch database could not be proven to be disposable. The application was NOT started.'); }

    // Build and inspect the OS boundary before making any scratch-database configuration change.
    let workDir = ''; let boundary: NetworkBoundary | null = null; let apiPort = 0;
    let workDirectoryCleanup: DatabaseFacts['workDirectoryCleanup'] = 'NOT_APPLICABLE';
    try {
      workDir = await (this.d.makeWorkDir ?? (() => fs.mkdtemp(join(tmpdir(), 'bk-compat-'))))();
      await fs.chmod(workDir, 0o711);
      const childTmp = join(workDir, 'tmp'); await fs.mkdir(childTmp, { mode: 0o1777 }); await fs.chmod(childTmp, 0o1777);
      apiPort = await (this.d.reserveApiPort ?? reserveLoopbackPort)();
      const libpq = i.env.harness.libpqEnvFor(i.handle);
      boundary = await (this.d.createNetworkBoundary ?? createCompatNetworkBoundary)({ host: libpq.PGHOST, port: libpq.PGPORT, apiPort });
    } catch {
      if (workDir) workDirectoryCleanup = await (this.d.removeWorkDir ?? ((d) => fs.rm(d, { recursive: true, force: true })))(workDir).then(() => 'CLEANED' as const, () => 'FAILED' as const);
      const o = outcomeNone('NETWORK_ISOLATION_UNAVAILABLE', 'The OS-level network boundary could not be proven; the application was NOT started and no database setting was changed.');
      o.database = noDb({ networkIsolation: 'NOT_ENFORCED', workDirectoryCleanup, fingerprintTables: before?.rows.size ?? null });
      return o;
    }

    // server-side read-only for every NEW connection of the application
    let enforced = false;
    try { await ins.prove(); await port.setScratchReadOnly(i.handle, true); enforced = true; } catch { enforced = false; }
    if (!enforced) {
      const o = outcomeNone('READ_ONLY_NOT_ENFORCEABLE', 'Read-only could not be enforced on the server for the scratch database, so the application was NOT started (it cannot be safely isolated from writes).');
      const cleanupIns = new DataInspector(port, i.handle, { deadlineAt: Date.now() + 30_000, statementTimeoutMs: Math.max(500, this.d.statementTimeoutMs ?? 30_000) });
      try { await cleanupIns.prove(); await port.setScratchReadOnly(i.handle, false); o.database.readOnlyReset = 'RESET'; } catch { o.database.readOnlyReset = 'FAILED'; }
      o.database.networkIsolation = 'ENFORCED';
      o.database.networkEvidence = boundary!.evidence;
      o.database.networkCleanup = await boundary!.cleanup().then((ok) => ok ? 'CLEANED' as const : 'FAILED' as const, () => 'FAILED' as const);
      o.database.workDirectoryCleanup = await (this.d.removeWorkDir ?? ((d) => fs.rm(d, { recursive: true, force: true })))(workDir).then(() => 'CLEANED' as const, () => 'FAILED' as const);
      o.database.readOnlyEnforcement = 'NOT_ENFORCED'; o.database.fingerprintTables = before?.rows.size ?? null;
      if (o.database.readOnlyReset === 'FAILED') { o.failureCode = 'READ_ONLY_RESET_FAILED'; o.failureMessage = 'The scratch database read-only setting could not be reset.'; }
      if (o.database.networkCleanup === 'FAILED') { o.failureCode = 'NETWORK_CLEANUP_FAILED'; o.failureMessage = 'The temporary OS firewall rule could not be removed; it remains fail-closed for its temporary process identity.'; }
      if (o.database.workDirectoryCleanup === 'FAILED') { o.failureCode = 'WORK_DIRECTORY_CLEANUP_FAILED'; o.failureMessage = 'The compatibility temporary directory could not be removed.'; }
      return o;
    }

    let result: Outcome;
    try {
      result = await this.runChild(i, entry, workDir, timeoutMs, at0, boundary!, apiPort);
    } catch (e) {
      result = outcomeNone(e instanceof CompatConfigError ? e.code : e instanceof CompatNetworkIsolationError ? e.code : 'CHILD_NOT_STARTED', e instanceof CompatConfigError ? 'The isolated environment could not be built safely; the application was NOT started.' : e instanceof CompatNetworkIsolationError ? 'The OS-level network boundary could not be proven; the application was NOT started.' : 'The compatibility process could not be started.');
    }

    // the database must be proven unchanged by an independent read after the process is gone
    await sleep(this.d.statsSettleMs ?? 1500);
    let after: Fingerprint | null = null; let afterStop: string | null = null;
    try { after = await this.fingerprint(ins); } catch (e) { afterStop = e instanceof ValidationRefused ? e.code : 'VALIDATION_STOPPED'; }
    const db: DatabaseFacts = { networkIsolation: 'ENFORCED', networkEvidence: boundary!.evidence, networkCleanup: 'NOT_APPLICABLE', workDirectoryCleanup: 'NOT_APPLICABLE', readOnlyEnforcement: result.database.readOnlyEnforcement === 'NOT_ATTEMPTED' ? 'NOT_ENFORCED' : result.database.readOnlyEnforcement, unchanged: 'INCONCLUSIVE', fingerprintTables: before?.rows.size ?? null, changedTables: [], readOnlyReset: 'NOT_APPLICABLE' };
    if (before && after && !before.truncated && !after.truncated) {
      const changed: string[] = []; for (const k of new Set([...before.rows.keys(), ...after.rows.keys()])) if (before.rows.get(k) !== after.rows.get(k)) changed.push(k);
      db.unchanged = changed.length === 0 ? 'UNCHANGED' : 'CHANGED'; db.changedTables = changed.slice(0, 20).map((c) => safeText(c, [], 100));
    }
    if (afterStop) result.limitations.push(`The after-run database check was stopped (${afterStop}).`);
    // Cleanup must remain possible after a caller abort or child timeout; it still re-proves the exact harness-owned target,
    // but deliberately does not inherit the already-aborted operation signal/deadline.
    const cleanupIns = new DataInspector(port, i.handle, { deadlineAt: Date.now() + 30_000, statementTimeoutMs: Math.max(500, this.d.statementTimeoutMs ?? 30_000) });
    try { await cleanupIns.prove(); await port.setScratchReadOnly(i.handle, false); db.readOnlyReset = 'RESET'; } catch { db.readOnlyReset = 'FAILED'; result.failureCode = 'READ_ONLY_RESET_FAILED'; result.failureMessage = 'The scratch database read-only setting could not be reset.'; result.limitations.push('The database-level read-only default could not be removed from the scratch database again (it is disposable).'); }
    db.networkCleanup = await boundary!.cleanup().then((ok) => ok ? 'CLEANED' as const : 'FAILED' as const, () => 'FAILED' as const);
    if (db.networkCleanup === 'FAILED') { result.failureCode = 'NETWORK_CLEANUP_FAILED'; result.failureMessage = 'The temporary OS firewall rule could not be removed; it remains fail-closed for its temporary process identity.'; }
    workDirectoryCleanup = await (this.d.removeWorkDir ?? ((d) => fs.rm(d, { recursive: true, force: true })))(workDir).then(() => 'CLEANED' as const, () => 'FAILED' as const);
    db.workDirectoryCleanup = workDirectoryCleanup;
    if (workDirectoryCleanup === 'FAILED') { result.failureCode = 'WORK_DIRECTORY_CLEANUP_FAILED'; result.failureMessage = 'The compatibility temporary directory could not be removed.'; }
    result.database = db;
    if (db.unchanged === 'CHANGED') { result.failureCode = 'DATABASE_CHANGED'; result.failureMessage = 'The row-change counters of the scratch database differ after the application ran: something wrote to it.'; }
    else if (db.unchanged === 'INCONCLUSIVE') result.limitations.push('The before/after database fingerprint could not be compared, so "the database remained unchanged" is not proven.');
    return result;
  }

  private async runChild(i: CompatRunInput, entry: string, workDir: string, timeoutMs: number, at0: string, boundary: NetworkBoundary, apiPort: number): Promise<Outcome> {
    const libpq = i.env.harness.libpqEnvFor(i.handle);
    const childTmp = join(workDir, 'tmp');
    const child = buildCompatChildEnv({ libpq, scratchName: i.handle.name, basePath: this.d.baseEnv?.PATH ?? process.env.PATH ?? '/usr/bin:/bin', workDir: childTmp, apiPort, deadlineMs: Math.max(5000, timeoutMs - 2000), rnd: this.d.rnd });
    const secrets = [...child.secrets, ...i.env.config.secrets, workDir, entry];
    const spawnFn: CompatSpawn = this.d.spawnFn ?? ((f, a, o) => spawn(f, a, o));
    const t0 = Date.now(); const tests = new Map<string, { section: CompatSectionName; test: CompatTest }>(); const planned = new Map<CompatSectionName, Set<string>>();
    let isolation: IsolationEntry[] = []; const limitations: string[] = []; let hello = false; let done: boolean | null = null; let protocolErrors = 0; let stderrBytes = 0;
    const proc: ProcessFacts = noProcess({ spawned: true });
    for (const n of COMPAT_SECTION_NAMES) planned.set(n, new Set(STATIC_TESTS[n]));

    const onLine = (l: string) => {
      const m = parseChildLine(l, secrets); if (!m) { protocolErrors++; return; }
      if (m.t === 'hello') hello = true; else if (m.t === 'done') done = m.ok;
      else if (m.t === 'plan') { const s = planned.get(m.section)!; for (const id of m.ids) s.add(id); }
      else if (m.t === 'isolation') isolation = m.entries; else if (m.t === 'limitation') { if (limitations.length < 10) limitations.push(m.text); }
      else if (m.t === 'test') { const k = `${m.section}/${m.test.id}`; if (!tests.has(k) && tests.size < 600) tests.set(k, { section: m.section, test: m.test }); }
    };
    const splitter = new LineSplitter();
    const cp = spawnFn(boundary.command, [...boundary.args, this.d.nodePath ?? process.execPath, entry], { env: child.env, cwd: workDir, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
    cp.stderr?.on('data', (b: Buffer) => { stderrBytes += b.length; }); // counted, never kept: it may carry SQL parameters
    (cp.stdio as unknown as Array<NodeJS.ReadableStream | null>)[3]?.on('data', (b: Buffer) => splitter.push(b, onLine));

    let timedOut = false; let killed = false; let aborted = false;
    const exit = await new Promise<{ code: number | null; signal: string | null; spawnError: boolean }>((resolve) => {
      let settled = false; const fin = (v: { code: number | null; signal: string | null; spawnError: boolean }) => { if (!settled) { settled = true; clearTimeout(timer); i.signal?.removeEventListener('abort', onAbort); resolve(v); } };
      const grace = this.d.killGraceMs ?? 3000;
      const stop = () => { try { cp.kill('SIGTERM'); } catch { /* gone */ } const k = setTimeout(() => { try { killed = true; cp.kill('SIGKILL'); } catch { /* gone */ } }, grace); k.unref?.(); cp.once('close', () => clearTimeout(k)); };
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      const onAbort = () => { aborted = true; stop(); };
      if (i.signal?.aborted) onAbort(); else i.signal?.addEventListener('abort', onAbort, { once: true });
      cp.once('error', () => fin({ code: null, signal: null, spawnError: true }));
      cp.once('close', (code, signal) => fin({ code, signal, spawnError: false }));
    });
    const tail = (splitter as unknown as { buf: string }).buf; if (tail) onLine(tail);
    Object.assign(proc, { exitCode: exit.code, signal: exit.signal, timedOut, killed, aborted, durationMs: Date.now() - t0, protocolErrors: protocolErrors + (splitter.overflow ? 1 : 0), stderrBytes });
    proc.exitedNormally = !exit.spawnError && exit.code === 0 && exit.signal === null && !timedOut && !killed && !aborted && done === true && hello;

    // assemble the sections: reported tests, plus INCONCLUSIVE for every planned test that never reported
    const at = this.now().toISOString(); const sections = {} as Record<CompatSectionName, CompatSection>;
    const why = exit.spawnError ? 'CHILD_NOT_STARTED' : timedOut ? 'CHILD_TIMEOUT' : aborted ? 'CHILD_ABORTED' : exit.code === 3 ? 'CHILD_REFUSED_ENVIRONMENT' : exit.code !== 0 ? 'CHILD_EXIT_NONZERO' : done === null ? 'CHILD_NO_RESULT' : 'NOT_REPORTED';
    for (const n of COMPAT_SECTION_NAMES) {
      const list = [...tests.values()].filter((t) => t.section === n).map((t) => t.test);
      for (const id of planned.get(n)!) if (!list.some((t) => t.id === id)) list.push(makeTest({ id, code: why, status: 'INCONCLUSIVE', expected: 'the test reports a result', actual: 'no result reported', startedAt: at, endedAt: at, message: 'The test did not report (the application process stopped or did not get that far). It is not a pass.' }));
      sections[n] = list.length ? makeSection(list, SUMMARIES) : notAvailableSection(why, 'Nothing was reported.', at);
    }
    const ro = tests.get('applicationBootstrap/BOOT_READ_ONLY_VERIFIED')?.test.status === 'PASSED';
    const out: Outcome = { sections, process: proc, database: noDb({ readOnlyEnforcement: ro ? 'SERVER_VERIFIED' : 'NOT_ENFORCED' }), isolation, limitations, failureCode: null, failureMessage: null };
    if (!proc.exitedNormally) { out.failureCode = why; out.failureMessage = exit.spawnError ? 'The compatibility process could not be started.' : timedOut ? 'The compatibility process exceeded its time limit and was terminated.' : aborted ? 'The server was shutting down; the compatibility process was terminated.' : `The compatibility process did not finish normally (${why}).`; }
    void at0;
    return out;
  }
}

const SUMMARIES: Record<SectionStatus, string> = { PASSED: 'Every test passed.', FAILED: 'At least one test failed.', INCONCLUSIVE: 'Not every test passed: a skipped, missing or inconclusive test is NOT a pass.', NOT_AVAILABLE: NA };

interface Outcome { sections: Partial<Record<CompatSectionName, CompatSection>>; process: ProcessFacts; database: DatabaseFacts; isolation: IsolationEntry[]; limitations: string[]; failureCode: string | null; failureMessage: string | null }
function outcomeNone(code: string, message: string): Outcome {
  return { sections: {}, process: noProcess(), database: noDb(), isolation: [], limitations: ['No application process was started, so nothing about the application is concluded.'], failureCode: code, failureMessage: message };
}
void redactSensitive;
