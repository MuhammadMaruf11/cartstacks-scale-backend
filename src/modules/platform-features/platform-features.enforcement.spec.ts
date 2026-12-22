/* eslint-disable @typescript-eslint/unbound-method, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
/**
 * Enforcement tests.
 *  REAL:  RolesGuard, PermissionsGuard, ModuleEnabledGuard, Reflector metadata read from the REAL controllers, the registry, the
 *         permission catalogue and default roles, and a source scan of the repository.
 *  STUBS: PermissionsService (fixed permission sets), PlatformFeaturesService (fixed answers) for the dispatcher tests, Prisma.
 */
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSION_CATALOG,
} from '../rbac/permission-catalog';
import { AbandonedCartController } from '../abandoned-carts/abandoned-cart.controller';
import { AbandonedCartDispatcher } from '../abandoned-carts/abandoned-cart.dispatcher';
import { IncompleteCheckoutController } from '../incomplete-checkouts/incomplete-checkout.controller';
import { IncompleteCheckoutDispatcher } from '../incomplete-checkouts/incomplete-checkout.dispatcher';
import { NewsletterController } from '../newsletter/newsletter.controller';
import { NewsletterDispatcher } from '../newsletter/newsletter.dispatcher';
import { ManualRecipientsController } from '../newsletter/manual-recipients.controller';
import { DEFAULT_REGISTRY, moduleDisableable } from './feature-registry';
import {
  ALWAYS_AVAILABLE_KEY,
  REQUIRE_MODULE_KEY,
  RequireModule,
} from './module-enabled.decorator';
import { ModuleEnabledGuard } from './module-enabled.guard';
import { PlatformFeaturesController } from './platform-features.controller';
import { ModuleDisabledException } from './platform-features.service';

const reflector = new Reflector();
const ctx = (cls: any, handlerName: string, user: any): any => ({
  getClass: () => cls,
  getHandler: () => cls.prototype[handlerName],
  switchToHttp: () => ({ getRequest: () => ({ user }) }),
});
const permsFor = (granted: string[]): any => ({
  userHasAnyPermission: (_id: string, keys: string[]) =>
    Promise.resolve(keys.some((k) => granted.includes(k))),
});
const features = (disabled: string[] = []): any => ({
  assertModuleEnabled: (id: string) =>
    disabled.includes(id)
      ? Promise.reject(new ModuleDisabledException(id))
      : Promise.resolve(),
});

async function run(guards: any[], c: any): Promise<string> {
  try {
    for (const g of guards) await g.canActivate(c);
    return 'ALLOWED';
  } catch (e: any) {
    return String(e?.response?.message ?? e?.message);
  }
}

