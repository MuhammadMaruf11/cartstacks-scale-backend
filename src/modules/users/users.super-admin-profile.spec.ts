import 'reflect-metadata';
import * as bcrypt from 'bcrypt';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { CloudinaryService } from '../../common/services/cloudinary.service';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

type TestUser = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  address: string | null;
  image: string | null;
  role: Role;
  isActive: boolean;
  passwordHash: string;
};

function handlerFor(name: keyof UsersController): object {
  const descriptor = Object.getOwnPropertyDescriptor(
    UsersController.prototype,
    name,
  );
  const handler: unknown = descriptor?.value;
  if (typeof handler !== 'function') {
    throw new Error(`Missing controller handler: ${name}`);
  }
  return handler;
}

function make(role: Role = Role.SUPER_ADMIN) {
  const user: TestUser = {
    id: 'super-admin-1',
    name: 'Initial Admin',
    email: 'admin@example.com',
    phone: null,
    address: null,
    image: null,
    role,
    isActive: true,
    passwordHash: '',
  };
  const prisma = {
    user: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        where.id === user.id ? { ...user } : null,
      ),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          if (where.id !== user.id) throw new Error('unexpected target user');
          Object.assign(user, data);
          return { ...user };
        },
      ),
    },
    refreshToken: { updateMany: jest.fn(() => Promise.resolve({ count: 1 })) },
  };
  const cloudinary = {
    assertValidImage: jest.fn((file: unknown) => {
      if (!file) throw new BadRequestException('invalid image');
    }),
    uploadImageDetailed: jest.fn((_file: unknown, folder: string) =>
      Promise.resolve({
        url: `https://res.cloudinary.com/demo/image/upload/v1/ecommerce/${folder}/avatar.png`,
        publicId: `ecommerce/${folder}/avatar`,
      }),
    ),
    deleteUploadedImages: jest.fn(() => Promise.resolve()),
  };
  const config = {
    get: jest.fn((key: string) =>
      key === 'cloudinary.baseFolder' ? 'ecommerce' : undefined,
    ),
  };
  const service = new UsersService(
    prisma as unknown as PrismaService,
    cloudinary as unknown as CloudinaryService,
    config as unknown as ConfigService,
  );
  return { user, prisma, cloudinary, service };
}

