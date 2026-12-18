/**
 * PHASE 09CB — the background runner shared by CSV-archive and database-backup verification (pure Node, no Nest).
 *
 * `start()` is quick: it validates, takes the per-archive lock, writes a QUEUED run record and returns, so an HTTP request never waits
 * for a large archive. The real work runs afterwards under the lock with:
 *   - a heartbeat (run record + lock mtime) so a crashed process is recognised as stale and its run reported INTERRUPTED,
 *   - one overall deadline (timeoutMs) that aborts the engine via an AbortSignal (streams are destroyed, child processes killed),
 *   - a private temporary folder that is removed on every path (success, failure, timeout, shutdown),
 *   - a consistency guard: a result may only say VERIFIED when every check passed (assertConsistentResult).
 * An engine that throws, times out or cannot finish yields VERIFICATION_FAILED with a safe message: "could not be confirmed" is never
 * turned into success. A process shutdown yields INTERRUPTED instead (no verdict is invented and the earlier verdict is untouched).
 */
import { assertConsistentResult, buildResult, failureResult, redactSensitive } from './archive-verification';
import type { EngineOutcome, VerificationResult, VerificationTargetKind } from './archive-verification';
import { VerificationStoreError, isTerminal, newRunId, newRunRecord } from './verification-store';
import type { RunRecord, VerificationStore } from './verification-store';

export interface VerifyContext {
  runId: string;
  targetId: string;
  signal: AbortSignal;
  /** private temporary folder of this run; removed afterwards */
  workDir: string;
  now: () => Date;
  /** secrets / absolute paths the engine must never let into a message */
  addSecret: (s: string) => void;
}
export type VerifyFn = (ctx: VerifyContext) => Promise<EngineOutcome>;

export interface RunnerConfig { timeoutMs: number; staleAfterMs: number; heartbeatMs: number; maxConcurrent: number; abortGraceMs?: number }
export const DEFAULT_STALE_AFTER_MS = 2 * 60 * 1000;
export const DEFAULT_HEARTBEAT_MS = 10_000;

export type RunnerEventType = 'started' | 'completed' | 'failed' | 'interrupted';
export interface RunnerEvent { type: RunnerEventType; run: RunRecord; result: VerificationResult | null }

export class RunnerError extends Error {
  readonly kind: 'BUSY' | 'ALREADY_RUNNING';
  readonly existingRunId: string | null;
  constructor(kind: 'BUSY' | 'ALREADY_RUNNING', message: string, existingRunId: string | null = null) { super(message); this.kind = kind; this.existingRunId = existingRunId; this.name = 'RunnerError'; }
}

export interface RunnerDeps {
  kind: VerificationTargetKind;
  store: VerificationStore;
  cfg: RunnerConfig;
  now: () => Date;
  verify: (targetId: string) => VerifyFn;
  onEvent?: (e: RunnerEvent) => void | Promise<void>;
  /** how the background work is scheduled; tests replace it to control timing */
  schedule?: (fn: () => void) => void;
  log?: { warn: (m: string) => void; error: (m: string) => void };
}

interface Active { controller: AbortController; done: Promise<void> }

export class VerificationRunner {
  private readonly d: RunnerDeps;
  private readonly active = new Map<string, Active>();
  private starting = 0;
  constructor(deps: RunnerDeps) { this.d = deps; }

  get busy(): boolean { return this.active.size > 0 || this.starting > 0; }
  get activeRunIds(): string[] { return [...this.active.keys()]; }
  isActive = (runId: string): boolean => this.active.has(runId);