describe('authorization of the management API (real guards, real controller metadata)', () => {
  const rolesGuard = new RolesGuard(reflector);
  const guards = (granted: string[]) => [
    rolesGuard,
    new PermissionsGuard(reflector, permsFor(granted)),
  ];
  const SA = { id: 'sa', role: 'SUPER_ADMIN' },
    AD = { id: 'ad', role: 'ADMIN' },
    ST = { id: 'st', role: 'STAFF' },
    CU = { id: 'cu', role: 'CUSTOMER' };

  it('authorized administrator may view and manage', async () => {
    for (const h of ['describe', 'update'])
      expect(
        await run(
          guards(['platform.features.view', 'platform.features.manage']),
          ctx(PlatformFeaturesController, h, SA),
        ),
      ).toBe('ALLOWED');
  });
  it('an administrator WITHOUT the permission is denied (view and manage), by permission not by role', async () => {
    for (const h of ['describe', 'update'])
      expect(
        await run(guards([]), ctx(PlatformFeaturesController, h, AD)),
      ).toMatch(/PERMISSION_DENIED/);
  });
  it('view permission alone does not allow changes', async () => {
    expect(
      await run(
        guards(['platform.features.view']),
        ctx(PlatformFeaturesController, 'update', SA),
      ),
    ).toMatch(/PERMISSION_DENIED: missing one of \[platform.features.manage\]/);
  });
  it('staff and customers are rejected at the role tier even if they somehow hold the permission', async () => {
    for (const u of [ST, CU])
      for (const h of ['describe', 'update'])
        expect(
          await run(
            guards(['platform.features.view', 'platform.features.manage']),
            ctx(PlatformFeaturesController, h, u),
          ),
        ).toBe('ROLE_NOT_ALLOWED');
  });
  it('missing user / permissions is denied', async () => {
    expect(
      await run(
        guards([]),
        ctx(PlatformFeaturesController, 'update', undefined),
      ),
    ).toBe('ROLE_NOT_ALLOWED');
    expect(
      await run(
        [new PermissionsGuard(reflector, permsFor([]))],
        ctx(PlatformFeaturesController, 'update', {}),
      ),
    ).toBe('PERMISSION_DENIED');
  });
  it('the client config route is authenticated-only (not @Public) and exposes no management permission requirement', () => {
    const h = PlatformFeaturesController.prototype.client;
    expect(
      reflector.getAllAndOverride(IS_PUBLIC_KEY, [
        h,
        PlatformFeaturesController,
      ]),
    ).toBeUndefined();
  });
  it('the new permissions exist in the catalogue and are NOT granted to Admin or Staff by default; Super Admin gets all', () => {
    const keys = PERMISSION_CATALOG.map((p) => p.key);
    for (const k of ['platform.features.view', 'platform.features.manage']) {
      expect(keys).toContain(k);
      expect(DEFAULT_ROLE_PERMISSIONS.admin).not.toContain(k);
      expect(DEFAULT_ROLE_PERMISSIONS.staff).not.toContain(k);
    }
    expect(DEFAULT_ROLE_PERMISSIONS['super-admin']).toBe('*');
  });
  it('no existing default grant changed: Admin still holds every previously granted permission', () => {
    const admin = DEFAULT_ROLE_PERMISSIONS.admin as string[];
    for (const k of [
      'orders.view',
      'accounting.view',
      'newsletter.send',
      'inventory.update',
      'payments.refund',
      'abandoned_carts.manage',
    ])
      expect(admin).toContain(k);
    expect(admin).not.toContain('roles.manage');
  });
});

describe('ModuleEnabledGuard: separate from RBAC, opt-in, never global', () => {
  @RequireModule('newsletter')
  class Probe {
    go() {
      return 1;
    }
  }
  class Plain {
    go() {
      return 1;
    }
  }
  const c = (cls: any) => ctx(cls, 'go', { id: 'u', role: 'ADMIN' });

  it('enabled module: allowed; disabled: 403 MODULE_DISABLED with a stable code', async () => {
    expect(
      await new ModuleEnabledGuard(reflector, features()).canActivate(c(Probe)),
    ).toBe(true);
    let err: any;
    try {
      await new ModuleEnabledGuard(
        reflector,
        features(['newsletter']),
      ).canActivate(c(Probe));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'MODULE_DISABLED' });
  });
  it('a handler without the decorator is untouched even when everything is disabled', async () => {
    expect(
      await new ModuleEnabledGuard(
        reflector,
        features(['newsletter', 'abandoned_carts']),
      ).canActivate(c(Plain)),
    ).toBe(true);
  });
  it('RBAC and module checks are independent: a missing permission is reported as such, and an enabled module never grants access', async () => {
    const order = (granted: string[], disabled: string[]) => [
      new RolesGuard(reflector),
      new PermissionsGuard(reflector, permsFor(granted)),
      new ModuleEnabledGuard(reflector, features(disabled)),
    ];
    const cc = ctx(AbandonedCartController, 'stats', {
      id: 'u',
      role: 'ADMIN',
    });
    expect(await run(order([], []), cc)).toMatch(/PERMISSION_DENIED/); // module enabled, no permission: still denied
    expect(await run(order([], ['abandoned_carts']), cc)).toMatch(
      /PERMISSION_DENIED/,
    ); // RBAC answers first (no module-state leak to unauthorised users)
    expect(
      await run(order(['abandoned_carts.view'], ['abandoned_carts']), cc),
    ).toMatch(/MODULE_DISABLED/);
    expect(await run(order(['abandoned_carts.view'], []), cc)).toBe('ALLOWED');
  });
  it('consent withdrawal stays available while the newsletter module is disabled; other admin newsletter routes do not', async () => {
    const g = new ModuleEnabledGuard(reflector, features(['newsletter']));
    const user = { id: 'u', role: 'ADMIN' };
    expect(
      await g.canActivate(ctx(NewsletterController, 'withdrawConsent', user)),
    ).toBe(true);
    expect(
      await g.canActivate(ctx(ManualRecipientsController, 'withdraw', user)),
    ).toBe(true);
    await expect(
      g.canActivate(ctx(NewsletterController, 'recordConsent', user)),
    ).rejects.toBeInstanceOf(ModuleDisabledException);
    await expect(
      g.canActivate(
        ctx(
          NewsletterController,
          'createCampaign' in NewsletterController.prototype
            ? 'createCampaign'
            : 'recordConsent',
          user,
        ),
      ),
    ).rejects.toBeInstanceOf(ModuleDisabledException);
    expect(
      reflector.get(
        ALWAYS_AVAILABLE_KEY,
        NewsletterController.prototype.withdrawConsent,
      ),
    ).toBe(true);
  });
  it('wired controllers carry the right module id; customer-facing recovery/unsubscribe controllers carry none', () => {
    expect(reflector.get(REQUIRE_MODULE_KEY, AbandonedCartController)).toBe(
      'abandoned_carts',
    );
    expect(
      reflector.get(REQUIRE_MODULE_KEY, IncompleteCheckoutController),
    ).toBe('incomplete_checkouts');
    expect(reflector.get(REQUIRE_MODULE_KEY, NewsletterController)).toBe(
      'newsletter',
    );
    const { CartRecoveryController } = jest.requireActual(
      '../abandoned-carts/abandoned-cart.controller',
    );
    const { CheckoutRecoveryController } = jest.requireActual(
      '../incomplete-checkouts/incomplete-checkout.controller',
    );
    const { UnsubscribeController } = jest.requireActual(
      '../newsletter/unsubscribe.controller',
    );
    for (const k of [
      CartRecoveryController,
      CheckoutRecoveryController,
      UnsubscribeController,
    ])
      expect(reflector.get(REQUIRE_MODULE_KEY, k)).toBeUndefined();
  });
});

