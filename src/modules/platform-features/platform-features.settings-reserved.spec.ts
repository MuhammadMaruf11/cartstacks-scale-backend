/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
/**
 * The feature configuration lives in site_settings under a RESERVED key. The generic /settings API (Admin + Super Admin) must not be a
 * back door around the registry, the protected-module rules or the audit trail. Real SettingsService, stand-in Prisma/Redis.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { SettingsService } from '../settings/settings.service';
import {
  FEATURE_CONFIG_KEY,
  PLATFORM_KEY_PREFIX,
  isReservedPlatformKey,
} from './feature-keys';

function make() {
  const store = new Map<string, unknown>([
    [
      FEATURE_CONFIG_KEY,
      {
        v: 1,
        revision: 4,
        modules: { newsletter: { enabled: false } },
        flags: {},
        ui: {},
      },
    ],
    ['basic_information', { name: 'Shop' }],
  ]);
  const siteSetting: any = {
    findUnique: jest.fn(({ where }: any) =>
      Promise.resolve(
        store.has(where.key)
          ? { key: where.key, value: store.get(where.key) }
          : null,
      ),
    ),
    // like the real query it excludes only the vault prefix; the platform row must be removed by the service itself
    findMany: jest.fn(({ where }: any) =>
      Promise.resolve(
        [...store.keys()]
          .filter((k) => !k.startsWith(where.NOT.key.startsWith))
          .map((k) => ({ key: k, value: store.get(k) })),
      ),
    ),
    upsert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
  const prisma: any = { siteSetting, $transaction: jest.fn() };
  const redis: any = {
    getOrSet: jest.fn(
      async (_k: string, _t: number, l: () => Promise<unknown>) => l(),
    ),
    del: jest.fn(),
  };
  return { svc: new SettingsService(prisma, redis), siteSetting, store };
}

describe('reserved platform namespace in the generic settings API', () => {
  it('recognises the prefix', () => {
    expect(isReservedPlatformKey(FEATURE_CONFIG_KEY)).toBe(true);
    expect(isReservedPlatformKey(`${PLATFORM_KEY_PREFIX}anything`)).toBe(true);
    expect(isReservedPlatformKey('basic_information')).toBe(false);
    expect(isReservedPlatformKey(undefined)).toBe(false);
  });
  it('upsert is forbidden and writes nothing', async () => {
    const { svc, siteSetting } = make();
    await expect(
      svc.upsert(
        {
          key: FEATURE_CONFIG_KEY,
          value: { modules: { orders: { enabled: false } } },
        } as any,
        'SUPER_ADMIN',
        'u',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(siteSetting.upsert).not.toHaveBeenCalled();
  });
  it('update, remove and read answer 404 as if the key did not exist; nothing is changed or revealed', async () => {
    const { svc, siteSetting, store } = make();
    await expect(
      svc.update(
        FEATURE_CONFIG_KEY,
        { value: { x: 1 } } as any,
        'SUPER_ADMIN',
        'u',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      svc.remove(FEATURE_CONFIG_KEY, 'SUPER_ADMIN', 'u'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.findByKey(FEATURE_CONFIG_KEY)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(siteSetting.update).not.toHaveBeenCalled();
    expect(siteSetting.delete).not.toHaveBeenCalled();
    expect(store.has(FEATURE_CONFIG_KEY)).toBe(true);
  });
  it('findAll never lists the reserved row; ordinary settings are still listed', async () => {
    const { svc } = make();
    const r = await svc.findAll();
    expect(r.data.map((d: { key: string }) => d.key)).toEqual([
      'basic_information',
    ]);
    expect(r.meta.total).toBe(1);
  });
  it('the public route cannot serve it (not on the allowlist)', async () => {
    const { svc } = make();
    await expect(
      svc.findPublicByKey(FEATURE_CONFIG_KEY),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('ordinary settings keep working', async () => {
    const { svc } = make();
    expect(await svc.findByKey('basic_information')).toEqual({
      key: 'basic_information',
      value: { name: 'Shop' },
    });
  });
});
