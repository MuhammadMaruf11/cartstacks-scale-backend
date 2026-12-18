import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeEmail } from '../../common/utils/contact.util';
import { CONSENT_TEXT_VERSION, MarketingConsentService } from '../newsletter/marketing-consent.service';
import { ADDRESS_CHANGED_NOTE, freshConsentRequired } from '../newsletter/consent.policy';
import { CreateSubscriberDto } from './dto/create-subscribers.dto';
import { UpdateSubscriberDto } from './dto/update-subscribers.dto';

@Injectable()
export class SubscribersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly consent: MarketingConsentService,
  ) {}

  /**
   * Public newsletter sign-up. The answer is IDENTICAL whatever the state of the address (new, already subscribed,
   * unsubscribed), so the form cannot be used to find out who is on the list, and nothing internal (id, status) is
   * returned. Consent evidence (when, how, which wording) is stored with the contact.
   *
   * A public form can never override an opt-out: it cannot tell the real owner of an address from someone typing it
   * in. A contact that unsubscribed or withdrew stays suppressed until an admin records re-consent with evidence.
   */
  async create(dto: CreateSubscriberDto) {
    const email = normalizeEmail(dto.email);
    if (!email) throw new BadRequestException('Enter a valid email address');
    const result = { subscribed: true as const };
    const evidence = {
      consentStatus: 'OPTED_IN' as const,
      consentAt: new Date(),
      consentSource: 'signup_form',
      consentTextVersion: CONSENT_TEXT_VERSION,
    };
    try {
      if ((await this.consent.suppressedSet('EMAIL', [email])).has(email)) return result;
      const existing = await this.prisma.subscriber.findFirst({
        where: { OR: [{ email }, { extraEmails: { has: email } }] },
        select: { id: true, consentStatus: true },
      });
      if (!existing) {
        const created = await this.prisma.subscriber.create({ data: { email, source: 'signup', ...evidence } });
        await this.consent.recordAudit({ actorId: null, action: 'newsletter.consent.signup', module: 'newsletter', entityId: created.id, after: { source: 'signup_form', textVersion: evidence.consentTextVersion } });
      } else if (existing.consentStatus === 'NONE') {
        // known contact that never consented (admin-added / imported / legacy): this explicit opt-in is the first consent
        const r = await this.prisma.subscriber.updateMany({
          where: { id: existing.id, consentStatus: 'NONE' },
          data: evidence,
        });
        if (r.count > 0)
          await this.consent.recordAudit({ actorId: null, action: 'newsletter.consent.signup', module: 'newsletter', entityId: existing.id, after: { source: 'signup_form', textVersion: evidence.consentTextVersion } });
      }
      // OPTED_IN: nothing to do. WITHDRAWN: stays withdrawn (needs admin re-consent).
    } catch (err) {
      // a concurrent identical sign-up won the unique-email race: same outcome
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
    return result;
  }

  async findAll(params?: { page?: number; limit?: number; search?: string }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;
    const where = params?.search
      ? { email: { contains: params.search, mode: 'insensitive' as const } }
      : {};

    const [data, total] = await Promise.all([
      this.prisma.subscriber.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' } }),
      this.prisma.subscriber.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const record = await this.prisma.subscriber.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('Subscriber not found');
    return record;
  }

  async update(id: string, dto: UpdateSubscriberDto, adminId?: string) {
    const before = await this.findOne(id);
    const data: Prisma.SubscriberUpdateInput = {};
    if (dto.email !== undefined) {
      const email = normalizeEmail(dto.email);
      if (!email) throw new BadRequestException('Enter a valid email address');
      data.email = email;
    }
    // A different address never inherits the consent recorded for the old one (same rule as Newsletter > Contacts).
    const reset =
      typeof data.email === 'string' &&
      freshConsentRequired(before, { email: data.email, extraEmails: before.extraEmails, phone: before.phone });
    if (reset) {
      data.consentStatus = 'NONE';
      data.consentAt = null;
      data.consentSource = 'address_changed';
      data.consentNote = ADDRESS_CHANGED_NOTE;
      data.consentTextVersion = null;
      data.consentRecordedById = null;
    }
    try {
      const updated = await this.prisma.subscriber.update({ where: { id }, data });
      if (reset)
        await this.consent.recordAudit({
          actorId: adminId ?? null, // the authenticated admin who made the edit
          action: 'newsletter.consent.reset_address_changed',
          module: 'newsletter',
          entityId: id,
          before: { consentStatus: before.consentStatus, consentSource: before.consentSource },
          after: { consentStatus: 'NONE', consentSource: 'address_changed' },
        });
      return updated;
    } catch (err) {
      // the address already belongs to another contact: a clear 409 instead of an unhandled unique-index 500
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
        throw new ConflictException('Another contact already uses this email address');
      throw err;
    }
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.subscriber.delete({ where: { id } });
  }
}
