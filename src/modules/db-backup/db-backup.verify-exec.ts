/**
 * PHASE 09CB — the only place verification starts a child process: `pg_restore --list <archive>`.
 *
 * Safety properties (each is asserted by a test):
 *   - spawn(file, argv[], { shell: false }): no shell, so nothing in the path or environment can be interpreted as a command.
 *   - argv is exactly ['--list', <absolute archive path>] (or ['--version']): no --dbname / --host / --clean / --file / --create / -d, so
 *     pg_restore is never told to connect, restore, execute SQL or write anywhere.
 *   - the environment is built from scratch: PATH + locale + a private HOME/TMPDIR. No PG* variable, no DATABASE_URL, no password.
 *   - one deadline and one AbortSignal: on either the child gets SIGTERM, then SIGKILL after a grace period.
 *   - stdout (the table of contents) is consumed line by line and only COUNTED and sampled for a few header facts; at most `maxOutputBytes`
 *     are processed, beyond that the process is stopped. stderr keeps a small bounded tail, redacted before it is used anywhere.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redactSensitive } from '../../common/integrity/archive-verification';

const STDERR_TAIL_BYTES = 16 * 1024;
const MAX_LINE = 64 * 1024;
const HEADER_LINES = 120;

export type SpawnFn = (file: string, args: string[], opts: { shell: false; env: Record<string, string>; cwd?: string; stdio: ['ignore', 'pipe', 'pipe']; windowsHide: true }) => ChildProcess;

export interface TocSummary {
  /** TOC entry lines (`<id>; <catalog> <oid> <TYPE> …`) */
  entries: number;
  format: string | null;
  declaredEntries: number | null;
  compression: string | null;
  archiveVersion: string | null;
  dumpedFromVersion: string | null;
  dumpedByVersion: string | null;
  lines: number;
}

const token = (v: string | undefined): string | null => (v && /^[A-Za-z0-9._+-]{1,32}$/.test(v) ? v : null);

/** Streaming parser of `pg_restore --list` output. Keeps counters and a few header facts only: never the content. */
export class TocParser {
  readonly summary: TocSummary = { entries: 0, format: null, declaredEntries: null, compression: null, archiveVersion: null, dumpedFromVersion: null, dumpedByVersion: null, lines: 0 };
  private carry = '';
  private readonly dec = new StringDecoder('utf8');
  push(chunk: Buffer): void { this.feed(this.dec.write(chunk)); }
  end(): TocSummary { this.feed(this.dec.end()); if (this.carry) this.line(this.carry); this.carry = ''; return this.summary; }
  private feed(text: string): void {
    if (!text) return;
    const parts = (this.carry + text).split('\n');
    this.carry = parts.pop() ?? '';
    if (this.carry.length > MAX_LINE) this.carry = this.carry.slice(0, MAX_LINE);
    for (const l of parts) this.line(l);
  }
  private line(raw: string): void {
    const l = raw.replace(/\r$/, '');
    const s = this.summary;
    s.lines++;
    if (l.startsWith(';')) {
      if (s.lines > HEADER_LINES) return;
      let m: RegExpExecArray | null;
      if ((m = /^;\s*Format:\s*(\S+)/i.exec(l))) s.format = token(m[1]);
      else if ((m = /^;\s*TOC Entries:\s*(\d{1,12})/i.exec(l))) s.declaredEntries = Number(m[1]);
      else if ((m = /^;\s*Compression:\s*(\S+)/i.exec(l))) s.compression = token(m[1]);
      else if ((m = /^;\s*Dump Version:\s*(\S+)/i.exec(l))) s.archiveVersion = token(m[1]);
      else if ((m = /^;\s*Dumped from database version:\s*(\S+)/i.exec(l))) s.dumpedFromVersion = token(m[1]);
      else if ((m = /^;\s*Dumped by pg_dump version:\s*(\S+)/i.exec(l))) s.dumpedByVersion = token(m[1]);
      return;
    }
    if (/^\d+;\s/.test(l)) s.entries++;
  }
}

export interface ToolRunOptions {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  /** parse stdout as a table of contents */
  parseToc?: boolean;
  secrets?: string[];
}
export interface ToolResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  outputLimit: boolean;
  /** the process could not be started (ENOENT, EACCES, …) */
  spawnError: { code: string | null } | null;
  /** redacted, bounded tail of stderr */
  stderr: string;
  stdoutBytes: number;
  /** stdout kept (only for --version: first 2 KB) */
  stdoutText: string;
  toc: TocSummary | null;
}

