/**
 * PHASE 09DBA — the only place a restore starts a child process: `pg_restore <fixed argv>` (see db-restore.args.ts).
 *
 *   - spawn(file, argv[], { shell: false }) — no shell, nothing is ever interpolated into a command string.
 *   - the environment is the one built by buildRestoreChildEnv (harness-issued libpq variables only); the password is only there.
 *   - stdin is closed. stdout is counted and discarded (with -d, pg_restore writes nothing useful to it). stderr keeps a bounded tail.
 *   - one deadline and one AbortSignal. On either, the child gets SIGTERM, then SIGKILL after a grace period. A timeout, an abort, a signal
 *     or a spawn error is reported as such — never as an exit 0.
 *   - the result carries the RAW stderr tail for in-memory classification only; the caller sanitises it before anything is stored or shown.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { SpawnFn } from '../db-backup/db-backup.verify-exec';

export type { SpawnFn };
const STDERR_TAIL_BYTES = 32 * 1024;

export interface PgRestoreRunOptions {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  /** stdout + stderr bytes after which the process is stopped */
  maxOutputBytes: number;
}
export interface PgRestoreRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** stopped because the AbortSignal fired (shutdown) */
  aborted: boolean;
  outputLimit: boolean;
  spawnError: { code: string | null } | null;
  /** RAW bounded tail of stderr — never store or return this; sanitise first */
  stderrTail: string;
  outputBytes: number;
  durationMs: number;
}

/** Runs pg_restore to completion. Never rejects: every outcome is described in the result. Never retries. */
export function runPgRestore(o: PgRestoreRunOptions, spawnFn: SpawnFn = spawn as unknown as SpawnFn, clock: () => number = Date.now): Promise<PgRestoreRunResult> {
  return new Promise((resolve) => {
    const t0 = clock();
    const res: PgRestoreRunResult = { exitCode: null, signal: null, timedOut: false, aborted: false, outputLimit: false, spawnError: null, stderrTail: '', outputBytes: 0, durationMs: 0 };
    let child: ChildProcess;
    try { child = spawnFn(o.file, o.args, { shell: false, env: o.env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e: any) {
      res.spawnError = { code: typeof e?.code === 'string' ? e.code : 'SPAWN_FAILED' }; res.durationMs = Math.max(0, clock() - t0); resolve(res); return;
    }
    let tail = ''; let settled = false; let killed = false;
    const kill = () => {
      if (killed) return; killed = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      const k = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, o.killGraceMs ?? 3000);
      k.unref?.();
    };
    const finish = () => {
      if (settled) return; settled = true;
      clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort);
      res.stderrTail = tail; res.durationMs = Math.max(0, clock() - t0);
      resolve(res);
    };
    const timer = setTimeout(() => { res.timedOut = true; kill(); }, o.timeoutMs);
    const onAbort = () => { res.aborted = true; kill(); };
    if (o.signal) { if (o.signal.aborted) onAbort(); else o.signal.addEventListener('abort', onAbort, { once: true }); }
    const count = (n: number) => { res.outputBytes += n; if (res.outputBytes > o.maxOutputBytes && !res.outputLimit) { res.outputLimit = true; kill(); } };
    child.stdout?.on('data', (d: Buffer | string) => count(typeof d === 'string' ? Buffer.byteLength(d) : d.length));
    child.stderr?.on('data', (d: Buffer | string) => { count(typeof d === 'string' ? Buffer.byteLength(d) : d.length); tail = (tail + String(d)).slice(-STDERR_TAIL_BYTES); });
    child.on('error', (e: NodeJS.ErrnoException) => { res.spawnError = { code: typeof e?.code === 'string' ? e.code : 'SPAWN_FAILED' }; finish(); });
    const onDone = (code: number | null, sig: NodeJS.Signals | null) => { res.exitCode = code; res.signal = sig; finish(); };
    // a killed process settles on 'exit': an orphaned grandchild could keep the pipes open and delay 'close'
    child.on('exit', (code, sig) => { if (killed) { child.stdout?.destroy(); child.stderr?.destroy(); onDone(code, sig); } });
    child.on('close', (code, sig) => onDone(code, sig));
  });
}