  /** Validates nothing about the target itself (the caller did); takes the lock and queues the run. Throws RunnerError / VerificationStoreError. */
  async start(targetId: string, requestedBy: string | null): Promise<RunRecord> {
    const d = this.d;
    if (this.active.size + this.starting >= Math.max(1, d.cfg.maxConcurrent)) throw new RunnerError('BUSY', 'The maximum number of verifications is already running. Try again when one has finished.');
    this.starting++;
    try {
      await d.store.ensure();
      await this.recover();
      const runId = newRunId(d.now());
      let lock: Awaited<ReturnType<VerificationStore['acquireLock']>>;
      try { lock = await d.store.acquireLock(targetId, runId, d.cfg.staleAfterMs, d.now()); } catch (e) {
        if (e instanceof VerificationStoreError && e.kind === 'LOCKED') throw new RunnerError('ALREADY_RUNNING', e.message, e.existingRunId);
        throw e;
      }
      let rec: RunRecord;
      try {
        rec = newRunRecord({ runId, kind: d.kind, targetId, requestedBy, now: d.now() });
        await d.store.createRun(rec);
      } catch (e) { await lock.release(); throw e; }
      const controller = new AbortController();
      const done = new Promise<void>((resolve) => {
        const go = () => { this.execute(rec, controller, lock).catch((err) => d.log?.error(`Verification run crashed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`)).finally(() => { this.active.delete(runId); resolve(); }); };
        (d.schedule ?? ((fn) => { setImmediate(fn); }))(go);
      });
      this.active.set(runId, { controller, done });
      await this.emit({ type: 'started', run: rec, result: null });
      return rec;
    } finally { this.starting--; }
  }

  /** Marks runs left over by a dead process INTERRUPTED (never touches a run that is active in this process). */
  async recover(): Promise<RunRecord[]> {
    const d = this.d;
    const out = await d.store.recoverStale(d.now(), d.cfg.staleAfterMs, this.isActive).catch(() => [] as RunRecord[]);
    for (const r of out) await this.emit({ type: 'interrupted', run: r, result: null });
    await d.store.sweepWork(this.isActive).catch(() => 0);
    return out;
  }

  /** Aborts every run in this process (shutdown). They finish as INTERRUPTED. */
  stop(): void { for (const a of this.active.values()) a.controller.abort('shutdown'); }
  async idle(): Promise<void> { await Promise.all([...this.active.values()].map((a) => a.done)); }

