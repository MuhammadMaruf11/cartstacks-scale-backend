import { UnauthorizedException } from '@nestjs/common';
import { Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

jest.mock('bcrypt', () => ({ hash: jest.fn(), compare: jest.fn() }));

const account = (role: Role, overrides: Record<string, unknown> = {}) => ({
  id: `user-${role.toLowerCase()}`,
  email: `${role.toLowerCase()}@example.test`,
  name: `${role} User`,
  passwordHash: 'password-hash',
  role,
  isActive: true,
  ...overrides,
});

describe('AuthService customer/admin login isolation', () => {
  let service: AuthService;
  let prisma: any;
  let jwt: any;
  let findUser: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    findUser = jest.fn();
    prisma = {
      user: { findFirst: findUser, update: jest.fn().mockResolvedValue(undefined) },
      refreshToken: { create: jest.fn().mockResolvedValue({ id: 'session-1' }) },
    };
    jwt = { sign: jest.fn().mockReturnValue('signed-access-token') };
    service = new AuthService(
      prisma,
      jwt,
      { get: (key: string) => ({ 'jwt.accessSecret': 'unit-test-secret', 'jwt.accessExpiresIn': '15m', 'jwt.refreshExpiresIn': '7d' } as any)[key] } as any,
      {} as any,
    );
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    (bcrypt.hash as jest.Mock).mockResolvedValue('dummy-hash');
  });

  it('customer credentials mint only a customer session through customer login', async () => {
    findUser.mockResolvedValue(account(Role.CUSTOMER));
    const result = await service.login({ email: 'customer@example.test', password: 'valid' });
    expect(result.user.role).toBe(Role.CUSTOMER);
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
  });

  it.each([Role.ADMIN, Role.SUPER_ADMIN, Role.STAFF])('rejects %s credentials at customer login without creating a session', async (role) => {
    findUser.mockResolvedValue(account(role));
    await expect(service.login({ email: 'staff@example.test', password: 'valid' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it.each([Role.ADMIN, Role.SUPER_ADMIN, Role.STAFF])('admin login accepts %s and creates an admin-role session', async (role) => {
    findUser.mockResolvedValue(account(role));
    const result = await service.adminLogin({ email: 'staff@example.test', password: 'valid' });
    expect(result.user.role).toBe(role);
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
  });

  it('rejects customer credentials at admin login without creating a session', async () => {
    findUser.mockResolvedValue(account(Role.CUSTOMER));
    await expect(service.adminLogin({ email: 'customer@example.test', password: 'valid' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('rejects any role outside the explicit admin allowlist', async () => {
    findUser.mockResolvedValue(account('UNASSIGNED' as Role));
    await expect(service.adminLogin({ email: 'user@example.test', password: 'valid' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('rejects an inactive account and a wrong password before issuing a session', async () => {
    findUser.mockResolvedValue(account(Role.CUSTOMER, { isActive: false }));
    await expect(service.login({ email: 'customer@example.test', password: 'valid' })).rejects.toBeInstanceOf(UnauthorizedException);
    findUser.mockResolvedValue(account(Role.ADMIN));
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);
    await expect(service.adminLogin({ email: 'admin@example.test', password: 'wrong' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });
});
