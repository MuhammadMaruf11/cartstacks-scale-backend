/**
 * PHASE 09DBB — the ONLY place validation starts a child process for the ARCHIVE: `pg_restore` without any database connection.
 *
 *   LIST    pg_restore --format=custom --list <archive>                              the table of contents (objects + owners)
 *   SCRIPT  pg_restore --format=custom --schema-only --file=- <archive>              the schema SQL on stdout (no data, no connection)
 *
 *   - spawn(file, argv[], { shell: false }); the argv is fixed here, the archive path is the last argument and is never interpolated.
 *   - there is NO --dbname/--host/--port/--clean/--create: pg_restore cannot reach any server with these arguments.
 *   - the environment is the 09DA scrubbed one (PATH, locale, TMPDIR): no PG* variable, no DATABASE_URL, no password.
 *   - stdout is collected up to a hard limit and handed to the in-memory parsers; it is never stored, logged or returned. stderr keeps a
 *     small tail used only for classification; the result carries a FIXED code, never raw output.
 *   - one deadline and one AbortSignal; SIGTERM then SIGKILL. Never retried.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { scrubbedEnv } from '../../../common/restore-env';
import type { SpawnFn } from '../../db-backup/db-backup.verify-exec';

export type ArchiveView = 'LIST' | 'SCRIPT';
export type ArchiveInspectionCode = 'OK' | 'TOOL_NOT_STARTED' | 'TIMEOUT' | 'ABORTED' | 'EXIT_NONZERO' | 'KILLED' | 'OUTPUT_LIMIT';
export interface ArchiveInspection { ok: boolean; code: ArchiveInspectionCode; stdout: string; exitCode: number | null; durationMs: number }

export const LIST_MAX_BYTES = 32 * 1024 * 1024;
export const SCRIPT_MAX_BYTES = 128 * 1024 * 1024;

/** The complete argv. Exported so a test can assert that nothing connection-like is ever present. */
export function buildArchiveArgs(view: ArchiveView, archivePath: string): string[] {
  if (typeof archivePath !== 'string' || !archivePath || archivePath.startsWith('-') || /[\u0000-\u001F]/.test(archivePath)) throw new Error('unsafe archive path');
  return view === 'LIST' ? ['--format=custom', '--list', archivePath] : ['--format=custom', '--schema-only', '--file=-', archivePath];
}

export function runArchiveInspection(o: { view: ArchiveView; pgRestorePath: string; archivePath: string; timeoutMs: number; killGraceMs?: number; signal?: AbortSignal; maxBytes?: number; spawnFn?: SpawnFn; baseEnv?: NodeJS.ProcessEnv; cwd?: string }): Promise<ArchiveInspection> {
  const spawnFn = o.spawnFn ?? (spawn as unknown as SpawnFn); const t0 = Date.now(); const max = o.maxBytes ?? (o.view === 'LIST' ? LIST_MAX_BYTES : SCRIPT_MAX_BYTES);
  return new Promise((resolve) => {
    const done = (r: Omit<ArchiveInspection, 'durationMs'>) => resolve({ ...r, durationMs: Math.max(0, Date.now() - t0) });
    let args: string[];
    try { args = buildArchiveArgs(o.view, o.archivePath); } catch { done({ ok: false, code: 'TOOL_NOT_STARTED', stdout: '', exitCode: null }); return; }
    if (o.signal?.aborted) { done({ ok: false, code: 'ABORTED', stdout: '', exitCode: null }); return; }
    let child: ChildProcess;
    try { child = spawnFn(o.pgRestorePath, args, { shell: false, env: scrubbedEnv(o.baseEnv ?? process.env), cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch { done({ ok: false, code: 'TOOL_NOT_STARTED', stdout: '', exitCode: null }); return; }
    const chunks: Buffer[] = []; let bytes = 0; let settled = false; let timedOut = false; let aborted = false; let overflow = false; let spawnFailed = false; let killed = false;
    const kill = () => { if (killed) return; killed = true; try { child.kill('SIGTERM'); } catch { /* gone */ } const k = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, o.killGraceMs ?? 3000); k.unref?.(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1000, o.timeoutMs)); timer.unref?.();
    const onAbort = () => { aborted = true; kill(); };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null, signal: string | null) => {
      if (settled) return; settled = true; clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort);
      if (spawnFailed) return done({ ok: false, code: 'TOOL_NOT_STARTED', stdout: '', exitCode: null });
      if (aborted) return done({ ok: false, code: 'ABORTED', stdout: '', exitCode: code });
      if (timedOut) return done({ ok: false, code: 'TIMEOUT', stdout: '', exitCode: code });
      if (overflow) return done({ ok: false, code: 'OUTPUT_LIMIT', stdout: '', exitCode: code });
      if (signal) return done({ ok: false, code: 'KILLED', stdout: '', exitCode: code });
      if (code !== 0) return done({ ok: false, code: 'EXIT_NONZERO', stdout: '', exitCode: code });
      done({ ok: true, code: 'OK', stdout: Buffer.concat(chunks).toString('utf8'), exitCode: 0 });
    };
    child.stdout?.on('data', (d: Buffer | string) => { const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d)); bytes += b.length; if (bytes > max) { overflow = true; kill(); return; } chunks.push(b); });
    child.stderr?.on('data', () => { /* never kept: the result carries a fixed code only */ });
    child.on('error', () => { spawnFailed = true; finish(null, null); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/** SHA-256 of the archive, streamed. Used to prove the archive being inspected is the one that was verified. */
export function sha256OfFile(path: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256'); const s = createReadStream(path);
    const onAbort = () => { s.destroy(new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    s.on('data', (d) => h.update(d)); s.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e); });
    s.on('end', () => { signal?.removeEventListener('abort', onAbort); resolve(h.digest('hex')); });
  });
}
