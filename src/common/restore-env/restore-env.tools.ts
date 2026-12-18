/**
 * PHASE 09DA — PostgreSQL client tool discovery and version compatibility for the disposable restore harness.
 *
 * Only `psql` and `pg_restore` are needed by the later restore phases. This file starts them ONLY with
 * `spawn(file, argv[], { shell: false })` and a scrubbed environment (PATH, locale, TMPDIR: no PG* variable, no DATABASE_URL, no password),
 * and ONLY to ask for `--version`. A missing or broken tool is reported as a result, never thrown as a raw error and never as a crash.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { RestoreEnvError, redact } from './restore-env.config';
import type { RestoreEnvConfig } from './restore-env.config';

export type SpawnFn = (
  file: string,
  args: string[],
  opts: { shell: false; env: Record<string, string>; stdio: ['ignore', 'pipe', 'pipe']; windowsHide: true },
) => ChildProcess;

export const REQUIRED_TOOLS = ['psql', 'pg_restore'] as const;
export type ToolName = (typeof REQUIRED_TOOLS)[number];

const BASE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/** The complete environment of every child: nothing is inherited except these harmless keys. */
export function scrubbedEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) { const v = parent[k]; if (typeof v === 'string' && v.length) env[k] = v; }
  env.LC_MESSAGES = 'C';
  return env;
}

export interface ToolVersion { major: number; minor: number | null; text: string }

/** "psql (PostgreSQL) 16.4" -> 16.4 ; "pg_restore (PostgreSQL) 17.2 (Debian ...)" -> 17.2 ; "18beta1" -> 18 */
export function parseToolVersion(out: string): ToolVersion | null {
  const m = /\(PostgreSQL\)\s+(\d{1,2})(?:\.(\d{1,3}))?/.exec(String(out ?? ''));
  if (!m) return null;
  return { major: Number(m[1]), minor: m[2] === undefined ? null : Number(m[2]), text: `${m[1]}${m[2] === undefined ? '' : `.${m[2]}`}` };
}

export type ToolProbe =
  | { tool: ToolName; available: true; major: number; minor: number | null; version: string }
  | { tool: ToolName; available: false; code: 'TOOL_MISSING' | 'TOOL_UNUSABLE'; reason: string };

/** `<tool> --version` with a deadline. Never rejects and never throws. */
export function probeTool(tool: ToolName, file: string, opts: { timeoutMs?: number; spawnFn?: SpawnFn; env?: Record<string, string> } = {}): Promise<ToolProbe> {
  const spawnFn = opts.spawnFn ?? (spawn as unknown as SpawnFn);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return new Promise((resolve) => {
    let child: ChildProcess;
    const missing = (reason: string): ToolProbe => ({ tool, available: false, code: 'TOOL_MISSING', reason });
    const unusable = (reason: string): ToolProbe => ({ tool, available: false, code: 'TOOL_UNUSABLE', reason });
    try { child = spawnFn(file, ['--version'], { shell: false, env: opts.env ?? scrubbedEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e: any) {
      resolve(e?.code === 'ENOENT' ? missing(`${tool} was not found`) : unusable(`${tool} could not be started`)); return;
    }
    let out = ''; let settled = false;
    const done = (r: ToolProbe) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } done(unusable(`${tool} --version did not answer in time`)); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (d: Buffer | string) => { out = (out + String(d)).slice(0, 2000); });
    child.stderr?.on('data', () => { /* drained, never kept */ });
    child.on('error', (e: NodeJS.ErrnoException) => done(e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? missing(`${tool} was not found`) : unusable(`${tool} could not be started (${/^[A-Z_]{3,20}$/.test(String(e?.code)) ? e.code : 'error'})`)));
    child.on('close', (code) => {
      const v = parseToolVersion(out);
      if (code === 0 && v) done({ tool, available: true, major: v.major, minor: v.minor, version: v.text });
      else done(unusable(`${tool} did not report a PostgreSQL version`));
    });
  });
}

export interface ToolReport { ok: boolean; psql: ToolProbe; pg_restore: ToolProbe }

export async function discoverRestoreTools(config: Pick<RestoreEnvConfig, 'psqlPath' | 'pgRestorePath'>, spawnFn?: SpawnFn, parentEnv: NodeJS.ProcessEnv = process.env): Promise<ToolReport> {
  const env = scrubbedEnv(parentEnv);
  const [psql, pg_restore] = await Promise.all([
    probeTool('psql', config.psqlPath, { spawnFn, env }),
    probeTool('pg_restore', config.pgRestorePath, { spawnFn, env }),
  ]);
  return { ok: psql.available && pg_restore.available, psql, pg_restore };
}

/** Throws a clear, credential-free error naming the missing tools. */
export async function requireRestoreTools(config: Pick<RestoreEnvConfig, 'psqlPath' | 'pgRestorePath'>, spawnFn?: SpawnFn, parentEnv?: NodeJS.ProcessEnv): Promise<ToolReport> {
  const r = await discoverRestoreTools(config, spawnFn, parentEnv);
  if (r.ok) return r;
  const bad = [r.psql, r.pg_restore].filter((p): p is Extract<ToolProbe, { available: false }> => !p.available);
  const code = bad.some((b) => b.code === 'TOOL_MISSING') ? 'TOOL_MISSING' : 'TOOL_UNUSABLE';
  throw new RestoreEnvError(code, `PostgreSQL client tools are not available (${bad.map((b) => b.tool).join(', ')}). Install the PostgreSQL client package, or set RESTORE_TEST_PSQL_PATH / RESTORE_TEST_PG_RESTORE_PATH. Nothing was started.`);
}