describe('dashboard self-service profile', () => {
  it.each([Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF])('%s can update only its own allowed profile fields, image, and password', async (role) => {
    const { service, prisma, cloudinary, user } = make(role);
    await service.updateOwnProfile(user.id, { name: 'Own display name', phone: '0123456789' });
    expect(prisma.user.update).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: user.id }, data: { name: 'Own display name', phone: '0123456789' } }));

    await service.setOwnProfileImage(user.id, { buffer: Buffer.from('image') } as Express.Multer.File);
    expect(prisma.user.update).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: user.id }, data: { image: expect.stringContaining('/customer-profiles/avatar.png') } }));
    expect(cloudinary.uploadImageDetailed).toHaveBeenCalledTimes(1);
    await service.removeOwnProfileImage(user.id);
    expect(prisma.user.update).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: user.id }, data: { image: null } }));

    user.passwordHash = await bcrypt.hash('initial-password', 4);
    await service.changePassword(user.id, { currentPassword: 'initial-password', newPassword: 'new-password-123' });
    await expect(bcrypt.compare('new-password-123', user.passwordHash)).resolves.toBe(true);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId: user.id }, data: { revoked: true } });
  });

  it('rejects dashboard email changes and ignores forged account/role fields even when called outside the HTTP pipe', async () => {
    const { service, prisma, user } = make(Role.ADMIN);
    await expect(service.updateOwnProfile(user.id, { email: 'new@example.com' })).rejects.toBeInstanceOf(BadRequestException);
    await service.updateOwnProfile(user.id, { name: 'Still me', id: 'different-user', role: Role.SUPER_ADMIN, isActive: false } as any);
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: user.id }, data: { name: 'Still me' } }));
    expect(user.id).toBe('super-admin-1');
    expect(user.role).toBe(Role.ADMIN);
    expect(user.isActive).toBe(true);
  });

  it('routes dashboard profile operations from the authenticated id and grants image actions only to dashboard roles and customers', () => {
    const controller = new UsersController({
      updateOwnProfile: jest.fn(), setOwnProfileImage: jest.fn(), removeOwnProfileImage: jest.fn(), changePassword: jest.fn(),
    } as any);
    controller.updateOwnProfile('session-user-id', { name: 'Self' });
    controller.uploadOwnImage('session-user-id', {} as any);
    controller.removeOwnImage('session-user-id');
    controller.changeOwnPassword('session-user-id', {} as any);
    expect((controller as any).usersService.updateOwnProfile).toHaveBeenCalledWith('session-user-id', { name: 'Self' });
    expect((controller as any).usersService.setOwnProfileImage).toHaveBeenCalledWith('session-user-id', expect.anything());
    for (const method of ['uploadOwnImage', 'removeOwnImage'] as const) {
      expect(Reflect.getMetadata(ROLES_KEY, handlerFor(method))).toEqual([Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF, Role.CUSTOMER]);
    }
    for (const method of ['updateOwnProfile', 'uploadOwnImage', 'removeOwnImage', 'changeOwnPassword'] as const) {
      expect(handlerFor(method).toString()).toContain('userId');
    }
    const controllerSource = readFileSync(join(process.cwd(), 'src/modules/users/users.controller.ts'), 'utf8');
    const selfProfileRoutes = controllerSource.slice(controllerSource.indexOf("@Patch('me')"), controllerSource.indexOf("@Get('super-admin/me')"));
    expect(selfProfileRoutes).toContain("@CurrentUser('id') userId: string");
    expect(selfProfileRoutes).not.toMatch(/@Param\(|@Query\(/);
    expect(readFileSync(join(process.cwd(), 'src/main.ts'), 'utf8')).toContain('forbidNonWhitelisted: true');
  });

  it('retrieves only the authenticated Super Admin profile', async () => {
    const { service, user } = make();
    await expect(service.getSuperAdminProfile(user.id)).resolves.toMatchObject({
      id: user.id,
      email: user.email,
    });
    await expect(
      service.getSuperAdminProfile('different-user'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses profile updates for another id and for accounts without the Super Admin role', async () => {
    const { service, prisma } = make();
    await expect(
      service.updateSuperAdminProfile('different-user', {
        name: 'Attempted change',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    const nonSuperAdmin = make(Role.ADMIN);
    await expect(
      nonSuperAdmin.service.updateSuperAdminProfile(nonSuperAdmin.user.id, {
        name: 'Attempted change',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(nonSuperAdmin.prisma.user.update).not.toHaveBeenCalled();
  });

  it('updates required name while omitted optional phone/address fields remain untouched', async () => {
    const { service, prisma, user } = make();
    await service.updateSuperAdminProfile(user.id, { name: 'Updated Name' });
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { name: 'Updated Name' } }),
    );
    expect(user.phone).toBeNull();
    expect(user.address).toBeNull();
  });

  it('accepts empty or cleared optional contact fields without requiring them', async () => {
    const { service, prisma, user } = make();
    await service.updateSuperAdminProfile(user.id, {
      name: 'Updated Name',
      phone: '',
      address: null,
    });
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { name: 'Updated Name', phone: '', address: null },
      }),
    );
    expect(user.phone).toBe('');
    expect(user.address).toBeNull();
  });

  it('changes a password only after current-password verification and revokes refresh sessions', async () => {
    const { service, prisma, user } = make();
    user.passwordHash = await bcrypt.hash('current-secret', 4);
    await service.changePassword(user.id, {
      currentPassword: 'current-secret',
      newPassword: 'new-secret-123',
    });
    await expect(
      bcrypt.compare('new-secret-123', user.passwordHash),
    ).resolves.toBe(true);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: user.id },
      data: { revoked: true },
    });
  });

  it('rejects an incorrect current password without changing the hash or revoking sessions', async () => {
    const { service, prisma, user } = make();
    user.passwordHash = await bcrypt.hash('current-secret', 4);
    const oldHash = user.passwordHash;
    await expect(
      service.changePassword(user.id, {
        currentPassword: 'wrong-secret',
        newPassword: 'new-secret-123',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(user.passwordHash).toBe(oldHash);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('validates an uploaded image before storage and keeps the existing image on failure', async () => {
    const { service, cloudinary, user } = make();
    user.image = 'https://example.test/current.png';
    cloudinary.assertValidImage.mockImplementation(() => {
      throw new BadRequestException('invalid image');
    });
    await expect(
      service.setSuperAdminProfileImage(user.id, {
        buffer: Buffer.from('not-an-image'),
      } as Express.Multer.File),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(cloudinary.uploadImageDetailed).not.toHaveBeenCalled();
    expect(user.image).toBe('https://example.test/current.png');
  });

  it('uploads and removes only profile assets owned by this feature', async () => {
    const { service, cloudinary, user } = make();
    await service.setSuperAdminProfileImage(user.id, {
      buffer: Buffer.from('image'),
    } as Express.Multer.File);
    expect(user.image).toContain('/ecommerce/customer-profiles/avatar.png');
    user.image =
      'https://res.cloudinary.com/demo/image/upload/v1/ecommerce/customer-profiles/old.png';
    await service.removeSuperAdminProfileImage(user.id);
    expect(user.image).toBeNull();
    expect(cloudinary.deleteUploadedImages).toHaveBeenLastCalledWith([
      'ecommerce/customer-profiles/old',
    ]);
  });

  it('guards every dedicated endpoint by Super Admin role and exposes no target-user parameter', () => {
    for (const method of [
      'getSuperAdminProfile',
      'updateSuperAdminProfile',
      'uploadSuperAdminImage',
      'removeSuperAdminImage',
      'changeSuperAdminPassword',
    ] as const) {
      expect(Reflect.getMetadata(ROLES_KEY, handlerFor(method))).toEqual([
        Role.SUPER_ADMIN,
      ]);
    }
  });
});
