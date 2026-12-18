import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';

function serviceWith(prisma: any) {
  const jwt: any = { sign: jest.fn().mockReturnValue('access-new') };
  const config: any = { get: (key: string) => ({ 'jwt.accessSecret': 'test-secret', 'jwt.accessExpiresIn': '15m', 'jwt.refreshExpiresIn': '7d' }[key]) };
  return { service: new AuthService(prisma, jwt, config, {} as any), jwt };
}
const stored = (expiresAt = new Date(Date.now() + 60_000)) => ({
  id: 'session-1', revoked: false, expiresAt,
  user: { id: 'user-1', email: 'user@example.test', name: 'User', role: 'CUSTOMER', isActive: true },
});

describe('A1 refresh-token lifecycle', () => {
  it('rejects expired refresh tokens without issuing another session', async () => {
    const prisma: any = { refreshToken: { findUnique: jest.fn().mockResolvedValue(stored(new Date(Date.now() - 1))), updateMany: jest.fn(), create: jest.fn() } };
    const { service } = serviceWith(prisma);
    await expect(service.refresh('expired-token')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('rejects unknown/invalid refresh tokens', async () => {
    const prisma: any = { refreshToken: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn() } };
    const { service } = serviceWith(prisma);
    await expect(service.refresh('invalid-token')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('allows only one concurrent refresh claim and issues only one replacement', async () => {
    let claims = 0;
    const prisma: any = { refreshToken: {
      findUnique: jest.fn().mockResolvedValue(stored()),
      updateMany: jest.fn().mockImplementation(async () => ({ count: ++claims === 1 ? 1 : 0 })),
      create: jest.fn().mockResolvedValue({ id: 'session-2' }),
    } };
    const { service, jwt } = serviceWith(prisma);
    const results = await Promise.allSettled([service.refresh('same-token'), service.refresh('same-token')]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((x) => x.status === 'rejected')).toHaveLength(1);
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    expect(jwt.sign).toHaveBeenCalledWith(expect.objectContaining({ sid: 'session-2' }), expect.any(Object));
  });
});