  private async emit(e: RunnerEvent): Promise<void> {
    try { await this.d.onEvent?.(e); } catch (err) { this.d.log?.warn(`Verification event handler failed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  private async execute(rec: RunRecord, controller: AbortController, lock: { touch: () => Promise<void>; release: () => Promise<void> }): Promise<void> {
    const d = this.d;
    const startedAt = d.now();
    const secrets: string[] = [];
    let timer: NodeJS.Timeout | null = null;
    let beat: NodeJS.Timeout | null = null;
    let finalRun: RunRecord | null = null;
    let finalResult: VerificationResult | null = null;
    let startFailed = false;
    try {
      let workDir = '';
      try {
        await d.store.updateRun(rec.runId, { status: 'RUNNING', startedAt: startedAt.toISOString(), heartbeatAt: startedAt.toISOString() });
        workDir = await d.store.makeWorkDir(rec.runId);
        secrets.push(workDir, d.store.root);
      } catch (e) {
        // nothing was examined, so no verdict is recorded: the run is reported INTERRUPTED and the archive keeps its earlier state
        d.log?.error(`Verification could not start: ${redactSensitive(e instanceof Error ? e.message : String(e))}`);
        finalRun = await d.store.updateRun(rec.runId, { status: 'INTERRUPTED', finishedAt: d.now().toISOString(), interruptedReason: 'Verification could not start because temporary storage is not available. The archive was not examined.' }).catch(() => null);
        startFailed = true;
      }
      if (!startFailed) {
        beat = setInterval(() => { void lock.touch(); void d.store.heartbeat(rec.runId, d.now()); }, Math.max(1000, d.cfg.heartbeatMs));
        beat.unref?.();
        timer = setTimeout(() => controller.abort('timeout'), d.cfg.timeoutMs); // not unref'd: the deadline must fire while the run is alive
        const aborted = new Promise<'aborted'>((resolve) => {
          const arm = () => { setTimeout(() => resolve('aborted'), d.cfg.abortGraceMs ?? 5000); };
          if (controller.signal.aborted) arm(); else controller.signal.addEventListener('abort', arm, { once: true });
        });
        const ctx: VerifyContext = { runId: rec.runId, targetId: rec.targetId, signal: controller.signal, workDir, now: d.now, addSecret: (s) => { if (s) secrets.push(s); } };
        let engine: EngineOutcome | null = null;
        let error: unknown = null;
        try { const r = await Promise.race([d.verify(rec.targetId)(ctx), aborted]); if (r !== 'aborted') engine = r; } catch (e) { error = e; }
        const reason = controller.signal.aborted ? String(controller.signal.reason ?? '') : '';
        const finishedAt = d.now();
        if (reason === 'shutdown' && !engine) {
          // honest: nothing was concluded
          finalRun = await d.store.updateRun(rec.runId, { status: 'INTERRUPTED', finishedAt: finishedAt.toISOString(), interruptedReason: 'The server was shutting down before this verification finished. No verdict was recorded.' }).catch(() => null);
        } else if (reason === 'timeout' && !engine) {
          finalResult = failureResult({ kind: d.kind, targetId: rec.targetId, runId: rec.runId, startedAt, finishedAt, code: 'VERIFICATION_TIMEOUT', message: `Verification did not finish within ${Math.max(1, Math.round(d.cfg.timeoutMs / 60000))} minute(s) and was stopped. The archive could not be confirmed.` });
        } else if (engine) {
          finalResult = buildResult({ kind: d.kind, targetId: rec.targetId, runId: rec.runId, startedAt, finishedAt, engine });
          try { assertConsistentResult(finalResult); } catch {
            finalResult = failureResult({ kind: d.kind, targetId: rec.targetId, runId: rec.runId, startedAt, finishedAt, code: 'INCONSISTENT_RESULT', message: 'The verification produced an inconsistent result and was not accepted. The archive could not be confirmed.' });
          }
        } else {
          d.log?.error(`Verification of ${rec.kind} failed unexpectedly: ${redactSensitive(error instanceof Error ? error.message : String(error), secrets)}`);
          finalResult = failureResult({ kind: d.kind, targetId: rec.targetId, runId: rec.runId, startedAt, finishedAt, code: 'VERIFICATION_ERROR', message: 'Verification could not be completed because of an internal error. The archive could not be confirmed.' });
        }
      }
      if (finalResult) {
        // the verdict first (so it is never lost), then the run record
        try { await d.store.recordResult(finalResult); } catch (e) {
          d.log?.error(`The verification result could not be stored: ${redactSensitive(e instanceof Error ? e.message : String(e))}`);
          finalResult = null; // the run stays unfinished and will be reported INTERRUPTED: no unrecorded verdict is claimed
        }
      }
      if (finalResult) {
        finalRun = await d.store.updateRun(rec.runId, { status: 'COMPLETED', finishedAt: finalResult.verifiedAt, outcome: finalResult.outcome, failureCode: finalResult.failureCode, failureMessage: finalResult.failureMessage, result: finalResult }).catch((e) => { d.log?.error(`The verification run record could not be finalised: ${redactSensitive(e instanceof Error ? e.message : String(e))}`); return null; });
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (beat) clearInterval(beat);
      await d.store.removeWorkDir(rec.runId);
      await lock.release();
    }
    if (finalRun && finalRun.status === 'INTERRUPTED') await this.emit({ type: 'interrupted', run: finalRun, result: null });
    else if (finalRun && isTerminal(finalRun.status) && finalResult) await this.emit({ type: finalResult.outcome === 'VERIFICATION_FAILED' ? 'failed' : 'completed', run: finalRun, result: finalResult });
  }
}
