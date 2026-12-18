/**
 * PHASE 09DBD — the result channel between the compatibility child process and the restore engine, and the fixed test catalogue.
 *
 * The child writes one JSON message per line to file descriptor 3 (`@@COMPAT@@{...}`); its stdout is NOT captured at all (the application and Prisma
 * log there and may print query parameters), and its stderr is only counted. The engine validates every message strictly, bounds it and passes the
 * text through the redactor, so a child can neither smuggle data into a result nor flood it.
 */
import { ERROR_CODE_RE, MAX_TESTS_PER_SECTION, COMPAT_SECTION_NAMES, TEST_ID_RE, TEST_STATUS_LIST, safeText } from './compat.types';
import type { CompatSectionName, CompatTest, IsolationEntry, TestStatus } from './compat.types';
import { ISOLATION_HANDLINGS } from './compat.types';
import { ROUTES } from './compat.checks';

export const PROTOCOL_PREFIX = '@@COMPAT@@';
export const PROTOCOL_FD = 3;
export const MAX_MESSAGE_CHARS = 4000;
export const MAX_CHANNEL_BYTES = 4 * 1024 * 1024;

/** tests that always exist; the model / route tests are announced by the child with a `plan` message. A planned test that never reports is INCONCLUSIVE. */
export const STATIC_TESTS: Record<CompatSectionName, readonly string[]> = {
  applicationBootstrap: ['BOOT_ISOLATED_CONFIG', 'BOOT_READ_ONLY_VERIFIED', 'BOOT_MODULE_BUILT', 'BOOT_APPLICATION_INIT', 'BOOT_HTTP_LISTEN', 'BOOT_SHUTDOWN'],
  prismaClient: ['PRISMA_CLIENT_INIT', 'PRISMA_ROUND_TRIP', 'PRISMA_MODELS_ENUMERATED', 'PRISMA_TABLES_VISIBLE', 'PRISMA_ENUMS_COMPATIBLE', 'PRISMA_EXTENSIONS_VISIBLE'],
  databaseQueries: [],
  apiCompatibility: ROUTES.map((r) => r.id),
  externalDependencies: ['EXT_ENV_ALLOW_LIST', 'EXT_REDIS_DISABLED', 'EXT_QUEUE_PROVIDER', 'EXT_BACKGROUND_WORK_OFF', 'EXT_SMTP_NOT_CONFIGURED', 'EXT_PAYMENT_NOT_CONFIGURED', 'EXT_COURIER_MEDIA_NOT_CONFIGURED', 'EXT_RATE_LIMIT_STORAGE'],
};

export type ChildMessage =
  | { t: 'hello'; v: 1 }
  | { t: 'plan'; section: CompatSectionName; ids: string[] }
  | { t: 'test'; section: CompatSectionName; test: CompatTest }
  | { t: 'isolation'; entries: IsolationEntry[] }
  | { t: 'limitation'; text: string }
  | { t: 'done'; ok: boolean };

const isSection = (v: unknown): v is CompatSectionName => typeof v === 'string' && (COMPAT_SECTION_NAMES as readonly string[]).includes(v);
const isIso = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** Parses ONE line of the channel. Returns null for anything that is not a well-formed message (the caller counts it as a protocol error). */
export function parseChildLine(line: string, secrets: string[] = []): ChildMessage | null {
  if (!line.startsWith(PROTOCOL_PREFIX) || line.length > MAX_MESSAGE_CHARS + PROTOCOL_PREFIX.length) return null;
  let o: any; try { o = JSON.parse(line.slice(PROTOCOL_PREFIX.length)); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  switch (o.t) {
    case 'hello': return o.v === 1 ? { t: 'hello', v: 1 } : null;
    case 'done': return typeof o.ok === 'boolean' ? { t: 'done', ok: o.ok } : null;
    case 'limitation': return typeof o.text === 'string' ? { t: 'limitation', text: safeText(o.text, secrets, 240) } : null;
    case 'plan': {
      if (!isSection(o.section) || !Array.isArray(o.ids) || o.ids.length > MAX_TESTS_PER_SECTION) return null;
      const ids = o.ids.filter((x: unknown): x is string => typeof x === 'string' && TEST_ID_RE.test(x));
      return ids.length === o.ids.length ? { t: 'plan', section: o.section, ids } : null;
    }
    case 'isolation': {
      if (!Array.isArray(o.entries) || o.entries.length > 30) return null;
      const entries: IsolationEntry[] = [];
      for (const e of o.entries) {
        if (!e || typeof e.name !== 'string' || !/^[a-z][a-z0-9_]{1,40}$/.test(e.name) || !ISOLATION_HANDLINGS.includes(e.handling) || typeof e.evidence !== 'string') return null;
        entries.push({ name: e.name, handling: e.handling, evidence: safeText(e.evidence, secrets, 200) });
      }
      return { t: 'isolation', entries };
    }
    case 'test': {
      const x = o.test; if (!isSection(o.section) || !x || typeof x !== 'object') return null;
      if (typeof x.id !== 'string' || !TEST_ID_RE.test(x.id) || typeof x.code !== 'string' || !ERROR_CODE_RE.test(x.code) || !TEST_STATUS_LIST.includes(x.status as TestStatus)) return null;
      if (![x.expected, x.actual, x.message].every((v) => typeof v === 'string') || !isIso(x.startedAt) || !isIso(x.endedAt)) return null;
      const s = Date.parse(x.startedAt); const e = Date.parse(x.endedAt);
      const test: CompatTest = { id: x.id, code: x.code, status: x.status, expected: safeText(x.expected, secrets, 120), actual: safeText(x.actual, secrets, 160), startedAt: new Date(s).toISOString(), endedAt: new Date(e).toISOString(), durationMs: Math.max(0, e - s), message: safeText(x.message, secrets, 300) };
      return { t: 'test', section: o.section, test };
    }
    default: return null;
  }
}

/** accumulates the channel byte stream into complete lines (bounded) */
export class LineSplitter {
  private buf = ''; bytes = 0; overflow = false;
  push(chunk: Buffer | string, onLine: (l: string) => void): void {
    const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.bytes += Buffer.byteLength(s);
    if (this.bytes > MAX_CHANNEL_BYTES) { this.overflow = true; return; }
    this.buf += s; let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) { const l = this.buf.slice(0, i).replace(/\r$/, ''); this.buf = this.buf.slice(i + 1); if (l) onLine(l); }
    if (this.buf.length > MAX_MESSAGE_CHARS * 2) this.buf = '';
  }
}
