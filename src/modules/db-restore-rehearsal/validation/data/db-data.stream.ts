/**
 * PHASE 09DBC — the expected row counts, derived from the BACKUP itself.
 *
 *   pg_restore --format=custom --data-only --file=- <archive>      (no database connection, shell:false, scrubbed env)
 *
 * prints, for every TABLE DATA entry, `COPY schema.table (cols) FROM stdin;` + one physical line per row + `\.`. (pg_dump's COPY text format
 * escapes newlines inside values, so one line is exactly one row.) The output is STREAMED through `CopyDataCounter`: nothing but counters is kept —
 * no row value is stored, logged or returned. The TOC entry count is never used as a row count.
 *
 * Honest limits, each of them a reason for INCONCLUSIVE and never for a guess:
 *   - a table WITHOUT a COPY block has no expected count (excluded data, unlogged data, …): `expected = null`;
 *   - an INSERT-format dump (`--inserts`) carries no reliable per-table count here: such a table has no expected count;
 *   - a COPY block that does not end (truncated stream) or a stream that hit the byte/time budget makes the whole source unavailable.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { scrubbedEnv } from '../../../../common/restore-env';
import type { SpawnFn } from '../../../db-backup/db-backup.verify-exec';
import { readIdentPath } from '../db-validate.source';

export interface SequenceValue { schema: string; name: string; value: string; isCalled: boolean }
export interface CopyCounts {
  /** `schema.table` -> exact rows of its COPY block(s) */
  rows: Map<string, { schema: string; table: string; rows: number; blocks: number }>;
  copyBlocks: number; rowsCounted: number; unrecognizedLines: number; insertStatements: number; insertTables: Set<string>;
  sequences: SequenceValue[]; openBlock: boolean; overlongLines: number; bytes: number;
}

const MAX_TEXT_LINE = 8192;
const SETVAL_RE = /^SELECT pg_catalog\.setval\('((?:[^']|'')*)', (-?\d+), (true|false)\);$/;
const IGNORABLE = /^(?:SET |SELECT pg_catalog\.set_config\(|BEGIN;|COMMIT;|ALTER TABLE .* (?:DISABLE|ENABLE) TRIGGER ALL;)/;

export class CopyDataCounter {
  private state: 'TEXT' | 'COPY' = 'TEXT';
  private line = ''; private lineLen = 0; private head = ''; private overlong = false;
  private cur: { key: string; schema: string; table: string } | null = null;
  private curRows = 0;
  readonly out: CopyCounts = { rows: new Map(), copyBlocks: 0, rowsCounted: 0, unrecognizedLines: 0, insertStatements: 0, insertTables: new Set(), sequences: [], openBlock: false, overlongLines: 0, bytes: 0 };

  push(buf: Buffer): void {
    this.out.bytes += buf.length; let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos); const end = nl === -1 ? buf.length : nl;
      const seg = end - pos;
      if (this.state === 'COPY') {
        if (this.head.length < 3) this.head += buf.toString('latin1', pos, Math.min(end, pos + 3 - this.head.length));
        this.lineLen += seg;
      } else if (!this.overlong) {
        if (this.lineLen + seg > MAX_TEXT_LINE) { this.overlong = true; this.out.overlongLines++; this.line += buf.toString('latin1', pos, Math.min(end, pos + Math.max(0, 200 - this.line.length))); } else this.line += buf.toString('utf8', pos, end);
        this.lineLen += seg;
      } else this.lineLen += seg;
      if (nl === -1) break;
      this.endLine(); pos = nl + 1;
    }
  }

  private endLine(): void {
    if (this.state === 'COPY') {
      const bare = this.head.replace(/\r$/, '');
      if (this.lineLen <= 3 && bare === '\\.' && (this.lineLen === 2 || (this.lineLen === 3 && this.head.endsWith('\r')))) { this.closeBlock(); }
      else this.curRows++;
    } else this.textLine(this.line.replace(/\r$/, ''), this.overlong);
    this.line = ''; this.lineLen = 0; this.head = ''; this.overlong = false;
  }

  private closeBlock(): void {
    if (this.cur) {
      const prev = this.out.rows.get(this.cur.key);
      if (prev) { prev.rows += this.curRows; prev.blocks++; } else this.out.rows.set(this.cur.key, { schema: this.cur.schema, table: this.cur.table, rows: this.curRows, blocks: 1 });
      this.out.rowsCounted += this.curRows;
    }
    this.cur = null; this.curRows = 0; this.state = 'TEXT';
  }

  private textLine(t: string, overlong: boolean): void {
    if (t === '' || t.startsWith('--')) return;
    if (t.startsWith('COPY ') && !overlong) {
      const p = readIdentPath(t, 5);
      if (p && (p.parts.length === 2 || p.parts.length === 1) && /^(?:\s*\(.*\))?\s+FROM stdin;$/.test(t.slice(p.end))) {
        const schema = p.parts.length === 2 ? p.parts[0] : 'public'; const table = p.parts[p.parts.length - 1];
        this.cur = { key: `${schema}.${table}`, schema, table }; this.curRows = 0; this.state = 'COPY'; this.out.copyBlocks++; return;
      }
      this.out.unrecognizedLines++; return;
    }
    if (t.startsWith('INSERT INTO ')) { this.out.insertStatements++; const p = readIdentPath(t, 12); if (p && p.parts.length === 2) this.out.insertTables.add(`${p.parts[0]}.${p.parts[1]}`); else this.out.unrecognizedLines++; return; }
    const sv = SETVAL_RE.exec(t);
    if (sv) { const p = readIdentPath(sv[1].replace(/''/g, "'"), 0); if (p && p.parts.length === 2 && p.end === sv[1].length) { this.out.sequences.push({ schema: p.parts[0], name: p.parts[1], value: sv[2], isCalled: sv[3] === 'true' }); return; } this.out.unrecognizedLines++; return; }
    if (IGNORABLE.test(t)) return;
    this.out.unrecognizedLines++;
  }

  /** Call once at the end of the stream. */
  finish(): CopyCounts {
    if (this.lineLen > 0 || this.line) { if (this.state === 'COPY') { /* a last row without newline is a truncated stream */ } else this.textLine(this.line.replace(/\r$/, ''), this.overlong); }
    this.out.openBlock = this.state === 'COPY';
    return this.out;
  }
}

