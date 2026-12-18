/**
 * PHASE 09B — the only place that starts a child process.
 *
 * pg_dump is started with spawn(file, argv[], { shell: false }): there is no shell, so nothing in argv or the environment can
 * be interpreted as a command. Its output goes straight to the file given with --file (never through Node memory); stdout is
 * ignored and stderr is kept only as a small bounded tail for classification.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { DbBackupError, classifyFailure, safeDiagnostic, parseToolVersion } from './db-backup.util';

const STDERR_TAIL_BYTES = 16 * 1024;

export interface RunResult { exitCode: number }
export interface RunOptions {
  file: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
  secrets: string[];
  /** called with the child so the service can stop it on shutdown */
  onChild?: (c: ChildProcess | null) => void;
  killGraceMs?: number;
}

export type SpawnFn = (file: string, args: string[], opts: { shell: false; env: Record<string, string>; stdio: ['ignore', 'ignore', 'pipe'] | ['ignore', 'pipe', 'pipe']; windowsHide: true }) => ChildProcess;

/** Runs pg_dump to completion. Resolves on exit code 0; otherwise rejects with a classified, redacted DbBackupError. */
export function runPgDump(o: RunOptions, spawnFn: SpawnFn = spawn as unknown as SpawnFn): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnFn(o.file, o.args, { shell: false, env: o.env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e: any) {
      const c = classifyFailure(String(e?.message ?? ''), e?.code);
      reject(new DbBackupError(c.code, c.message));
      return;
    }
    o.onChild?.(child);
    let tail = '';
    let settled = false;
    let timedOut = false;
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); o.onChild?.(null); fn(); };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      const k = setTimeout(() => child.kill('SIGKILL'), o.killGraceMs ?? 5000);
      k.unref?.();
    }, o.timeoutMs);
    timer.unref?.();

    child.stderr?.on('data', (d: Buffer | string) => { tail = (tail + String(d)).slice(-STDERR_TAIL_BYTES); });
    child.on('error', (e: NodeJS.ErrnoException) => finish(() => {
      const c = classifyFailure(String(e?.message ?? ''), e?.code);
      const err = new DbBackupError(c.code, c.message);
      (err as any).diagnostic = safeDiagnostic(String(e?.message ?? ''), o.secrets);
      reject(err);
    }));
    const onDone = (code: number | null, signal: NodeJS.Signals | null) => finish(() => {
      if (timedOut) {
        const err = new DbBackupError('TIMEOUT', `pg_dump did not finish within ${Math.round(o.timeoutMs / 60000)} minute(s) and was stopped. Nothing was stored as a backup. Raise DB_BACKUP_TIMEOUT_MS for a very large database and retry.`);
        (err as any).diagnostic = safeDiagnostic(tail, o.secrets);
        reject(err); return;
      }
      if (code === 0) { resolve({ exitCode: 0 }); return; }
      if (signal) {
        const err = new DbBackupError('INTERRUPTED', 'pg_dump was stopped before it finished (the server may be shutting down). Nothing was stored as a backup.');
        (err as any).diagnostic = safeDiagnostic(tail, o.secrets);
        reject(err); return;
      }
      const c = classifyFailure(tail);
      const err = new DbBackupError(c.code, c.message);
      (err as any).diagnostic = safeDiagnostic(tail, o.secrets);
      reject(err);
    });
    // Normal exits wait for 'close' so the whole stderr tail is captured. A killed process (timeout / signal) settles on 'exit': a
    // wrapper script's orphaned child could otherwise keep the stderr pipe open and delay the verdict until it ends by itself.
    child.on('exit', (code, signal) => { if (timedOut || signal) { child.stderr?.destroy(); onDone(code, signal); } });
    child.on('close', (code, signal) => onDone(code, signal));
  });
}

/** `pg_dump --version` with a minimal environment. Rejects with TOOL_MISSING when the binary cannot be started. */
export function probePgDump(file: string, env: Record<string, string>, timeoutMs = 10_000, spawnFn: SpawnFn = spawn as unknown as SpawnFn): Promise<{ major: number; text: string; raw: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try { child = spawnFn(file, ['--version'], { shell: false, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e: any) {
      const c = classifyFailure(String(e?.message ?? ''), e?.code); reject(new DbBackupError(c.code, c.message)); return;
    }
    let out = '';
    let settled = false;
    const done = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(t); fn(); };
    const t = setTimeout(() => { child.kill('SIGKILL'); done(() => reject(new DbBackupError('TOOL_MISSING', 'pg_dump --version did not respond.'))); }, timeoutMs);
    t.unref?.();
    child.stdout?.on('data', (d: Buffer | string) => { out = (out + String(d)).slice(0, 2000); });
    child.on('error', (e: NodeJS.ErrnoException) => done(() => { const c = classifyFailure(String(e?.message ?? ''), e?.code); reject(new DbBackupError(c.code, c.message)); }));
    child.on('close', (code) => done(() => {
      const v = parseToolVersion(out);
      if (code === 0 && v) resolve({ ...v, raw: out.trim().slice(0, 200) });
      else reject(new DbBackupError('TOOL_MISSING', 'The file configured as pg_dump did not report a PostgreSQL version.'));
    }));
  });
}
