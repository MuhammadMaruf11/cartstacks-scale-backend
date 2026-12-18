/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 09B — service-level behaviour with TEST DOUBLES: a stub pg_dump executable, a stub Prisma ($queryRaw only) and a recording audit
// log. NO real PostgreSQL. Run with Jest (npm test) or offline: npm run test:db-backup-service
import { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbBackupService } from './db-backup.service';
// These are service tests with a fake pg_dump. Use a portable process double here; the real spawn behavior is covered
// separately by db-backup.exec tests and cannot execute the generated POSIX shell script on Windows.
jest.mock('./db-backup.exec', () => {
  const { readFileSync, writeFileSync } =
    jest.requireActual<typeof import('node:fs')>('node:fs');
  const { DbBackupError: BackupError } =
    jest.requireActual<typeof import('./db-backup.util')>('./db-backup.util');
  return {
    probePgDump: (file: string) => {
      let content: string;
      const configured = process.env.DB_BACKUP_PG_DUMP_PATH || file;
      try {
        content = readFileSync(configured, 'utf8');
      } catch {
        return Promise.reject(
          new BackupError(
            'TOOL_MISSING',
            'The PostgreSQL client tool pg_dump was not found on the server.',
          ),
        );
      }
      const version = content.match(
        /PostgreSQL\)\s([0-9]+(?:\.[0-9]+)*)/i,
      )?.[1];
      if (!version) {
        return Promise.reject(
          new BackupError(
            'TOOL_MISSING',
            'The configured pg_dump test tool did not report a version.',
          ),
        );
      }
      return Promise.resolve({
        major: Number(version.split('.')[0]),
        text: version,
        raw: `pg_dump (PostgreSQL) ${version}`,
      });
    },
    runPgDump: async (options: { file: string; args: string[] }) => {
      const content = readFileSync(
        process.env.DB_BACKUP_PG_DUMP_PATH || options.file,
        'utf8',
      );
      if (content.includes('password authentication failed')) {
        throw new BackupError('AUTH', 'Password authentication failed.');
      }
      const delay = content.match(/sleep ([0-9.]+)/)?.[1];
      if (delay) {
        await new Promise((resolve) =>
          setTimeout(resolve, Number(delay) * 1000),
        );
      }
      const output = options.args
        .find((arg) => arg.startsWith('--file='))
        ?.slice('--file='.length);
      if (!output) throw new BackupError('CONFIG', 'Missing test output path.');
      writeFileSync(output, 'PGDMP-fake');
      return { exitCode: 0 };
    },
  };
});

const PASSWORD = 'Sup3r$ecret!pw';
const URL_ = `postgresql://svc_user:${encodeURIComponent(PASSWORD)}@db.internal.example:5432/ecommerce?schema=public&sslmode=disable`;

function stub(dir: string, body: string, version = '16.4') {
  const p = join(dir, 'pg_dump');
  writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) ${version}"; exit 0; fi\nOUT=""\nfor a in "$@"; do case "$a" in --file=*) OUT="\${a#--file=}";; esac; done\n${body}\n`);
  chmodSync(p, 0o755);
  // Keep the configured executable path in the portable spelling accepted by pgDumpPathProblem().
  return p.replace(/\\/g, '/');
}
const GOOD = 'printf "PGDMP-fake" > "$OUT"; exit 0';
const BAD = `echo 'pg_dump: error: FATAL: password authentication failed for user "svc_user" postgresql://svc_user:${encodeURIComponent(PASSWORD)}@db.internal.example/ecommerce' >&2; exit 1`;