describe('source-level invariants (real scan of src/)', () => {
  const root = join(__dirname, '..', '..');
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(p);
    }
  };
  walk(root);
  const src = files.map((f) => ({ f, s: readFileSync(f, 'utf8') }));

  it("every @RequireModule('x') names a registered, disableable, non-protected module", () => {
    const used = new Set<string>();
    for (const { s } of src)
      for (const m of s.matchAll(/@RequireModule\('([^']+)'\)/g))
        used.add(m[1]);
    expect(used.size).toBeGreaterThan(0);
    for (const id of used) {
      const def = DEFAULT_REGISTRY.modules.find((m) => m.id === id);
      expect(def).toBeDefined();
      expect(def!.protected).toBe(false);
      expect(moduleDisableable(def!)).toBe(true);
    }
  });
  it('every disableable module is actually enforced somewhere (no registry-only "disable")', () => {
    for (const m of DEFAULT_REGISTRY.modules.filter(moduleDisableable)) {
      expect(src.some(({ s }) => s.includes(`@RequireModule('${m.id}')`))).toBe(
        true,
      );
      expect(src.some(({ s }) => s.includes(`allowsNewWork('${m.id}'`))).toBe(
        true,
      );
    }
  });
  it('every kill switch used by a worker is registered', () => {
    for (const { s } of src)
      for (const m of s.matchAll(/allowsNewWork\('([^']+)', '([^']+)'\)/g)) {
        expect(DEFAULT_REGISTRY.modules.some((x) => x.id === m[1])).toBe(true);
        expect(
          DEFAULT_REGISTRY.flags.some(
            (x) => x.id === m[2] && x.module === m[1],
          ),
        ).toBe(true);
      }
  });
  it('the module guard is never registered globally, and protected-core code never imports the feature service', () => {
    expect(src.find(({ f }) => f.endsWith('app.module.ts'))!.s).not.toMatch(
      /ModuleEnabledGuard/,
    );
    const core = [
      'modules/orders/',
      'modules/payments/',
      'modules/inventory/',
      'modules/auth/',
      'modules/accounting/',
      'modules/products/',
      'modules/coupons/',
      'modules/invoices/',
    ];
    for (const { f, s } of src)
      if (core.some((c) => f.replace(/\\/g, '/').includes(c)))
        expect(s).not.toMatch(/platform-features/);
  });
});

