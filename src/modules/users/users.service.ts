import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateUserDto } from './dto/create-users.dto';
import { UpdateUserDto } from './dto/update-users.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { planProfileAddressUpdate } from './profile-address.util';
import { CloudinaryService } from '../../common/services/cloudinary.service';
import {
  removeOwnProfileImage,
  setOwnProfileImage,
} from './profile-image.core';
import { UpdateSuperAdminProfileDto } from './dto/update-super-admin-profile.dto';
import { AuditLogService } from '../rbac/audit-log.service';
import {
  accountCreatedAudit,
  accountDeactivatedAudit,
  accountPasswordChangeFailedAudit,
  accountPasswordChangedAudit,
  accountUpdatedAudit,
  recordAuditBestEffort,
  type AccountAuditEntry,
} from './account-audit.util';

const SALT_ROUNDS = 12;

const SAFE_SELECT = {
  id: true,
  name: true,
  email: true,
  phone: true,
  address: true,
  // MINI PHASE 00E1: customer profile image URL (null until one is uploaded).
  image: true,
  // MINI PHASE 12: saved Division / District / Thana ids (null on every profile that never chose them).
  addressDivisionId: true,
  addressDistrictId: true,
  addressThanaId: true,
  role: true,
  isActive: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  // bikubuy RBAC FOUNDATION PHASE (section 11) — surfaces the assigned
  // database-driven role for the admin Accounts page, alongside the
  // legacy `role` enum column above (kept for backward compatibility —
  // see the note on User.role in schema.prisma).
  rbacUserRoles: {
    select: { role: { select: { id: true, name: true, isSystem: true } } },
  },
} satisfies Prisma.UserSelect;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly config: ConfigService,
    // V1.1.0 Task 04: TypeScript-optional so existing 3-argument construction (specs, scripts) is unchanged. Nest still
    // injects it (UsersModule imports RbacModule); no parameter decorator, which the offline spec harnesses cannot transform.
    private readonly auditLog?: AuditLogService,
  ) {}

  // Account audit rows are written AFTER the business write and never change its outcome (see recordAuditBestEffort).
  private audit(entry: AccountAuditEntry | null) {
    return recordAuditBestEffort(this.auditLog, entry, (m, e) => this.logger.error(m, e instanceof Error ? e.stack : String(e)));
  }

  /** `actorId` is the AUTHENTICATED user (controller: @CurrentUser('id')); it is never read from a DTO. */
  async create(dto: CreateUserDto, actorId: string | null = null) {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    if (existing) throw new ConflictException('Email already in use');

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const created = await this.prisma.user.create({
      data: {
        name: dto.name,
        email: dto.email,
        phone: dto.phone,
        address: dto.address,
        passwordHash,
        role: dto.role ?? Role.STAFF,
      },
      select: SAFE_SELECT,
    });
    await this.audit(accountCreatedAudit({ actorId, user: created }));
    return created;
  }

  async findAll(params?: { page?: number; limit?: number; search?: string }) {
    const page = Math.max(1, Number(params?.page) || 1);
    const limit = Math.min(100, Number(params?.limit) || 20);
    const search = params?.search?.trim();

    const where: Prisma.UserWhereInput = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};

    const [data, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        select: SAFE_SELECT,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    return {
      data,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: SAFE_SELECT,
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async update(id: string, dto: UpdateUserDto, actorId: string | null = null) {
    // Read-only snapshot for the audit diff. If the user does not exist this is null and update() below fails exactly as before.
    const before = await this.prisma.user.findUnique({ where: { id }, select: SAFE_SELECT });
    const updated = await this.prisma.user.update({
      where: { id },
      data: dto,
      select: SAFE_SELECT,
    });
    if (before) await this.audit(accountUpdatedAudit({ actorId, before, after: updated }));
    return updated;
  }

  async remove(id: string, actorId: string | null = null) {
    const before = await this.findOne(id);
    const updated = await this.prisma.user.update({
      where: { id },
      data: { isActive: false },
      select: SAFE_SELECT,
    });
    await this.audit(accountDeactivatedAudit({ actorId, before, after: updated }));
    return updated;
  }

  async changePassword(id: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');

    const valid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!valid) {
      // The attempt really failed, so the failure is known: record it, then fail exactly as before.
      await this.audit(accountPasswordChangeFailedAudit({ actorId: id, userId: id }));
      throw new UnauthorizedException('Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, SALT_ROUNDS);
    await this.prisma.user.update({ where: { id }, data: { passwordHash } });
    await this.prisma.refreshToken.updateMany({
      where: { userId: id },
      data: { revoked: true },
    });
    // Self-service route: the actor IS the authenticated user (`id` comes from the JWT, never the body).
    await this.audit(accountPasswordChangedAudit({ actorId: id, userId: id }));

    return { success: true };
  }

  // Self-service profile update (customer account page, admin's own "me").
  // Deliberately narrower than the admin update() above — no role/isActive.
  async updateOwnProfile(id: string, dto: UpdateProfileDto) {
    const current = await this.findOne(id);
    if (current.role !== Role.CUSTOMER && dto.email !== undefined) throw new BadRequestException('Dashboard login email is read-only.');
    if (dto.email) {
      const existing = await this.prisma.user.findUnique({
        where: { email: dto.email },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException('Email already in use');
      }
    }

    // Build an explicit self-service allowlist even when this method is called outside the HTTP ValidationPipe.
    // Do not spread DTO extras (including a forged id/role/isActive) into Prisma data.
    const safeProfileData = {
      ...(dto.name !== undefined ? { name: dto.name } : {}),
      ...(current.role === Role.CUSTOMER && dto.email !== undefined ? { email: dto.email } : {}),
      ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
      ...(dto.address !== undefined ? { address: dto.address } : {}),
    };

    // MINI PHASE 12: the structured address ids are never written as sent. They are merged with what is stored,
    // validated against the dataset (district must belong to the division, thana to the district) and written together.
    const plan = planProfileAddressUpdate(current as any, {
      addressDivisionId: dto.addressDivisionId,
      addressDistrictId: dto.addressDistrictId,
      addressThanaId: dto.addressThanaId,
    });
    if (plan.problems.length) {
      throw new BadRequestException({
        code: 'INVALID_ADDRESS',
        message: plan.problems[0],
        problems: plan.problems,
      });
    }

    return this.prisma.user.update({
      where: { id },
      data: { ...safeProfileData, ...plan.data },
      select: SAFE_SELECT,
    });
  }

  async removeOwnProfileImage(id: string) {
    return removeOwnProfileImage({
      validate: (file) => this.cloudinary.assertValidImage(file),
      upload: (file, folder) => this.cloudinary.uploadImageDetailed(file, folder),
      deleteUploaded: (publicIds) => this.cloudinary.deleteUploadedImages(publicIds),
      findImage: (userId) => this.prisma.user.findUnique({ where: { id: userId }, select: { image: true } }),
      saveImage: (userId, image) => this.prisma.user.update({ where: { id: userId }, data: { image }, select: SAFE_SELECT }),
      baseFolder: this.config.get<string>('cloudinary.baseFolder') || this.config.get<string>('CLOUDINARY_BASE_FOLDER') || 'ecommerce',
      errors: { badRequest: (message) => new BadRequestException(message), notFound: (message) => new NotFoundException(message) },
    }, id);
  }

  // MINI PHASE 00E1: upload or replace the signed-in customer's own profile image. `id` is the JWT user id; the image
  // goes through the same validation/storage as the Media Center (size limit + real-bytes JPEG/PNG/WebP/AVIF/GIF check).
  async setOwnProfileImage(id: string, file: Express.Multer.File | undefined) {
    return setOwnProfileImage(
      {
        validate: (f) => this.cloudinary.assertValidImage(f),
        upload: (f, folder) => this.cloudinary.uploadImageDetailed(f, folder),
        deleteUploaded: (ids) => this.cloudinary.deleteUploadedImages(ids),
        findImage: (userId) =>
          this.prisma.user.findUnique({
            where: { id: userId },
            select: { image: true },
          }),
        saveImage: (userId, url) =>
          this.prisma.user.update({
            where: { id: userId },
            data: { image: url },
            select: SAFE_SELECT,
          }),
        baseFolder:
          this.config.get<string>('cloudinary.baseFolder') ||
          this.config.get<string>('CLOUDINARY_BASE_FOLDER') ||
          'ecommerce',
        errors: {
          badRequest: (m) => new BadRequestException(m),
          notFound: (m) => new NotFoundException(m),
        },
      },
      id,
      file,
    );
  }

  async getSuperAdminProfile(id: string) {
    const profile = await this.findOne(id);
    if (profile.role !== Role.SUPER_ADMIN)
      throw new NotFoundException('User not found');
    return profile;
  }

  async updateSuperAdminProfile(id: string, dto: UpdateSuperAdminProfileDto) {
    await this.getSuperAdminProfile(id);
    const { name, phone, address } = dto;
    return this.prisma.user.update({
      where: { id },
      data: {
        name,
        ...(phone !== undefined ? { phone } : {}),
        ...(address !== undefined ? { address } : {}),
      },
      select: SAFE_SELECT,
    });
  }

  async setSuperAdminProfileImage(
    id: string,
    file: Express.Multer.File | undefined,
  ) {
    await this.getSuperAdminProfile(id);
    return this.setOwnProfileImage(id, file);
  }

  async removeSuperAdminProfileImage(id: string) {
    await this.getSuperAdminProfile(id);
    return removeOwnProfileImage(
      {
        validate: (file) => this.cloudinary.assertValidImage(file),
        upload: (file, folder) =>
          this.cloudinary.uploadImageDetailed(file, folder),
        deleteUploaded: (publicIds) =>
          this.cloudinary.deleteUploadedImages(publicIds),
        findImage: (userId) =>
          this.prisma.user.findUnique({
            where: { id: userId },
            select: { image: true },
          }),
        saveImage: (userId, image) =>
          this.prisma.user.update({
            where: { id: userId },
            data: { image },
            select: SAFE_SELECT,
          }),
        baseFolder:
          this.config.get<string>('cloudinary.baseFolder') ||
          this.config.get<string>('CLOUDINARY_BASE_FOLDER') ||
          'ecommerce',
        errors: {
          badRequest: (message) => new BadRequestException(message),
          notFound: (message) => new NotFoundException(message),
        },
      },
      id,
    );
  }
}