/** Runs a tool to completion with a deadline. Never rejects: every outcome is described in the result. */
export function runTool(o: ToolRunOptions, spawnFn: SpawnFn = spawn as unknown as SpawnFn): Promise<ToolResult> {
  return new Promise((resolve) => {
    const base: ToolResult = { exitCode: null, signal: null, timedOut: false, aborted: false, outputLimit: false, spawnError: null, stderr: '', stdoutBytes: 0, stdoutText: '', toc: null };
    let child: ChildProcess;
    try { child = spawnFn(o.file, o.args, { shell: false, env: o.env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e: any) {
      resolve({ ...base, spawnError: { code: typeof e?.code === 'string' ? e.code : 'SPAWN_FAILED' } }); return;
    }
    const parser = o.parseToc ? new TocParser() : null;
    let tail = ''; let text = ''; let settled = false; let killed = false;
    const res: ToolResult = { ...base };
    const kill = () => {
      if (killed) return; killed = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      const k = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, o.killGraceMs ?? 3000);
      k.unref?.();
    };
    const finish = () => {
      if (settled) return; settled = true;
      clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort);
      res.stderr = redactSensitive(tail, o.secrets ?? [], 400);
      res.stdoutText = text;
      res.toc = parser ? parser.end() : null;
      resolve(res);
    };
    const timer = setTimeout(() => { res.timedOut = true; kill(); }, o.timeoutMs);
    timer.unref?.();
    const onAbort = () => { res.aborted = true; kill(); };
    if (o.signal) { if (o.signal.aborted) onAbort(); else o.signal.addEventListener('abort', onAbort, { once: true }); }

    child.stdout?.on('data', (d: Buffer | string) => {
      const b = typeof d === 'string' ? Buffer.from(d) : d;
      res.stdoutBytes += b.length;
      if (res.stdoutBytes > o.maxOutputBytes) { if (!res.outputLimit) { res.outputLimit = true; kill(); } return; }
      if (parser) parser.push(b); else if (text.length < 2000) text += b.toString('utf8').slice(0, 2000 - text.length);
    });
    child.stderr?.on('data', (d: Buffer | string) => { tail = (tail + String(d)).slice(-STDERR_TAIL_BYTES); });
    child.on('error', (e: NodeJS.ErrnoException) => { res.spawnError = { code: typeof e?.code === 'string' ? e.code : 'SPAWN_FAILED' }; finish(); });
    const onDone = (code: number | null, sig: NodeJS.Signals | null) => { res.exitCode = code; res.signal = sig; finish(); };
    // A killed process settles on 'exit': an orphaned grandchild of a wrapper script could keep the pipes open and delay 'close'.
    child.on('exit', (code, sig) => { if (killed) { child.stdout?.destroy(); child.stderr?.destroy(); onDone(code, sig); } });
    child.on('close', (code, sig) => onDone(code, sig));
  });
}

/** Failure classes of `pg_restore --list`, from its (redacted) stderr. */
export function classifyRestoreFailure(stderr: string): { code: 'PG_RESTORE_INCOMPATIBLE' | 'PG_RESTORE_FAILED'; message: string } {
  const r = stderr || '';
  if (/unsupported version|archive version .*(newer|not supported)|too new|unsupported archive/i.test(r)) {
    return { code: 'PG_RESTORE_INCOMPATIBLE', message: 'The installed pg_restore is older than the tool that created this backup and cannot read it. Use a pg_restore of the same or a newer major version (DB_BACKUP_PG_RESTORE_PATH), then verify again.' };
  }
  const d = r.split(/\n|\|/).map((x) => x.trim()).filter(Boolean).filter((l) => /error|fatal|could not|invalid|unexpected|corrupt|magic|truncated|end of file|not .*archive/i.test(l)).slice(-2).join(' | ');
  return { code: 'PG_RESTORE_FAILED', message: `pg_restore could not read the table of contents of this backup${d ? ` (${redactSensitive(d, [], 240)})` : ''}. The backup file is damaged, truncated or not a PostgreSQL custom-format archive.` };
}

/** Minimal, explicit environment for pg_restore: nothing that could select a database or carry a credential. */
export function buildRestoreEnv(workDir: string, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { PATH: parent.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', HOME: workDir, TMPDIR: workDir, TMP: workDir, TEMP: workDir };
}

export const buildListArgs = (archivePath: string): string[] => ['--list', archivePath];
export const buildVersionArgs = (): string[] => ['--version'];
