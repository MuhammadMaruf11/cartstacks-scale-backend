// SIMULATED / unit-level tests (no PostgreSQL, Docker or real pg_dump is used). They cover authorization metadata and
// the RolesGuard decision, download file-name safety, and that no server path leaks through diagnostics or errors.
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { BackupRunner, type BackupStore } from './backup-runner';
import { BackupsController } from './backups.controller';
import { BackupsService, SAFE_BACKUP_FILE } from './backups.service';
import { backupFileName } from './backup.util';

const ctx = (role: Role | undefined, handler: (...a: any[]) => any) =>
  ({
    getHandler: () => handler,
    getClass: () => BackupsController,
    switchToHttp: () => ({ getRequest: () => ({ user: role ? { role } : undefined }) }),
  }) as any;

describe('Backups authorization (global role and permission guards, not UI visibility)', () => {
  const guard = new RolesGuard(new Reflector());
  const handlers = ['list', 'health', 'run', 'download'] as const;

  it('the controller requires the admin tier plus system.db_backup and no route is public', () => {
    expect(Reflect.getMetadata(ROLES_KEY, BackupsController)).toEqual([Role.SUPER_ADMIN, Role.ADMIN]);
    for (const h of handlers) {
      const fn = BackupsController.prototype[h];
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, fn)).toBeUndefined();
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, BackupsController)).toBeUndefined();
      expect(Reflect.getMetadata(PERMISSIONS_KEY, fn)).toEqual(['system.db_backup']);
    }
  });

  it.each(handlers)('%s: role restrictions remain explicit for each scheduled-backup operation', (h) => {
    const fn = BackupsController.prototype[h];
    expect(guard.canActivate(ctx(Role.SUPER_ADMIN, fn))).toBe(true);
    if (h === 'run') {
      expect(() => guard.canActivate(ctx(Role.ADMIN, fn))).toThrow(ForbiddenException);
    } else {
      expect(guard.canActivate(ctx(Role.ADMIN, fn))).toBe(true);
    }
    for (const r of [Role.STAFF, Role.CUSTOMER, undefined])
      expect(() => guard.canActivate(ctx(r, fn))).toThrow(ForbiddenException);
  });

  it('an Admin is denied without system.db_backup and admitted only when that exact permission is granted', async () => {
    const fn = BackupsController.prototype.list;
    let granted = false;
    const permissions = { userHasAnyPermission: jest.fn(async (_id: string, keys: string[]) => keys.includes('system.db_backup') && granted) };
    const guard = new PermissionsGuard(new Reflector(), permissions as any);
    const context = (user: any) => ({ getHandler: () => fn, getClass: () => BackupsController, switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;
    await expect(guard.canActivate(context({ id: 'admin-1', role: Role.ADMIN }))).rejects.toThrow(ForbiddenException);
    granted = true;
    await expect(guard.canActivate(context({ id: 'admin-1', role: Role.ADMIN }))).resolves.toBe(true);
  });
});