// ------------------------------------------------------------------------------------------------ process
export type DataStreamCode = 'OK' | 'TOOL_NOT_STARTED' | 'TIMEOUT' | 'ABORTED' | 'EXIT_NONZERO' | 'KILLED' | 'BYTE_LIMIT';
export interface DataStreamResult { ok: boolean; code: DataStreamCode; counts: CopyCounts | null; durationMs: number }
export const DEFAULT_MAX_STREAM_BYTES = 16 * 1024 * 1024 * 1024;

export function buildDataArgs(archivePath: string): string[] {
  if (typeof archivePath !== 'string' || !archivePath || archivePath.startsWith('-') || /[\u0000-\u001F]/.test(archivePath)) throw new Error('unsafe archive path');
  return ['--format=custom', '--data-only', '--file=-', archivePath];
}

export function streamArchiveData(o: { pgRestorePath: string; archivePath: string; timeoutMs: number; killGraceMs?: number; signal?: AbortSignal; maxBytes?: number; spawnFn?: SpawnFn; baseEnv?: NodeJS.ProcessEnv }): Promise<DataStreamResult> {
  const spawnFn = o.spawnFn ?? (spawn as unknown as SpawnFn); const t0 = Date.now(); const max = o.maxBytes ?? DEFAULT_MAX_STREAM_BYTES;
  return new Promise((resolve) => {
    const done = (code: DataStreamCode, counts: CopyCounts | null) => resolve({ ok: code === 'OK', code, counts: code === 'OK' ? counts : null, durationMs: Math.max(0, Date.now() - t0) });
    let args: string[];
    try { args = buildDataArgs(o.archivePath); } catch { done('TOOL_NOT_STARTED', null); return; }
    if (o.signal?.aborted) { done('ABORTED', null); return; }
    let child: ChildProcess;
    try { child = spawnFn(o.pgRestorePath, args, { shell: false, env: scrubbedEnv(o.baseEnv ?? process.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch { done('TOOL_NOT_STARTED', null); return; }
    const counter = new CopyDataCounter();
    let settled = false; let timedOut = false; let aborted = false; let overflow = false; let spawnFailed = false; let killed = false;
    const kill = () => { if (killed) return; killed = true; try { child.kill('SIGTERM'); } catch { /* gone */ } const k = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, o.killGraceMs ?? 3000); k.unref?.(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1000, o.timeoutMs)); timer.unref?.();
    const onAbort = () => { aborted = true; kill(); };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null, signal: string | null) => {
      if (settled) return; settled = true; clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort);
      if (killed) { try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* closed */ } }
      if (spawnFailed) return done('TOOL_NOT_STARTED', null);
      if (aborted) return done('ABORTED', null);
      if (timedOut) return done('TIMEOUT', null);
      if (overflow) return done('BYTE_LIMIT', null);
      if (signal) return done('KILLED', null);
      if (code !== 0) return done('EXIT_NONZERO', null);
      done('OK', counter.finish());
    };
    child.stdout?.on('data', (d: Buffer | string) => { if (overflow) return; const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d)); if (counter.out.bytes + b.length > max) { overflow = true; kill(); return; } counter.push(b); });
    child.stderr?.on('data', () => { /* never kept */ });
    child.on('error', () => { spawnFailed = true; finish(null, null); });
    child.on('exit', (code, signal) => { if (killed) finish(code, signal); }); // a killed child may leave an orphan holding the pipe: do not wait for 'close'
    child.on('close', (code, signal) => finish(code, signal));
  });
}