function make(body = GOOD, o: { audit?: (e: any) => any; url?: string | null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dbbsvc-root-'));
  const bin = mkdtempSync(join(tmpdir(), 'dbbsvc-bin-'));
  process.env.DB_BACKUP_DIR = root;
  process.env.DB_BACKUP_PG_DUMP_PATH = stub(bin, body);
  process.env.DB_BACKUP_MIN_FREE_MB = '0';
  if (o.url === null) { delete process.env.DB_BACKUP_DATABASE_URL; delete process.env.BACKUP_DATABASE_URL; delete process.env.DATABASE_URL; } else process.env.DB_BACKUP_DATABASE_URL = o.url ?? URL_;
  const audits: any[] = [];
  const auditLog = { record: async (e: any) => { if (o.audit) await o.audit(e); audits.push(e); } };
  const prisma = { $queryRaw: async () => [{ v: '160004', s: 5000n }] };
  const svc = new DbBackupService(prisma as any, auditLog as any);
  return { svc, audits, root, idle: () => (svc as any).engine.idle() as Promise<void> };
}
const status = (e: any) => e?.getStatus?.();
const rejectStatus = async (p: Promise<unknown>) => { try { await p; } catch (e) { return status(e); } return null; };

describe('DbBackupService (test doubles; no real PostgreSQL)', () => {
  it('refuses to start without the explicit confirmation and creates nothing', async () => {
    const { svc, root, audits } = make();
    expect(await rejectStatus(svc.start({ confirm: false }, 'u1'))).toBe(400);
    expect(await rejectStatus(svc.start({ confirm: undefined as any }, 'u1'))).toBe(400);
    expect(await rejectStatus(svc.start({} as any, 'u1'))).toBe(400);
    expect(existsSync(join(root, '.jobs')) ? readdirSync(join(root, '.jobs')).length : 0).toBe(0);
    expect(audits.length).toBe(0);
  });

  it('start returns a QUEUED job at once, then it completes; list/get show honest state and metadata', async () => {
    const { svc, idle } = make();
    const job = await svc.start({ confirm: true }, 'admin-1');
    expect(job.status).toBe('QUEUED');
    expect(job.complete).toBe(false);
    expect(job.downloadable).toBe(false);
    await idle();
    const done = await svc.get(job.id);
    expect(done).toMatchObject({ status: 'COMPLETED', complete: true, downloadable: true, backupType: 'FULL_DATABASE', format: 'pg_dump-custom', tool: 'pg_dump', database: 'ecommerce', toolVersion: '16.4', serverVersion: '16.4', requestedBy: 'admin-1' });
    expect(done.integrity.checksum).toMatchObject({ status: 'GENERATED', algorithm: 'SHA-256', bytes: 10 });
    expect(done.integrity.verification.status).toBe('NOT_VERIFIED');
    expect(done.integrity.verified).toBe(false);
    expect(done.sizeBytes).toBe(10);
    const list = await svc.list(1, 10);
    expect(list.total).toBe(1);
    expect(list.items[0].id).toBe(job.id);
    expect(list.running).toBe(false);
  });

  it('a second start while one is running is a 409 and creates no second job', async () => {
    const { svc, idle } = make('sleep 0.4; printf PGDMP > "$OUT"');
    await svc.start({ confirm: true }, 'u1');
    expect(await rejectStatus(svc.start({ confirm: true }, 'u2'))).toBe(409);
    await idle();
    expect((await svc.list(1, 10)).total).toBe(1);
  });

  it('a failed backup is FAILED, never downloadable, retry works, and nothing sensitive is exposed', async () => {
    const { svc, idle, audits } = make(BAD);
    const job = await svc.start({ confirm: true }, 'admin-1');
    await idle();
    const f = await svc.get(job.id);
    expect(f).toMatchObject({ status: 'FAILED', complete: false, downloadable: false, failureCode: 'AUTH' });
    const text = JSON.stringify([f, await svc.list(1, 10), audits]);
    for (const bad of [PASSWORD, encodeURIComponent(PASSWORD), 'svc_user', 'db.internal.example', 'postgresql://']) expect(text.includes(bad)).toBe(false);
    expect(await rejectStatus(svc.download(job.id, 'admin-1'))).toBe(404);
    expect(audits.find((a) => a.action === 'db_backup.download')).toBeUndefined();
    // retry (a new job) is accepted after a failure
    const again = await svc.start({ confirm: true }, 'admin-1');
    await idle();
    expect(again.id).not.toBe(job.id);
  });

  it('writes audit events for creation, completion, failure and download (ids/outcome only)', async () => {
    const ok = make();
    const job = await ok.svc.start({ confirm: true }, 'admin-1');
    await ok.idle();
    const d = await ok.svc.download(job.id, 'admin-2');
    d.stream.destroy();
    const actions = ok.audits.map((a) => a.action);
    expect(actions).toEqual(['db_backup.create', 'db_backup.completed', 'db_backup.download']);
    expect(ok.audits[0]).toMatchObject({ actorId: 'admin-1', module: 'db-backup', entityId: job.id });
    expect(ok.audits[2]).toMatchObject({ actorId: 'admin-2', module: 'db-backup', entityId: job.id });
    expect(d.fileName).toBe(`${job.id}.dump`);
    const bad = make(BAD);
    const j2 = await bad.svc.start({ confirm: true }, 'admin-1');
    await bad.idle();
    const fail = bad.audits.find((a) => a.action === 'db_backup.failed');
    expect(fail).toMatchObject({ actorId: 'admin-1', module: 'db-backup', entityId: j2.id });
    expect(fail.after.failureCode).toBe('AUTH');
  });

  it('an audit-log outage never breaks or hides the backup', async () => {
    const { svc, idle } = make(GOOD, { audit: async () => { throw new Error('audit db down'); } });
    const job = await svc.start({ confirm: true }, 'u1');
    await idle();
    expect((await svc.get(job.id)).status).toBe('COMPLETED');
  });

  it('start with no configured database is a 503 (audited as a failure) and creates nothing', async () => {
    const { svc, root, audits } = make(GOOD, { url: null });
    expect(await rejectStatus(svc.start({ confirm: true }, 'u1'))).toBe(503);
    expect(readdirSync(root).filter((n) => /^\d{4}$/.test(n))).toEqual([]);
    expect(audits[0]).toMatchObject({ action: 'db_backup.failed' });
  });

  it('download: unknown, malformed, traversal and not-yet-complete ids are 404; nothing is audited for them', async () => {
    const { svc, idle, audits } = make('sleep 0.4; printf PGDMP > "$OUT"');
    for (const id of ['nope', '../../etc/passwd', 'DBB-20261205-ZZZZZZ', 'DBB-20261205-0A0B0C', '']) {
      expect(await rejectStatus(svc.download(id, 'u1'))).toBe(404);
      expect(await rejectStatus(svc.get(id))).toBe(404);
    }
    const job = await svc.start({ confirm: true }, 'u1');
    expect(await rejectStatus(svc.download(job.id, 'u1'))).toBe(404); // QUEUED/RUNNING
    await idle();
    expect(audits.filter((a) => a.action === 'db_backup.download').length).toBe(0);
  });

  it('refuses to stream an archive whose contents no longer match the recorded checksum', async () => {
    const { svc, idle, root } = make();
    const job = await svc.start({ confirm: true }, 'admin-1');
    await idle();
    const dump = join(root, job.id.slice(4, 8), job.id.slice(8, 10), job.id, 'database.dump');
    chmodSync(dump, 0o600);
    writeFileSync(dump, 'tampered archive');
    expect(await rejectStatus(svc.download(job.id, 'admin-1'))).toBe(422);
  });

  it('health reports tool, versions and readiness without paths or credentials; a missing tool is a problem', async () => {
    const good = make();
    const h = await good.svc.health();
    expect(h).toMatchObject({ ready: true, format: 'pg_dump-custom', database: 'ecommerce', tool: { available: true, version: '16.4' }, server: { version: '16.4' }, compatible: true, storage: { writable: true } });
    const text = JSON.stringify(h);
    for (const bad of [PASSWORD, 'svc_user', 'db.internal.example', good.root, 'postgresql://']) expect(text.includes(bad)).toBe(false);
    process.env.DB_BACKUP_PG_DUMP_PATH = '/nonexistent/pg_dump';
    const missing = new DbBackupService({ $queryRaw: async () => [{ v: '160004', s: 1n }] } as any, { record: async () => undefined } as any);
    const m = await missing.health();
    expect(m.ready).toBe(false);
    expect(m.problems.join(' ')).toMatch(/pg_dump was not found/);
  });
});
