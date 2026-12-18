#!/usr/bin/env node
// PHASE 09DA — preflight for the disposable restore environment. READ-ONLY.
//   node --import ./scripts/lib/register-ts-resolver.mjs scripts/restore-env/check.mjs [--server]
//   npm run restore-env:check            (config + tools only; no connection)
//   npm run restore-env:check -- --server (also connects to the disposable server and runs read-only catalog SELECTs)
// It never creates, drops, restores or alters anything, and never prints a host, user, password or path.
// Exit codes: 0 ready · 1 refused (a stable code is printed) · 2 usage.
import { describeConfig, describeToolReport, discoverRestoreTools, loadRestoreEnvConfig, RestoreEnvError, PsqlRunner, assertServerIsDisposable, redact } from '../../src/common/restore-env/index.ts';

const args = process.argv.slice(2);
if (args.some((a) => a !== '--server')) { console.error('usage: check.mjs [--server]'); process.exit(2); }
const out = (o) => console.log(JSON.stringify(o, null, 2));
try {
  const config = loadRestoreEnvConfig(process.env);
  const tools = await discoverRestoreTools(config);
  const result = { ok: tools.ok, config: describeConfig(config), tools: describeToolReport(tools) };
  if (!tools.ok) { out({ ...result, error: { code: 'TOOL_MISSING', message: 'PostgreSQL client tools are not available (psql, pg_restore). Nothing was started.' } }); process.exit(1); }
  if (args.includes('--server')) {
    const facts = await assertServerIsDisposable(new PsqlRunner(config), config);
    result.server = { disposable: true, major: facts.serverMajor, databases: facts.databases };
  }
  out(result);
} catch (e) {
  if (e instanceof RestoreEnvError) { out({ ok: false, error: { code: e.code, message: redact(e.message) } }); process.exit(1); }
  out({ ok: false, error: { code: 'INTERNAL', message: 'The preflight failed unexpectedly.' } }); process.exit(1);
}
