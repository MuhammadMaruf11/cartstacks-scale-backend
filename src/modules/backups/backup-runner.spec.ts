// SIMULATED tests: a fake command runner stands in for pg_dump / pg_restore / psql / docker and a fake store for the
// database. They verify the backup STATE MACHINE and the secrets handling. They do NOT prove that real Docker, a real
// PostgreSQL or NeonDB accepts these commands - see docs/BACKUP_AND_RESTORE.md for the real verification.
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { BackupRunner, type BackupStore, type RunnerConfig } from './backup-runner';

const TOC = [
  '210; 1259 1 TABLE public orders postgres',
  '211; 1259 2 TABLE public users postgres',
  '212; 1259 3 TABLE public products postgres',
  '300; 0 1 TABLE DATA public orders postgres',
  '301; 0 2 TABLE DATA public users postgres',
  '302; 0 3 TABLE DATA public products postgres',
].join('\n');

type Call = { cmd: string; args: string[]; stdinText?: string };

function setup(over: Partial<RunnerConfig> = {}, behave: (c: Call, o: any) => Promise<{ stdout: string }> | undefined = () => undefined, remoteStore?: any) {
  const calls: Call[] = [];
  const events: string[] = [];
  const store: BackupStore & { state: Record<string, any> } = {
    state: {},
    claim: async () => ({ id: 'r1' }),
    markSuccess: async (id, d) => { events.push('success'); store.state[id] = { status: 'SUCCESS', ...d }; },
    markFailed: async (id, e) => { events.push('failed'); store.state[id] = { status: 'FAILED', error: e }; },
    afterSuccess: async () => { events.push('retention'); },
    notifyFailure: async () => { events.push('notify'); },
  };
  const exec: any = async (cmd: string, args: string[], o: any) => {
    const call = { cmd, args, stdinText: o.stdinText };
    calls.push(call);
    const custom = behave(call, o);
    if (custom) return custom;
    const joined = args.join(' ');
    if (joined.includes('mktemp')) return { stdout: '/tmp/bikubuy-pgpass.AbC123' };
    if (joined.includes('show server_version_num')) return { stdout: '160004\n' };
    if (/pg_dump(?!.*--version)/.test(joined) || (cmd === 'pg_dump' && !args.includes('--version'))) {
      const file = o.stdoutFile ?? args[args.indexOf('--file') + 1];
      await fs.writeFile(file, Buffer.alloc(4096, 1));
      return { stdout: '' };
    }
    if (joined.includes('--version')) return { stdout: 'pg_dump (PostgreSQL) 17.2\n' };
    if (joined.includes('pg_restore --list') || (cmd === 'pg_restore' && args.includes('--list'))) return { stdout: TOC };
    if (joined.includes("table_type='BASE TABLE'")) return { stdout: '3\n' };
    if (joined.includes('count(*) from orders')) return { stdout: '12\n' };
    return { stdout: '' };
  };
  return { calls, events, store, exec, mk: async (kind: any = 'MANUAL') => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bk-'));
    const cfg: RunnerConfig = { mode: 'docker-exec', dir, timeoutMs: 5000, sourceUrl: 'postgresql://postgres:p%3Aa%5Css@localhost:5433/ecommerce?schema=public', dockerContainer: 'ecommerce_postgres', dockerPgPort: '5432', rehearsal: 'auto', ...over };
    const log = { log() {}, warn() {}, error() {} };
    return { dir, runner: new BackupRunner(cfg, { exec, store, log, remoteStore }), run: (k = kind) => new BackupRunner(cfg, { exec, store, log, remoteStore }).run(k) };
  } };
}
const files = (d: string) => fs.readdir(d);