// ------------------------------------------------------------------------------------------------ compatibility
/**
 * Version facts used to decide whether a restore rehearsal is meaningful. `MIN_TARGET_MAJOR` = 13 because the migrations call
 * gen_random_uuid(), which is built in from PostgreSQL 13 (earlier majors need the pgcrypto extension, which no migration creates).
 * `DOCUMENTED_SERVER_MAJOR` = 16 is the server of docker-compose.yml; 09DA has NOT verified any other major against a real restore.
 */
export const MIN_TARGET_MAJOR = 13;
export const DOCUMENTED_SERVER_MAJOR = 16;

export interface CompatibilityInput {
  /** from the archive header (`pg_restore --list`): "Dumped by pg_dump version" / "Dumped from database version" */
  dumpedByMajor: number | null;
  dumpedFromMajor: number | null;
  pgRestoreMajor: number | null;
  psqlMajor?: number | null;
  /** `SHOW server_version_num / 10000` of the disposable target server */
  targetServerMajor: number | null;
}
export type CompatLevel = 'OK' | 'WARN' | 'BLOCK' | 'UNKNOWN';
export interface CompatFinding { code: string; level: CompatLevel; message: string }
export interface CompatibilityVerdict { verdict: 'COMPATIBLE' | 'COMPATIBLE_WITH_WARNINGS' | 'INCOMPATIBLE' | 'INCONCLUSIVE'; findings: CompatFinding[] }

export function assessCompatibility(i: CompatibilityInput): CompatibilityVerdict {
  const f: CompatFinding[] = [];
  const add = (code: string, level: CompatLevel, message: string) => f.push({ code, level, message });
  const known = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

  if (!known(i.pgRestoreMajor)) add('PG_RESTORE_UNKNOWN', 'UNKNOWN', 'The pg_restore version is unknown.');
  if (!known(i.targetServerMajor)) add('TARGET_SERVER_UNKNOWN', 'UNKNOWN', 'The disposable target server version is unknown.');
  if (!known(i.dumpedByMajor)) add('ARCHIVE_TOOL_UNKNOWN', 'UNKNOWN', 'The pg_dump version that wrote the archive is unknown (read it from the archive header with pg_restore --list).');

  // pg_restore cannot read an archive written by a NEWER pg_dump: hard block
  if (known(i.pgRestoreMajor) && known(i.dumpedByMajor)) {
    if (i.pgRestoreMajor < i.dumpedByMajor) add('PG_RESTORE_OLDER_THAN_ARCHIVE', 'BLOCK', `pg_restore ${i.pgRestoreMajor} is older than the pg_dump ${i.dumpedByMajor} that wrote the archive; it may refuse the archive or misread it.`);
    else add('PG_RESTORE_READS_ARCHIVE', 'OK', 'pg_restore is the same or newer than the pg_dump that wrote the archive.');
  }
  // the target must be able to run what the source server produced
  if (known(i.targetServerMajor)) {
    if (i.targetServerMajor < MIN_TARGET_MAJOR) add('TARGET_BELOW_MINIMUM', 'BLOCK', `The target server is PostgreSQL ${i.targetServerMajor}; the schema needs ${MIN_TARGET_MAJOR} or newer (gen_random_uuid() is built in from 13).`);
    if (known(i.dumpedFromMajor)) {
      if (i.targetServerMajor < i.dumpedFromMajor) add('TARGET_OLDER_THAN_SOURCE', 'BLOCK', `The target server (${i.targetServerMajor}) is older than the server the data was dumped from (${i.dumpedFromMajor}); the archive may contain syntax the target cannot run.`);
      else if (i.targetServerMajor > i.dumpedFromMajor) add('TARGET_NEWER_THAN_SOURCE', 'WARN', `The target server (${i.targetServerMajor}) is newer than the source (${i.dumpedFromMajor}): restoring forwards is supported by PostgreSQL, but this exact pair has not been exercised by this project.`);
      else add('TARGET_MATCHES_SOURCE', 'OK', 'The target server has the same major version as the source.');
    }
    if (i.targetServerMajor !== DOCUMENTED_SERVER_MAJOR) add('TARGET_NOT_DOCUMENTED_MAJOR', 'WARN', `The documented stack is PostgreSQL ${DOCUMENTED_SERVER_MAJOR}; major ${i.targetServerMajor} has not been verified by this project.`);
  }
  if (known(i.pgRestoreMajor) && known(i.targetServerMajor) && i.pgRestoreMajor < i.targetServerMajor) add('PG_RESTORE_OLDER_THAN_TARGET', 'WARN', 'pg_restore is older than the target server; use a client of at least the server major where possible.');

  const blocked = f.some((x) => x.level === 'BLOCK');
  const unknown = f.some((x) => x.level === 'UNKNOWN');
  const warn = f.some((x) => x.level === 'WARN');
  return { verdict: blocked ? 'INCOMPATIBLE' : unknown ? 'INCONCLUSIVE' : warn ? 'COMPATIBLE_WITH_WARNINGS' : 'COMPATIBLE', findings: f };
}

/** Used by the CLI and tests to print a tool report without any path or credential. */
export function describeToolReport(r: ToolReport): Record<string, unknown> {
  const one = (p: ToolProbe) => (p.available ? { available: true, version: p.version } : { available: false, code: p.code, reason: redact(p.reason) });
  return { ok: r.ok, psql: one(r.psql), pg_restore: one(r.pg_restore) };
}
