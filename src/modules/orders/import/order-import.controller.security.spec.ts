/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import { Role } from '@prisma/client';
import { OrderImportController } from './order-import.controller';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { ALL_PERMISSIONS_KEY, PERMISSIONS_KEY } from '../../../common/decorators/require-permissions.decorator';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator';

// PHASE 11DH - the route-level permission contract of the import endpoints, read from the controller's own metadata.
// These tests do NOT run the guards (that needs the Nest testing module); they prove every route DECLARES the requirement
// that the global RolesGuard / PermissionsGuard enforce, so a new or edited route cannot silently become open.
const proto: any = OrderImportController.prototype;
const routeNames = Object.getOwnPropertyNames(proto).filter(
  (k) => k !== 'constructor' && typeof proto[k] === 'function' && Reflect.getMetadata('path', proto[k]) !== undefined,
);

describe('order import controller: every route declares orders.import (11DH)', () => {
  it('exposes exactly the known routes (a new route must be added here, with its permission)', () => {
    expect([...routeNames].sort()).toEqual(
      ['adapters', 'confirm', 'discard', 'get', 'list', 'preview', 'retry', 'rows', 'sample', 'template'].sort(),
    );
  });

  it.each(['adapters', 'confirm', 'discard', 'get', 'list', 'preview', 'retry', 'rows', 'sample', 'template'])(
    '%s requires ALL of [orders.import] and an admin-tier role',
    (name) => {
      expect(Reflect.getMetadata(ALL_PERMISSIONS_KEY, proto[name])).toEqual(['orders.import']);
      expect(Reflect.getMetadata(ROLES_KEY, proto[name])).toEqual([Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF]);
    },
  );

  it('no route is public and none relaxes the requirement to an any-of list', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, OrderImportController)).toBeUndefined();
    for (const name of routeNames) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, proto[name])).toBeUndefined();
      expect(Reflect.getMetadata(PERMISSIONS_KEY, proto[name])).toBeUndefined();
    }
  });

  it('the controller is JWT-guarded at class level', () => {
    const guards: any[] = Reflect.getMetadata('__guards__', OrderImportController) ?? [];
    expect(guards.map((g) => g.name)).toContain('JwtAuthGuard');
  });

  it('the mutating routes are POST and the reads are GET (nothing mutates through a GET)', () => {
    const method = (n: string) => Reflect.getMetadata('method', proto[n]); // Nest RequestMethod: GET = 0, POST = 1
    for (const n of ['preview', 'confirm', 'retry', 'discard']) expect(method(n)).toBe(1);
    for (const n of ['adapters', 'list', 'get', 'rows', 'template', 'sample']) expect(method(n)).toBe(0);
  });
});