describe('BackupRunner (simulated commands)', () => {
  it('docker mode: password goes to a temp .pgpass via stdin, never into any argument', async () => {
    const t = setup(); const { dir, run } = await t.mk();
    await run();
    const all = t.calls.map((c) => [c.cmd, ...c.args].join(' ')).join('\n');
    expect(all.includes('p:a\\ss')).toBe(false);
    expect(all.includes('p%3Aa')).toBe(false);
    const create = t.calls.find((c) => c.args.join(' ').includes('mktemp'))!;
    expect(create.stdinText).toBe('127.0.0.1:5432:*:postgres:p\\:a\\\\ss\n');
    expect(create.args.join(' ')).toContain('umask 077');
    expect(all).toContain('PGPASSFILE=/tmp/bikubuy-pgpass.AbC123');
    expect(all).toContain('rm -f /tmp/bikubuy-pgpass.AbC123');
    expect((await files(dir)).some((f) => f.endsWith('.partial'))).toBe(false);
  });
  it('removes the temporary credentials file even when the dump fails', async () => {
    const t = setup({}, (c) => (c.args.includes('pg_dump') && !c.args.includes('--version') ? Promise.reject(new Error('docker could not start: boom')) : undefined));
    const { run } = await t.mk();
    let failed = false; try { await run(); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(t.calls.some((c) => c.args.join(' ').includes('rm -f /tmp/bikubuy-pgpass.AbC123'))).toBe(true);
  });
  it('removes the credentials file and stops an orphaned pg_dump after a timeout', async () => {
    const t = setup({}, (c) => (c.args.includes('pg_dump') && !c.args.includes('--version') ? Promise.reject(new Error('docker timed out after 5s')) : undefined));
    const { run } = await t.mk();
    try { await run(); } catch { /* expected */ }
    expect(t.calls.some((c) => c.args.join(' ').includes('pkill -x pg_dump'))).toBe(true);
    expect(t.calls.some((c) => c.args.join(' ').includes('rm -f /tmp/bikubuy-pgpass'))).toBe(true);
  });
  it('publishes the final file only after verification and rehearsal, and records SUCCESS', async () => {
    const t = setup(); const { dir, run } = await t.mk('DAILY');
    const r = await run('DAILY');
    const f = await files(dir);
    expect(f.length).toBe(1);
    expect(f[0].endsWith('.dump')).toBe(true);
    expect(r.sha256.length).toBe(64);
    expect(t.store.state.r1.status).toBe('SUCCESS');
    expect(t.calls.some((c) => c.args.join(' ').includes('CREATE DATABASE bikubuy_rehearsal_'))).toBe(true);
    expect(t.calls.some((c) => c.args.join(' ').includes('DROP DATABASE IF EXISTS bikubuy_rehearsal_'))).toBe(true);
  });
  it('requires verified remote storage before SUCCESS and rehearses the downloaded verified artifact', async () => {
    let remotePath = ''; const remoteCalls: string[] = [];
    const remoteStore = {
      uploadBackup: async ({ file }: any) => { remoteCalls.push('upload'); const data = await fs.readFile(file); return { localPlainSha256: createHash('sha256').update(data).digest('hex'), localPlainBytes: data.length, manifest: { uploadStatus: 'UPLOADED' } }; },
      downloadVerified: async (_name: string, workDir: string) => { remoteCalls.push('download-verified'); await fs.mkdir(workDir, { recursive: true }); remotePath = path.join(workDir, 'verified.restore.dump'); const bytes = Buffer.alloc(4096, 1); await fs.writeFile(remotePath, bytes); return { file: remotePath, manifest: { originalSha256: createHash('sha256').update(bytes).digest('hex'), originalBytes: bytes.length } }; },
      deleteBackup: async () => undefined, listBackups: async () => [],
    };
    const t = setup({ remoteEnabled: true }, undefined, remoteStore); const { dir, run } = await t.mk('DAILY'); const result = await run('DAILY');
    expect(remoteCalls).toEqual(['upload', 'download-verified']); expect(result.restoreRehearsal).toBe('passed');
    expect(t.store.state.r1.status).toBe('SUCCESS'); expect(await fs.stat(path.join(dir, result.fileName))).toBeTruthy();
    expect(await fs.access(remotePath).then(() => false, () => true)).toBe(true);
  });
  it('cleans the downloaded remote archive when its manifest checksum does not match the upload', async () => {
    let remotePath = '';
    const remoteStore = {
      uploadBackup: async ({ file }: any) => { const data = await fs.readFile(file); return { localPlainSha256: createHash('sha256').update(data).digest('hex'), localPlainBytes: data.length, manifest: {} }; },
      downloadVerified: async (_name: string, workDir: string) => { await fs.mkdir(workDir, { recursive: true }); remotePath = path.join(workDir, 'mismatched.restore.dump'); await fs.writeFile(remotePath, Buffer.alloc(4096, 2)); return { file: remotePath, manifest: { originalSha256: '0'.repeat(64), originalBytes: 4096 } }; },
    };
    const t = setup({ remoteEnabled: true }, undefined, remoteStore); const { run } = await t.mk('DAILY');
    await expect(run('DAILY')).rejects.toThrow('does not match the local backup');
    expect(await fs.access(remotePath).then(() => false, () => true)).toBe(true);
    expect(t.store.state.r1.status).toBe('FAILED');
  });
  it('never records SUCCESS or publishes a local final file when remote upload fails', async () => {
    const remoteStore = { uploadBackup: async () => { throw new Error('R2 request failed after retries.'); }, downloadVerified: async () => { throw new Error('must not download'); } };
    const t = setup({ remoteEnabled: true }, undefined, remoteStore); const { dir, run } = await t.mk();
    let message = ''; try { await run(); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('R2 request failed'); expect(t.store.state.r1.status).toBe('FAILED'); expect(t.events).not.toContain('success'); expect(await files(dir)).toEqual([]);
  });
  it('fails (and publishes nothing) when the archive lacks a critical table', async () => {
    const t = setup({}, (c) => (c.args.join(' ').includes('pg_restore --list') ? Promise.resolve({ stdout: '300; 0 1 TABLE DATA public orders postgres' }) : undefined));
    const { dir, run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('users');
    expect(await files(dir)).toEqual([]);
    expect(t.store.state.r1.status).toBe('FAILED');
    expect(t.events.includes('notify')).toBe(true);
  });
  it('fails when the dump is empty / tiny', async () => {
    const t = setup({}, (c, o) => {
      if (c.args.includes('pg_dump') && !c.args.includes('--version')) return fs.writeFile(o.stdoutFile, 'x').then(() => ({ stdout: '' }));
      return undefined;
    });
    const { dir, run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('suspiciously small');
    expect(await files(dir)).toEqual([]);
  });
  it('a failed restore rehearsal fails the backup, removes the files and drops the scratch database', async () => {
    const t = setup({}, (c) => (c.args.includes('pg_restore') && c.args.includes('--exit-on-error') ? Promise.reject(new Error('pg_restore: error: boom')) : undefined));
    const { dir, run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('Restore rehearsal failed');
    expect(await files(dir)).toEqual([]);
    expect(t.store.state.r1.status).toBe('FAILED');
    expect(t.calls.some((c) => c.args.join(' ').includes('DROP DATABASE IF EXISTS bikubuy_rehearsal_'))).toBe(true);
  });
  it('fails when too few tables were restored', async () => {
    const t = setup({}, (c) => (c.args.join(' ').includes("table_type='BASE TABLE'") ? Promise.resolve({ stdout: '1\n' }) : undefined));
    const { run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('only 1 of 3 tables');
  });
  it('a retention failure after a good dump keeps SUCCESS and the file', async () => {
    const t = setup(); t.store.afterSuccess = async () => { throw new Error('disk busy'); };
    const { dir, run } = await t.mk();
    const r = await run();
    expect(t.store.state.r1.status).toBe('SUCCESS');
    expect((await files(dir))).toEqual([r.fileName]);
    expect(t.events.includes('failed')).toBe(false);
  });
  it('if recording SUCCESS fails, the published file is removed again and the run is FAILED', async () => {
    const t = setup(); t.store.markSuccess = async () => { throw new Error('db down'); };
    const { dir, run } = await t.mk();
    let failed = false; try { await run(); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(await files(dir)).toEqual([]);
    expect(t.store.state.r1.status).toBe('FAILED');
  });
  it('local mode: missing pg_dump gives an actionable message', async () => {
    const t = setup({ mode: 'local', rehearsal: 'off' }, (c) => (c.cmd === 'psql' ? Promise.resolve({ stdout: '160004' }) : c.cmd === 'pg_dump' ? Promise.reject(new Error('pg_dump could not start: spawn pg_dump ENOENT')) : undefined));
    const { run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('docker-exec');
  });
  it('local mode: client older than the server is refused before dumping (no silent fallback)', async () => {
    const t = setup({ mode: 'local', rehearsal: 'off' }, (c) => (c.cmd === 'psql' ? Promise.resolve({ stdout: '170002' }) : c.cmd === 'pg_dump' && c.args.includes('--version') ? Promise.resolve({ stdout: 'pg_dump (PostgreSQL) 16.4' }) : undefined));
    const { run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('PG_CLIENT_VERSION=17');
    expect(t.calls.some((c) => c.cmd === 'pg_dump' && c.args.includes('--file'))).toBe(false);
  });
  it('local mode: Neon pooled URL is dumped through the direct host with TLS, version asked from that same endpoint', async () => {
    let seenEnv: any[] = [];
    const t = setup({ mode: 'local', rehearsal: 'off', sourceUrl: 'postgresql://o:pw@ep-a-pooler.r.aws.neon.tech/neondb?sslmode=require&channel_binding=require' }, (c, o) => {
      seenEnv.push({ cmd: c.cmd, env: o.env });
      if (c.cmd === 'psql') return Promise.resolve({ stdout: '170002' });
      return undefined;
    });
    const { run } = await t.mk();
    await run();
    const dump = seenEnv.find((e) => e.cmd === 'pg_dump' && e.env?.PGHOST);
    const ver = seenEnv.find((e) => e.cmd === 'psql');
    expect(dump.env.PGHOST).toBe('ep-a.r.aws.neon.tech');
    expect(dump.env.PGSSLMODE).toBe('require');
    expect(ver.env.PGHOST).toBe('ep-a.r.aws.neon.tech');
    expect(ver.env.PGSSLMODE).toBe('require');
    expect(t.calls.some((c) => c.args.join(' ').includes('neon.tech') || c.args.join(' ').includes('pw'))).toBe(false);
  });
  it('local mode: refuses a rehearsal target that is the source database', async () => {
    const t = setup({ mode: 'local', rehearsal: 'auto', sourceUrl: 'postgresql://o:pw@localhost:5433/ecommerce', rehearsalUrl: 'postgresql://o:pw@localhost:5433/ecommerce' }, (c) => (c.cmd === 'psql' ? Promise.resolve({ stdout: '160004' }) : undefined));
    const { dir, run } = await t.mk();
    let msg = ''; try { await run(); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('same as the source');
    expect(await files(dir)).toEqual([]);
  });
  it('never leaks the password into the stored error', async () => {
    const t = setup({}, (c) => (c.args.includes('pg_dump') && !c.args.includes('--version') ? Promise.reject(new Error('failed for user with password p:a\\ss')) : undefined));
    const { run } = await t.mk();
    try { await run(); } catch { /* expected */ }
    expect(String(t.store.state.r1.error).includes('p:a\\ss')).toBe(false);
  });

  describe('restore rehearsal outcome is reported honestly', () => {
    it("docker mode with rehearsal on: result.restoreRehearsal is 'passed' (the archive was restored into a scratch DB)", async () => {
      const t = setup(); const { run } = await t.mk();
      const r = await run();
      expect(r.restoreRehearsal).toBe('passed');
      expect(t.calls.some((c) => c.args.join(' ').includes('CREATE DATABASE bikubuy_rehearsal_'))).toBe(true);
    });
    it("rehearsal OFF: the backup still succeeds as a validated archive but is reported 'skipped' and nothing is restored", async () => {
      const t = setup({ rehearsal: 'off' }); const { run } = await t.mk();
      const r = await run();
      expect(r.restoreRehearsal).toBe('skipped');
      expect(t.store.state.r1.status).toBe('SUCCESS');
      expect(t.calls.some((c) => c.args.join(' ').includes('CREATE DATABASE bikubuy_rehearsal_'))).toBe(false);
      expect(t.calls.some((c) => c.cmd === 'pg_restore' && !c.args.includes('--list'))).toBe(false);
    });
    it("local mode without BACKUP_REHEARSAL_URL: 'skipped' (no pg_restore into any database)", async () => {
      const t = setup({ mode: 'local', rehearsal: 'auto', rehearsalUrl: undefined, sourceUrl: 'postgresql://o:pw@localhost:5433/ecommerce' }, (c) => (c.cmd === 'psql' ? Promise.resolve({ stdout: '160004' }) : undefined));
      const { run } = await t.mk();
      const r = await run();
      expect(r.restoreRehearsal).toBe('skipped');
      expect(t.calls.some((c) => c.cmd === 'pg_restore' && !c.args.includes('--list'))).toBe(false);
    });
    it('a skipped rehearsal logs a warning that the archive was NOT restored', async () => {
      const t = setup({ rehearsal: 'off' });
      const warnings: string[] = [];
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bk-'));
      const cfg: RunnerConfig = { mode: 'docker-exec', dir, timeoutMs: 5000, sourceUrl: 'postgresql://postgres:pw@localhost:5433/ecommerce', dockerContainer: 'ecommerce_postgres', dockerPgPort: '5432', rehearsal: 'off' };
      await new BackupRunner(cfg, { exec: t.exec, store: t.store, log: { log() {}, warn: (m) => warnings.push(m), error() {} } }).run('MANUAL');
      expect(warnings.some((w) => /NOT restored/.test(w))).toBe(true);
    });
  });
});
