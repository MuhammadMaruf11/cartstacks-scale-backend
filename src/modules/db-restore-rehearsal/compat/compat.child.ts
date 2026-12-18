/**
 * PHASE 09DBD — entry point of the isolated compatibility process (`node dist/.../compat.child.js`). Started ONLY by the restore engine with a
 * freshly built environment, an empty working directory and the result channel on file descriptor 3.
 *
 * Before anything else it refuses to run unless its own environment is exactly the allow-listed, scratch-database-only one (`assertChildEnv`),
 * so even a mistaken manual start (`node compat.child.js` in a shell) cannot reach the working database: DATABASE_URL must name a harness scratch
 * database on the declared host. It never reads a `.env` file (the working directory is empty and ConfigModule finds none).
 */
import { writeSync } from 'node:fs';
import { PROTOCOL_FD, PROTOCOL_PREFIX } from './compat.protocol';
import { assertChildEnv } from './compat.config';
import { runCompat } from './compat.checks';
import { NestCompatHost } from './compat.host';
import type { ChildMessage } from './compat.protocol';

const EXIT_REFUSED = 3; const EXIT_FAILED = 2; const EXIT_DEADLINE = 4;
const secrets = (): string[] => { const e = process.env; return [e.DATABASE_URL, e.JWT_ACCESS_SECRET, e.JWT_REFRESH_SECRET].filter((x): x is string => !!x); };
function scrub(s: string): string { let out = s; for (const x of secrets()) out = out.split(x).join('[redacted]'); return out.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '[redacted-url]'); }
function emit(m: ChildMessage): void {
  const line = `${PROTOCOL_PREFIX}${scrub(JSON.stringify(m))}\n`;
  try { writeSync(PROTOCOL_FD, line); } catch { /* the channel is gone: the engine records the run as incomplete */ }
}

async function main(): Promise<number> {
  try { assertChildEnv(process.env as Record<string, string | undefined>); } catch { emit({ t: 'hello', v: 1 }); emit({ t: 'done', ok: false }); return EXIT_REFUSED; }
  const deadline = Number(process.env.COMPAT_DEADLINE_MS ?? '300000');
  const timer = setTimeout(() => { process.exit(EXIT_DEADLINE); }, deadline); timer.unref();
  const host = new NestCompatHost(process.env, Number(process.env.COMPAT_REQUEST_TIMEOUT_MS ?? '15000'));
  try {
    const ok = await runCompat(host, { env: process.env as Record<string, string | undefined>, emit });
    return ok ? 0 : EXIT_FAILED;
  } catch { emit({ t: 'done', ok: false }); return EXIT_FAILED; }
}
void main().then((code) => { process.exit(code); });
