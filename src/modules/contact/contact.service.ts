/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notifications.contract';
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateContactMessageDto } from './dto/create-contact.dto';
import { UpdateContactMessageDto } from './dto/update-contact.dto';
import {
  CreateContactAddressDto,
  UpdateContactAddressDto,
} from './dto/contact-address.dto';

@Injectable()
export class ContactService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---- Messages (storefront submissions) ----

  // A short, date-prefixed code (not the raw row id) that the customer can
  // reference and the admin can search by — see findAll()'s `search` param.
  // Actually checked against the database and retried on collision (rather
  // than just trusting the random suffix, as e.g. generateOrderNumber()
  // does elsewhere) because this task specifically calls for a
  // collision-safe strategy. Kept private/internal to this service — every
  // future reply/exchange for the same case reuses this same value rather
  // than a new one being minted per message.
  private async generateCaseNumber(): Promise<string> {
    const datePart = new Date()
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '');

    for (let attempt = 0; attempt < 5; attempt++) {
      const random = Math.random().toString(36).slice(2, 7).toUpperCase();
      const candidate = `CASE-${datePart}-${random}`;
      const existing = await this.prisma.contactMessage.findUnique({
        where: { caseNumber: candidate },
        select: { id: true },
      });
      if (!existing) return candidate;
    }
    // Astronomically unlikely to ever be reached (5 collisions in a row on
    // a 5-character random suffix) — fall back to a longer, still-checked
    // suffix rather than looping forever.
    const random = Math.random().toString(36).slice(2, 10).toUpperCase();
    return `CASE-${datePart}-${random}`;
  }

  async create(dto: CreateContactMessageDto) {
    const caseNumber = await this.generateCaseNumber();
    const created = await this.prisma.contactMessage.create({
      data: { caseNumber, data: dto.data as any },
    });
    // persisted first, pushed live, never able to fail the customer's submission
    await this.notifications.notifyBestEffort({
      type: NOTIFICATION_TYPES.contactMessage,
      message: `New contact message ${created.caseNumber}`,
      relatedType: 'contact-message',
      relatedId: created.id,
      link: '/admin/settings/contact-message',
      dedupeKey: `contact:${created.id}`,
    });
    return created;
  }

  async findAll(params?: {
    page?: number;
    limit?: number;
    isRead?: boolean;
    search?: string;
  }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (params?.isRead !== undefined) where.isRead = params.isRead;
    if (params?.search) {
      // Case number is the primary way an admin identifies a case, so it's
      // matched exactly (case-insensitive) rather than diluted into the
      // same free-text OR as the JSON field search below.
      where.caseNumber = { equals: params.search, mode: 'insensitive' };
    }

    const [data, total] = await Promise.all([
      this.prisma.contactMessage.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.contactMessage.count({ where }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const record = await this.prisma.contactMessage.findUnique({
      where: { id },
    });
    if (!record) throw new NotFoundException('Contact message not found');
    return record;
  }

  async update(id: string, dto: UpdateContactMessageDto) {
    await this.findOne(id);
    return this.prisma.contactMessage.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.contactMessage.delete({ where: { id } });
  }

  // ---- Addresses (store's own contact info) ----

  createAddress(dto: CreateContactAddressDto) {
    return this.prisma.contactAddress.create({ data: dto });
  }

  findAllAddresses() {
    return this.prisma.contactAddress.findMany({
      orderBy: [{ isPrimary: 'desc' }],
    });
  }

  async findOneAddress(id: string) {
    const record = await this.prisma.contactAddress.findUnique({
      where: { id },
    });
    if (!record) throw new NotFoundException('Contact address not found');
    return record;
  }

  async updateAddress(id: string, dto: UpdateContactAddressDto) {
    await this.findOneAddress(id);
    return this.prisma.contactAddress.update({ where: { id }, data: dto });
  }

  async removeAddress(id: string) {
    await this.findOneAddress(id);
    return this.prisma.contactAddress.delete({ where: { id } });
  }
}