describe('Backup download file-name safety', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bk-sec-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const make = (record: any) => {
    const prisma: any = { backupRecord: { findUnique: jest.fn(async () => record) } };
    const config: any = { get: (k: string) => (k === 'BACKUP_DIR' ? dir : undefined) };
    return new BackupsService(prisma, config, {} as any);
  };

  it('accepts exactly what backupFileName() generates', () => {
    for (const k of ['DAILY', 'WEEKLY', 'MANUAL']) expect(SAFE_BACKUP_FILE.test(backupFileName(k))).toBe(true);
  });

  it('serves a generated file from BACKUP_DIR', async () => {
    const fileName = backupFileName('MANUAL');
    await fs.writeFile(path.join(dir, fileName), 'data');
    const out = await make({ status: 'SUCCESS', fileName, deletedAt: null }).openForDownload('id');
    expect(out.fileName).toBe(fileName);
    out.stream.destroy();
  });

  it.each([
    '../../etc/passwd',
    '..\\..\\secret.dump',
    '/etc/passwd',
    'bikubuy-manual-2026.dump/../../x',
    'x.dump"; evil=1',
    'bikubuy-manual-2026\r\nSet-Cookie: a=b.dump',
    'other.dump',
    'bikubuy-manual-2026.dump.partial',
  ])('rejects the unsafe stored name %j with 404', async (fileName) => {
    await expect(make({ status: 'SUCCESS', fileName, deletedAt: null }).openForDownload('id')).rejects.toThrow(
      'Backup not available',
    );
  });

  it('rejects failed, running, removed or missing records', async () => {
    const fileName = backupFileName('MANUAL');
    for (const rec of [
      { status: 'FAILED', fileName, deletedAt: null },
      { status: 'RUNNING', fileName, deletedAt: null },
      { status: 'SUCCESS', fileName, deletedAt: new Date() },
      null,
    ])
      await expect(make(rec).openForDownload('id')).rejects.toThrow('Backup not available');
  });
});

describe('No internal server paths in diagnostics or stored errors', () => {
  it('selfCheck does not return the backup directory or the raw fs error', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'bk-path-'));
    const blocker = path.join(base, 'a-file');
    await fs.writeFile(blocker, 'x');
    const dir = path.join(blocker, 'sub'); // mkdir under a regular file -> ENOTDIR
    const prisma: any = { backupRecord: { findFirst: jest.fn(async () => null) } };
    const config: any = {
      get: (k: string) => (k === 'BACKUP_DIR' ? dir : k === 'DATABASE_URL' ? 'postgres://u:p@db:5432/app' : undefined),
    };
    const svc = new BackupsService(prisma, config, {} as any);
    jest.spyOn(svc as any, 'runner').mockReturnValue({ probe: async () => ({ problems: [], info: {} }) });
    const res = await svc.selfCheck();
    const text = JSON.stringify(res);
    expect(res.ok).toBe(false);
    expect(text).not.toContain(dir);
    expect(text).not.toContain(base);
    expect(res).not.toHaveProperty('dir');
    await fs.rm(base, { recursive: true, force: true });
  });

  it('a failed run stores/returns an error without the backup directory, and still cleans up and notifies', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bk-run-'));
    const events: string[] = [];
    let stored = '';
    const store: BackupStore = {
      claim: async () => ({ id: 'r1' }),
      markSuccess: async () => undefined,
      markFailed: async (_id, e) => {
        stored = e;
        events.push('failed');
      },
      afterSuccess: async () => undefined,
      notifyFailure: async () => {
        events.push('notify');
      },
    };
    const exec: any = async () => {
      throw new Error(`pg_dump: error: could not open output file "${dir}/x.partial": Permission denied`);
    };
    const runner = new BackupRunner(
      { mode: 'local', dir, timeoutMs: 1000, sourceUrl: 'postgres://u:pw1234@db:5432/app', dockerContainer: '', dockerPgPort: '5432', rehearsal: 'off' },
      { exec, store, log: { log: () => undefined, warn: () => undefined, error: () => undefined } },
    );
    const err: Error = await runner.run('MANUAL').catch((e) => e);
    expect(err.message).not.toContain(dir);
    expect(stored).not.toContain(dir);
    expect(stored).toContain('[backup dir]');
    expect(events).toEqual(['failed', 'notify']);
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.partial'))).toEqual([]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('the restore hint is all-or-nothing and never suggests --clean over a live database', async () => {
    const prisma: any = {
      backupRecord: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), findFirst: jest.fn(async () => null) },
    };
    const svc = new BackupsService(prisma, { get: () => undefined } as any, {} as any);
    const { restore } = await svc.list();
    expect(restore).toContain('--single-transaction');
    expect(restore).toContain('--exit-on-error');
    expect(restore).not.toContain('--clean');
    expect(restore).not.toMatch(/\.md/);
  });
});