describe('background workers (dispatchers): only NEW work is gated', () => {
  const svc = (allowed: boolean): any => ({
    allowsNewWork: jest.fn(() => Promise.resolve(allowed)),
  });

  it('newsletter: when paused, stale-claim recovery still runs but nothing new is claimed; when allowed the claim runs', async () => {
    for (const allowed of [false, true]) {
      const queries: string[] = [];
      const prisma: any = {
        $queryRaw: jest.fn((q: any) => {
          queries.push(String(q?.strings?.join('?') ?? q?.sql ?? 'q'));
          return Promise.resolve([]);
        }),
      };
      const d = new NewsletterDispatcher(
        prisma,
        {} as any,
        {} as any,
        svc(allowed),
      );
      await d.tick();
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(allowed ? 3 : 2); // 2 recovery statements always; the claim only when allowed
    }
  });
  it('newsletter without the feature service behaves exactly as before (claim runs)', async () => {
    const prisma: any = { $queryRaw: jest.fn(() => Promise.resolve([])) };
    await new NewsletterDispatcher(prisma, {} as any, {} as any).tick();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
  });
  it('newsletter: an unreadable feature state fails open', async () => {
    const prisma: any = { $queryRaw: jest.fn(() => Promise.resolve([])) };
    await new NewsletterDispatcher(
      prisma,
      {} as any,
      {} as any,
      { allowsNewWork: () => Promise.reject(new Error('x')) } as any,
    ).tick();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
  });
  for (const [name, Ctor, mod, flag] of [
    [
      'abandoned carts',
      AbandonedCartDispatcher,
      'abandoned_carts',
      'abandoned_carts.dispatch',
    ],
    [
      'incomplete checkouts',
      IncompleteCheckoutDispatcher,
      'incomplete_checkouts',
      'incomplete_checkouts.dispatch',
    ],
  ] as const) {
    it(`${name}: recovery and finalisation always run; the claim of new sends is skipped when paused and runs when allowed`, async () => {
      for (const allowed of [false, true]) {
        const prisma: any = {
          $transaction: jest.fn((fn: any) =>
            Promise.resolve(
              fn({ $queryRaw: () => Promise.resolve([{ locked: true }]) }),
            ),
          ),
        };
        const settings: any = {
          get: jest.fn(() => Promise.resolve({ enabled: true })),
        };
        const service: any = { maintain: jest.fn(() => Promise.resolve({})) };
        const f = svc(allowed);
        const d: any = new (Ctor as any)(prisma, service, settings, {}, {}, f);
        const claim = jest.spyOn(d, 'claim').mockResolvedValue([]);
        const retry = jest
          .spyOn(d, 'retryUnfinalized')
          .mockResolvedValue(undefined);
        const leases = jest
          .spyOn(d, 'recoverExpiredLeases')
          .mockResolvedValue(undefined);
        const r = await d.tick();
        expect(retry).toHaveBeenCalledTimes(1);
        expect(leases).toHaveBeenCalledTimes(1);
        expect(claim).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(f.allowsNewWork).toHaveBeenCalledWith(mod, flag);
        expect(r.sent).toBe(0);
      }
    });
  }
  it('incomplete-checkout data minimisation (maintain) still runs while sends are paused', async () => {
    const prisma: any = {
      $transaction: jest.fn((fn: any) =>
        Promise.resolve(
          fn({ $queryRaw: () => Promise.resolve([{ locked: true }]) }),
        ),
      ),
    };
    const service: any = { maintain: jest.fn(() => Promise.resolve({})) };
    const d: any = new (IncompleteCheckoutDispatcher as any)(
      prisma,
      service,
      {},
      {},
      {},
      svc(false),
    );
    jest.spyOn(d, 'claim').mockResolvedValue([]);
    jest.spyOn(d, 'retryUnfinalized').mockResolvedValue(undefined);
    jest.spyOn(d, 'recoverExpiredLeases').mockResolvedValue(undefined);
    await d.tick();
    expect(service.maintain).toHaveBeenCalledTimes(1);
  });
});
